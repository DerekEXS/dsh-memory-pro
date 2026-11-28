import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { Config } from '../../src/config.ts'
import { apply, filterUnclaimedTurns } from '../../src/index.ts'
import { encodeVector } from '../../src/retrieval/vectors.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory, archiveMemory, setMemoryVector } from '../../src/store/memories.ts'
import { normalizeProjectKey } from '../../src/util/project-key.ts'
import type { AutoCaptureHook } from '../../src/util/redact.ts'
import { randomBytes } from '../../src/vault/crypto.ts'
import { openEntry, sealEntry } from '../../src/vault/keyguard.ts'
import type { VaultRuntime } from '../../src/vault/use.ts'
import {
  hasExtractedTurn,
  recordEmptyExtraction,
  recordExtractedTurn,
  setWatermark,
  watermarkOf,
} from '../../src/store/turns.ts'

/** Signature the fake embedder reports; seeded vectors must carry it. */
const EMBEDDING_SIGNATURE = 'openai-compatible|fake-embed|4'

/** Marker asserted absent from every model request and audit row. */
const SECRET_MARKER = 'SECRET_MARKER'

/** A conversation secret that must never reach the model or the store. */
const SECRET = `sk-proj-${SECRET_MARKER}_0123456789`

/** Redaction marker the pipeline substitutes when no vault hook exists. */
const REDACTED = '[REDACTED:openai-key]'

/** One model request the fake `ctx.llm` received. */
interface RecordedRequest {
  provider: string
  model: string
  system?: string
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>
  temperature?: number
  signal?: AbortSignal
}

/** One scripted model response: fixed text or a function of the request. */
type LlmStep = string | ((options: RecordedRequest) => string)

/** A plugin context that captures `agent/turn-stopping` and serves a fake LLM. */
interface Harness {
  ctx: Context
  listeners: Map<string, unknown[]>
  requests: RecordedRequest[]
  warnings: unknown[]
  events: string[]
  dispose(): void
}

const createdDirs: string[] = []

/** Fresh database directory for one test. */
function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-pipeline-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // A leaked handle is not a test failure.
    }
  }
})

/**
 * Build a minimal host around `apply`.
 *
 * @param steps Model responses in call order.
 * @returns The context, recorded listeners/requests/warnings and a disposer.
 */
function makeHarness(steps: readonly LlmStep[]): Harness {
  const listeners = new Map<string, unknown[]>()
  const requests: RecordedRequest[] = []
  const warnings: unknown[] = []
  const events: string[] = []
  const disposers: Array<() => void> = []

  const llm = {
    async *stream(options: RecordedRequest) {
      requests.push(options)
      events.push(`llm:${requests.length}`)
      const step = steps[requests.length - 1]
      if (step === undefined) throw new Error(`fake LLM has no step for call ${requests.length}`)
      const response = typeof step === 'function' ? step(options) : step
      yield { type: 'text-delta', index: 0, text: response }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const ctx = {
    effect(effect: () => () => void) {
      disposers.push(effect())
      return () => {}
    },
    get(name: string) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) }
      }
      if (name === 'llm') return llm
      if (name === 'credentials') return { get: async () => 'fake-key' }
      return undefined
    },
    on(event: string, handler: unknown) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler])
      return () => {}
    },
    llm,
    logger: {
      warn(...args: unknown[]) {
        warnings.push(args)
      },
      info() {},
      error() {},
      debug() {},
    },
    systemPrompt: {
      section() {
        return () => {}
      },
    },
    tools: {
      register() {
        return () => {}
      },
    },
  }

  return {
    ctx: ctx as unknown as Context,
    listeners,
    requests,
    warnings,
    events,
    dispose() {
      while (disposers.length > 0) disposers.pop()!()
    },
  }
}

/** Text of the first user message the model received. */
function promptText(options: RecordedRequest): string {
  return options.messages[0]?.content[0]?.text ?? ''
}

/** One derived session message in the shape `lib/types` documents. */
function message(id: string, role: string, text: string): unknown {
  return { id, role, content: [{ type: 'text', text }] }
}

/** A structurally valid live agent with a fake session log. */
function fakeAgent(options: {
  sessionId: string
  messages: unknown[]
  header?: Record<string, unknown>
}): unknown {
  return {
    id: 'agent-1',
    session: {
      id: options.sessionId,
      header: options.header ?? {},
      deriveMessages: () => options.messages,
    },
  }
}

/** Fire the registered turn-stopping listener. */
function stopTurn(harness: Harness, agent: unknown): void {
  const handlers = harness.listeners.get('agent/turn-stopping') ?? []
  assert.equal(handlers.length, 1, 'apply must subscribe exactly one turn-stopping handler')
  ;(handlers[0] as (payload: unknown) => unknown)({
    agent,
    turn: 1,
    signal: new AbortController().signal,
  })
}

/** Poll a predicate until it holds or the deadline passes. */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Read rows through a separate connection. */
function queryAll(
  dataDir: string,
  sql: string,
  ...params: Array<string | number | null>
): Array<Record<string, SQLOutputValue>> {
  const db = openDb(dataDir)
  try {
    return db.prepare(sql).all(...params) as Array<Record<string, SQLOutputValue>>
  } finally {
    db.close()
  }
}

/** Count memory rows through a separate connection. */
function memoryCount(dataDir: string): number {
  const row = queryAll(dataDir, 'SELECT COUNT(*) AS n FROM memories')[0]
  return typeof row?.n === 'number' ? row.n : 0
}

/** Count audit rows through a separate connection. */
function auditCount(dataDir: string, action?: string): number {
  const row =
    action === undefined
      ? queryAll(dataDir, 'SELECT COUNT(*) AS n FROM audit_log')[0]
      : queryAll(dataDir, 'SELECT COUNT(*) AS n FROM audit_log WHERE action = ?', action)[0]
  return typeof row?.n === 'number' ? row.n : 0
}

/** Every audit row joined into one string, for secret assertions. */
function auditText(dataDir: string): string {
  return JSON.stringify(queryAll(dataDir, 'SELECT * FROM audit_log'))
}

/** Seed one memory with a vector the fake embedder will match. */
function seedMemory(
  dataDir: string,
  input: Parameters<typeof saveMemory>[1],
  vector: number[] = [1, 0, 0, 0],
): string {
  const db = openDb(dataDir)
  try {
    const id = saveMemory(db, input)
    setMemoryVector(db, id, encodeVector(vector), EMBEDDING_SIGNATURE)
    return id
  } finally {
    db.close()
  }
}

/** Configuration with a fake, reachable embedding provider. */
function embeddingConfig(dataDir: string, extraction: Record<string, unknown> = {}) {
  return Config({
    dataDir,
    embedding: {
      enabled: true,
      protocol: 'openai-compatible',
      baseURL: 'http://fake.local/v1',
      model: 'fake-embed',
      dimensions: 4,
      apiKeyRef: 'fake-key',
    },
    rerank: { enabled: false },
    extraction: { debounceMs: 5, ...extraction },
  })
}

/** Configuration without any embedding provider. */
function plainConfig(dataDir: string, extraction: Record<string, unknown> = {}) {
  return Config({
    dataDir,
    embedding: { enabled: false },
    rerank: { enabled: false },
    extraction: { debounceMs: 5, ...extraction },
  })
}

/** Install a fake global `fetch` that answers embedding requests. */
function installEmbeddingFetch(vectorFor: (text: string) => number[]): {
  inputs: string[]
  calls: () => number
  restore: () => void
} {
  const original = globalThis.fetch
  const inputs: string[] = []
  let calls = 0
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls += 1
    const raw = typeof init?.body === 'string' ? init.body : '{}'
    const body = JSON.parse(raw) as { input?: unknown }
    const texts: string[] = Array.isArray(body.input)
      ? body.input.filter((text): text is string => typeof text === 'string')
      : []
    inputs.push(...texts)
    const data = texts.map((text) => ({ embedding: vectorFor(text) }))
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return {
    inputs,
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

/** Install a fake global `fetch` that always fails, simulating an outage. */
function installFailingFetch(message: string): { restore: () => void } {
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error(message)
  }) as typeof fetch
  return {
    restore: () => {
      globalThis.fetch = original
    },
  }
}

/** Render one extraction response. */
function extractionResponse(candidates: unknown[]): string {
  return JSON.stringify({ memories: candidates })
}

/** Render one dedupe response. */
function dedupResponse(payload: Record<string, unknown>): string {
  return JSON.stringify(payload)
}

/** One ordinary extracted candidate used by the dedupe tests. */
function pnpmCandidate() {
  return {
    kind: 'preference',
    l0: 'Prefers pnpm over npm',
    l1: 'The user prefers pnpm for package management.',
    importance: 0.9,
    confidence: 0.8,
    tags: ['pnpm', 'tooling'],
    grounding: 'we use pnpm here',
  }
}

/** The user turn that produces {@link pnpmCandidate}. */
function pnpmTurn(harness: Harness): void {
  stopTurn(
    harness,
    fakeAgent({
      sessionId: 'session-1',
      messages: [
        message('m1', 'user', 'We use pnpm here, not npm.'),
        message('m2', 'assistant', 'Noted, pnpm it is.'),
      ],
    }),
  )
}

/** The same turn, delivered by a delegated (project-scoped) session. */
function projectTurn(harness: Harness): void {
  stopTurn(
    harness,
    fakeAgent({
      sessionId: 'session-project',
      header: { delegationDepth: 1, cwd: 'E:/repo' },
      messages: [
        message('p1', 'user', 'We use pnpm here, not npm.'),
        message('p2', 'assistant', 'Noted, pnpm it is.'),
      ],
    }),
  )
}

/** Archive one seeded memory through a separate connection. */
function archiveSeededMemory(dataDir: string, id: string): void {
  const db = openDb(dataDir)
  try {
    archiveMemory(db, id, Date.now())
  } finally {
    db.close()
  }
}

test('a secret in the conversation never reaches the model or the store', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    (options) => {
      const text = promptText(options)
      const marker = text.includes(REDACTED) ? REDACTED : '[redaction-missing]'
      return extractionResponse([
        {
          kind: 'fact',
          l0: `API key recorded as ${marker}`,
          l1: `The turn contained a credential that was stored as ${marker}.`,
          importance: 0.8,
          confidence: 0.9,
          tags: [],
          grounding: "My API key is",
        },
      ])
    },
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', `My API key is ${SECRET}, remember the location.`),
          message('m2', 'assistant', 'I will remember where the key lives.'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 1, 'one stored memory')

    assert.equal(harness.requests.length, 1)
    const sent = promptText(harness.requests[0])
    assert.doesNotMatch(sent, new RegExp(SECRET_MARKER), 'the raw secret never reaches the model')
    assert.match(sent, /\[REDACTED:openai-key\]/, 'the model sees the redaction marker')

    const row = queryAll(dataDir, 'SELECT l0, l1 FROM memories')[0]
    assert.match(String(row?.l0), /\[REDACTED:openai-key\]/)
    assert.match(String(row?.l1), /\[REDACTED:openai-key\]/)
    assert.doesNotMatch(JSON.stringify(row), new RegExp(SECRET_MARKER))

    const audit = auditText(dataDir)
    assert.match(audit, /"action":"create"/)
    assert.doesNotMatch(audit, new RegExp(SECRET_MARKER), 'audit rows never carry the secret')
    assert.equal(harness.warnings.length, 1, 'the redaction fallback is reported once')
    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /capture degraded/i)
    assert.match(logged, /1 secret/i)
    assert.doesNotMatch(logged, new RegExp(SECRET_MARKER), 'the warning carries no value')
  } finally {
    harness.dispose()
  }
})

test('a vault hook captures the secret before the model call', async () => {
  const dataDir = makeDataDir()
  const captured: Array<{ value: string; pattern: string }> = []
  const harness = makeHarness([
    (options) => {
      const text = promptText(options)
      const marker = text.includes('{{vault:entry-1}}') ? '{{vault:entry-1}}' : '[hook-missing]'
      return extractionResponse([
        {
          kind: 'fact',
          l0: `API key stored at ${marker}`,
          l1: `The turn referenced ${marker}.`,
          importance: 0.8,
          confidence: 0.9,
          tags: [],
          grounding: "The key is",
        },
      ])
    },
  ])
  const hook: AutoCaptureHook = {
    async capture(secret) {
      captured.push({ value: secret.value, pattern: secret.pattern })
      harness.events.push(`hook:${secret.pattern}`)
      return '{{vault:entry-1}}'
    },
  }
  try {
    apply(harness.ctx, plainConfig(dataDir), { autoCaptureHook: hook })
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', `The key is ${SECRET}.`),
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 1, 'one stored memory')

    assert.deepEqual(harness.events, ['hook:openai-key', 'llm:1'])
    assert.equal(captured.length, 1)
    assert.equal(captured[0].value, SECRET)
    assert.equal(captured[0].pattern, 'openai-key')

    const sent = promptText(harness.requests[0])
    assert.match(sent, /\{\{vault:entry-1\}\}/)
    assert.doesNotMatch(sent, new RegExp(SECRET_MARKER))
    const row = queryAll(dataDir, 'SELECT l0, l1 FROM memories')[0]
    assert.match(String(row?.l0), /\{\{vault:entry-1\}\}/)
  } finally {
    harness.dispose()
  }
})

test('a real automatic capture vaults the secret before the model sees it', async () => {
  const dataDir = makeDataDir()
  const mk = randomBytes(32)
  const runtime: VaultRuntime = {
    cfg: { maxEntryBytes: 65536 },
    dataDir,
    isUnlocked: () => true,
    lock() {},
    sealEntry: (secret, aad) => sealEntry(mk, secret, aad),
    openEntry: (blob, aad) => openEntry(mk, blob, aad),
    openRaw: () => mk,
  }
  let placeholder = ''
  const harness = makeHarness([
    (options) => {
      const text = promptText(options)
      placeholder = /\{\{vault:[A-Za-z0-9_-]{1,64}\}\}/.exec(text)?.[0] ?? '[placeholder-missing]'
      return extractionResponse([
        {
          kind: 'fact',
          l0: `API key stored at ${placeholder}`,
          l1: `The turn referenced ${placeholder}.`,
          importance: 0.8,
          confidence: 0.9,
          tags: [],
          grounding: "The key is",
        },
      ])
    },
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir), { vaultRuntime: runtime })
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', `The key is ${SECRET}.`),
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 1, 'one stored memory')

    assert.match(placeholder, /^\{\{vault:[A-Za-z0-9_-]{1,64}\}\}$/)
    const sent = promptText(harness.requests[0])
    assert.doesNotMatch(sent, new RegExp(SECRET_MARKER), 'the raw secret never reaches the model')
    assert.match(sent, /\{\{vault:[A-Za-z0-9_-]{1,64}\}\}/)
    const row = queryAll(dataDir, 'SELECT l0, l1 FROM memories')[0]
    assert.match(String(row?.l0), /\{\{vault:[A-Za-z0-9_-]{1,64}\}\}/)
    assert.doesNotMatch(JSON.stringify(row), new RegExp(SECRET_MARKER))

    const db = openDb(dataDir)
    try {
      const vaultRow = db
        .prepare('SELECT id, ciphertext, nonce, tag FROM vault_entries')
        .get() as { id: string; ciphertext: Uint8Array; nonce: Uint8Array; tag: Uint8Array } | undefined
      assert.ok(vaultRow, 'the secret was vaulted before extraction')
      assert.ok(placeholder.includes(vaultRow.id), 'the memory references the stored entry')
      assert.equal(
        openEntry(
          mk,
          {
            ciphertext: Buffer.from(vaultRow.ciphertext),
            nonce: Buffer.from(vaultRow.nonce),
            tag: Buffer.from(vaultRow.tag),
          },
          Buffer.from(`vault:${vaultRow.id}:v1`, 'utf8'),
        ),
        SECRET,
      )
    } finally {
      db.close()
    }

    const audit = auditText(dataDir)
    assert.match(audit, /vault_auto_capture/)
    assert.doesNotMatch(audit, new RegExp(SECRET_MARKER), 'the audit row carries no secret')
  } finally {
    harness.dispose()
  }
})

test('autoCapture disabled keeps the vault hook unused', async () => {
  const dataDir = makeDataDir()
  let captured = 0
  const hook: AutoCaptureHook = {
    async capture() {
      captured += 1
      return '{{vault:unused}}'
    },
  }
  const harness = makeHarness([extractionResponse([])])
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        extraction: { debounceMs: 5 },
        vault: { autoCapture: false },
      }),
      { autoCaptureHook: hook },
    )
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', `The key is ${SECRET}.`),
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )

    await waitFor(() => harness.requests.length === 1, 'one extraction request')
    assert.equal(captured, 0)
    assert.match(promptText(harness.requests[0]), /\[REDACTED:openai-key\]/)
    assert.doesNotMatch(promptText(harness.requests[0]), new RegExp(SECRET_MARKER))
    assert.deepEqual(harness.warnings, [], 'an opt-out is not a degradation')
  } finally {
    harness.dispose()
  }
})

test('vault.enabled=false keeps the vault hook unused and warns once', async () => {
  const dataDir = makeDataDir()
  let captured = 0
  const hook: AutoCaptureHook = {
    async capture() {
      captured += 1
      return '{{vault:unused}}'
    },
  }
  const harness = makeHarness([extractionResponse([]), extractionResponse([])])
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        extraction: { debounceMs: 5 },
        vault: { enabled: false },
      }),
      { autoCaptureHook: hook },
    )
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', `The key is ${SECRET}.`),
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )

    await waitFor(() => harness.requests.length === 1, 'one extraction request')
    assert.equal(captured, 0, 'the disabled vault is never called')
    assert.match(promptText(harness.requests[0]), /\[REDACTED:openai-key\]/)
    assert.equal(harness.warnings.length, 1, 'a disabled vault with detected secrets is a health note')
    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /vault is disabled/i)
    assert.doesNotMatch(logged, new RegExp(SECRET_MARKER), 'the note carries no value')

    // A second turn that also quotes a secret must not repeat the note.
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m3', 'user', `Another key ${SECRET} is here.`),
          message('m4', 'assistant', 'Noted again.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length === 2, 'a second extraction request')
    assert.equal(harness.warnings.length, 1, 'the health note is emitted once, not per turn')
  } finally {
    harness.dispose()
  }
})

test('a failing vault hook degrades to redaction with one value-free warning', async () => {
  const dataDir = makeDataDir()
  const hook: AutoCaptureHook = {
    async capture(secret) {
      throw new Error(`vault unavailable for ${secret.value}`)
    },
  }
  const harness = makeHarness([extractionResponse([])])
  try {
    apply(harness.ctx, plainConfig(dataDir), { autoCaptureHook: hook })
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', `The key is ${SECRET}.`),
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )

    await waitFor(() => harness.requests.length === 1, 'one extraction request')
    assert.match(promptText(harness.requests[0]), /\[REDACTED:openai-key\]/)
    assert.doesNotMatch(promptText(harness.requests[0]), new RegExp(SECRET_MARKER))

    assert.equal(harness.warnings.length, 1, 'one warning per batch')
    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /capture degraded/i)
    assert.match(logged, /1 secret/i)
    assert.doesNotMatch(logged, new RegExp(SECRET_MARKER), 'the warning carries no value')
    assert.doesNotMatch(logged, /vault unavailable for/, 'the hook error text is not logged')
  } finally {
    harness.dispose()
  }
})

test('a stale secret never reaches the dedupe prompt or the audit log', async () => {
  const dataDir = makeDataDir()
  const staleId = seedMemory(dataDir, {
    scope: 'user',
    kind: 'fact',
    l0: 'Old deployment note',
    l1: `The deployment used ${SECRET} as its key.`,
    tags: [],
  })
  const dedup = dedupResponse({
    action: 'SKIP',
    targetId: staleId,
    reason: `the stored note already says ${SECRET}`,
  })
  const harness = makeHarness([extractionResponse([pnpmCandidate()]), dedup])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => auditCount(dataDir, 'skip') === 1, 'one skip audit row')

    assert.equal(harness.requests.length, 2)
    const prompt = promptText(harness.requests[1])
    assert.doesNotMatch(prompt, new RegExp(SECRET_MARKER), 'the stored row is redacted in the prompt')
    assert.match(prompt, /\[REDACTED:openai-key\]/)

    const audit = auditText(dataDir)
    assert.doesNotMatch(audit, new RegExp(SECRET_MARKER), 'the model reason is redacted before audit')
    assert.match(audit, /\[REDACTED:openai-key\]/)
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('dedupTopK = 0 still stores the candidate embedding', async () => {
  const dataDir = makeDataDir()
  seedMemory(
    dataDir,
    {
      scope: 'user',
      kind: 'fact',
      l0: 'An unrelated stored memory',
      l1: 'This row must not be compared with the candidate.',
    },
    [1, 0, 0, 0],
  )
  const harness = makeHarness([extractionResponse([pnpmCandidate()])])
  const fetch = installEmbeddingFetch(() => [0.6, 0.8, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir, { dedupTopK: 0 }))
    pnpmTurn(harness)

    await waitFor(() => memoryCount(dataDir) === 2, 'the candidate is created')

    assert.equal(harness.requests.length, 1, 'the dedupe model is not asked')
    const created = queryAll(
      dataDir,
      'SELECT vector, embedding_signature FROM memories WHERE l0 = ?',
      pnpmCandidate().l0,
    )[0]
    assert.ok(created, 'the candidate row exists')
    assert.notEqual(created?.vector, null, 'the embedding is still written')
    assert.equal(created?.embedding_signature, EMBEDDING_SIGNATURE)
    assert.ok(
      fetch.inputs.some((text) => text.includes('Prefers pnpm over npm')),
      'the candidate was embedded',
    )
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('the vector prefilter ignores memories below the dedupe threshold', async () => {
  const dataDir = makeDataDir()
  seedMemory(
    dataDir,
    {
      scope: 'user',
      kind: 'preference',
      l0: 'Uses yarn',
      l1: 'The user uses yarn for package management.',
    },
    [0, 1, 0, 0],
  )
  const harness = makeHarness([extractionResponse([pnpmCandidate()])])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => memoryCount(dataDir) === 2, 'the candidate is created')

    assert.equal(harness.requests.length, 1, 'a below-threshold memory never reaches the model')
    const active = queryAll(dataDir, "SELECT l0 FROM memories WHERE status = 'active'")
    assert.equal(active.length, 2)
    assert.ok(active.some((row) => row.l0 === pnpmCandidate().l0))
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('the vector prefilter only compares memories in the same scope', async () => {
  const dataDir = makeDataDir()
  seedMemory(
    dataDir,
    {
      scope: 'user',
      kind: 'fact',
      l0: 'A user-scoped memory with the same vector',
      l1: 'It must not be compared with a project candidate.',
    },
    [1, 0, 0, 0],
  )
  const harness = makeHarness([extractionResponse([pnpmCandidate()])])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    projectTurn(harness)

    await waitFor(() => memoryCount(dataDir) === 2, 'the project candidate is created')

    assert.equal(harness.requests.length, 1, 'a user memory never reaches a project dedupe')
    const rows = queryAll(dataDir, 'SELECT scope, project_key, l0 FROM memories')
    const created = rows.find((row) => row.l0 === pnpmCandidate().l0)
    assert.equal(created?.scope, 'project')
    assert.equal(created?.project_key, 'e:/repo')
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('the vector prefilter ignores archived memories', async () => {
  const dataDir = makeDataDir()
  const archivedId = seedMemory(
    dataDir,
    {
      scope: 'user',
      kind: 'preference',
      l0: 'Uses yarn',
      l1: 'The user uses yarn for package management.',
    },
    [1, 0, 0, 0],
  )
  archiveSeededMemory(dataDir, archivedId)
  const harness = makeHarness([extractionResponse([pnpmCandidate()])])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => memoryCount(dataDir) === 2, 'the candidate is created')

    assert.equal(harness.requests.length, 1, 'an archived memory is never offered to dedupe')
    const active = queryAll(dataDir, "SELECT l0 FROM memories WHERE status = 'active'")
    assert.equal(active.length, 1)
    assert.equal(active[0]?.l0, pnpmCandidate().l0)
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a project candidate is deduplicated against project memories', async () => {
  const dataDir = makeDataDir()
  const seededId = seedMemory(dataDir, {
    scope: 'project',
    projectKey: normalizeProjectKey('E:/repo'),
    kind: 'preference',
    l0: 'Uses npm',
    l1: 'The project uses npm for package management.',
    tags: ['npm'],
  }, [1, 0, 0, 0])
  const dedup = dedupResponse({
    action: 'MERGE',
    targetId: seededId,
    mergedL0: 'Prefers pnpm',
    mergedL1: 'The project prefers pnpm for package management.',
    reason: 'same project preference',
  })
  const harness = makeHarness([extractionResponse([pnpmCandidate()]), dedup])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    projectTurn(harness)

    await waitFor(() => auditCount(dataDir, 'merge') === 1, 'one project merge')

    assert.equal(memoryCount(dataDir), 1, 'the project memory is merged, not duplicated')
    assert.equal(harness.requests.length, 2)
    assert.match(promptText(harness.requests[1]), new RegExp(seededId))
    const row = queryAll(dataDir, 'SELECT project_key, l0 FROM memories')[0]
    assert.equal(row?.project_key, 'e:/repo')
    assert.equal(row?.l0, 'Prefers pnpm')
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a dedupe model failure falls back and reports one value-free warning', async () => {
  const dataDir = makeDataDir()
  seedMemory(
    dataDir,
    {
      scope: 'user',
      kind: 'preference',
      l0: 'Uses npm',
      l1: 'The user uses npm for package management.',
    },
    [1, 0, 0, 0],
  )
  const harness = makeHarness([
    extractionResponse([pnpmCandidate()]),
    () => {
      throw new Error('dedupe provider down')
    },
  ])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => auditCount(dataDir, 'skip') === 1, 'the fallback decision is applied')

    assert.equal(memoryCount(dataDir), 1, 'the fallback skipped the duplicate')
    assert.equal(harness.requests.length, 2, 'the model was asked and failed')
    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /dedupe model degraded/i)
    assert.match(logged, /1 candidate/i)
    assert.doesNotMatch(logged, /dedupe provider down/, 'model/transport output is not logged')
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a merge keeps target evidence immutable and appends incoming provenance', async () => {
  const dataDir = makeDataDir()
  const seededId = seedMemory(dataDir, {
    scope: 'user',
    kind: 'preference',
    l0: 'Uses npm',
    l1: 'The user uses npm for package management.',
    l2: 'Old full text about npm.',
  }, [1, 0, 0, 0])
  const candidate = { ...pnpmCandidate(), l2: 'New full text about pnpm.' }
  const dedup = dedupResponse({
    action: 'MERGE',
    targetId: seededId,
    mergedL0: 'Prefers pnpm',
    mergedL1: 'The user prefers pnpm for package management.',
    reason: 'same preference',
  })
  const harness = makeHarness([extractionResponse([candidate]), dedup])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => auditCount(dataDir, 'merge') === 1, 'one merge')

    const row = queryAll(dataDir, 'SELECT l2, provenance FROM memories')[0]
    assert.equal(row?.l2, 'Old full text about npm.', 'the target evidence layer is immutable')
    const provenance = JSON.parse(String(row?.provenance)) as Record<string, unknown>
    assert.deepEqual(provenance.messageIds, ['m1', 'm2'])
    assert.equal(provenance.grounding, 'we use pnpm here')
    assert.equal(provenance.summaryRevision, 1)
    assert.equal(provenance.summaryModel, 'merge')
    assert.equal((provenance.evidenceHistory as Array<{ grounding: string }>)[0]?.grounding, 'we use pnpm here')
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a similar memory is merged instead of duplicated', async () => {
  const dataDir = makeDataDir()
  const seededId = seedMemory(dataDir, {
    scope: 'user',
    kind: 'preference',
    l0: 'Uses npm',
    l1: 'The user uses npm for package management.',
    tags: ['npm'],
    importance: 0.5,
    confidence: 0.6,
    provenance: { sessionId: 'old-session', messageIds: ['old-1'] },
  })
  const dedup = dedupResponse({
    action: 'MERGE',
    targetId: seededId,
    mergedL0: 'Prefers pnpm',
    mergedL1: 'The user prefers pnpm for package management.',
    tags: ['pnpm', 'tooling'],
    reason: 'same package manager preference',
  })
  const harness = makeHarness([extractionResponse([pnpmCandidate()]), dedup])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => auditCount(dataDir, 'merge') === 1, 'one merge audit row')

    assert.equal(memoryCount(dataDir), 1, 'a merge updates the existing row')
    const row = queryAll(dataDir, 'SELECT * FROM memories')[0]
    assert.equal(row?.id, seededId)
    assert.equal(row?.status, 'active')
    assert.equal(row?.l0, 'Prefers pnpm')
    assert.equal(row?.l1, 'The user prefers pnpm for package management.')
    assert.equal(row?.importance, 0.9)
    assert.deepEqual(JSON.parse(String(row?.tags)), ['npm', 'pnpm', 'tooling'])
    const provenance = JSON.parse(String(row?.provenance)) as Record<string, unknown>
    assert.equal(provenance.sessionId, 'old-session')
    assert.deepEqual(provenance.messageIds, ['old-1', 'm1', 'm2'])
    assert.equal(provenance.grounding, 'we use pnpm here')
    assert.equal(provenance.speaker, 'user')
    assert.equal(provenance.summaryRevision, 1)
    assert.equal(provenance.summaryModel, 'merge')
    assert.notEqual(row?.vector, null)
    assert.equal(row?.embedding_signature, EMBEDDING_SIGNATURE)

    assert.equal(harness.requests.length, 2, 'one extraction and one dedupe call')
    assert.match(harness.requests[1].system ?? '', /deduplicat/i)
    assert.match(promptText(harness.requests[1]), new RegExp(seededId))
    assert.ok(
      fetch.inputs.some((text) => text.includes('Prefers pnpm over npm')),
      'the candidate summary and overview are embedded',
    )

    const audit = queryAll(dataDir, 'SELECT * FROM audit_log')[0]
    assert.equal(audit?.action, 'merge')
    assert.equal(audit?.memory_id, seededId)
    assert.equal(audit?.actor, 'extraction')
    const detail = JSON.parse(String(audit?.detail))
    assert.equal(detail.targetId, seededId)
    assert.equal(detail.reason, 'same package manager preference')
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a skipped candidate leaves the existing memory untouched', async () => {
  const dataDir = makeDataDir()
  const seededId = seedMemory(dataDir, {
    scope: 'user',
    kind: 'preference',
    l0: 'Uses npm',
    l1: 'The user uses npm for package management.',
    tags: ['npm'],
    importance: 0.5,
    confidence: 0.6,
    provenance: { sessionId: 'old-session', messageIds: ['old-1'] },
  })
  const dedup = dedupResponse({ action: 'SKIP', targetId: seededId, reason: 'duplicate' })
  const harness = makeHarness([extractionResponse([pnpmCandidate()]), dedup])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => auditCount(dataDir, 'skip') === 1, 'one skip audit row')

    assert.equal(memoryCount(dataDir), 1)
    const row = queryAll(dataDir, 'SELECT l0, l1 FROM memories')[0]
    assert.equal(row?.l0, 'Uses npm')
    assert.equal(row?.l1, 'The user uses npm for package management.')

    const audit = queryAll(dataDir, 'SELECT * FROM audit_log')[0]
    assert.equal(audit?.action, 'skip')
    assert.equal(audit?.memory_id, seededId)
    assert.equal(JSON.parse(String(audit?.detail)).reason, 'duplicate')
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a superseded memory is archived and linked to its replacement', async () => {
  const dataDir = makeDataDir()
  const seededId = seedMemory(dataDir, {
    scope: 'user',
    kind: 'preference',
    l0: 'Uses npm',
    l1: 'The user uses npm for package management.',
    tags: ['npm'],
    importance: 0.5,
    confidence: 0.6,
    provenance: { sessionId: 'old-session', messageIds: ['old-1'] },
  })
  const dedup = dedupResponse({
    action: 'SUPERSEDE',
    targetId: seededId,
    reason: 'the preference changed',
  })
  const harness = makeHarness([extractionResponse([pnpmCandidate()]), dedup])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => auditCount(dataDir, 'supersede') === 1, 'one supersede audit row')

    assert.equal(memoryCount(dataDir), 2, 'the replacement is a new row')
    const rows = queryAll(dataDir, 'SELECT id, status, l0 FROM memories ORDER BY l0')
    const archived = rows.find((row) => row.id === seededId)
    const replacement = rows.find((row) => row.id !== seededId)
    assert.equal(archived?.status, 'archived')
    assert.equal(replacement?.status, 'active')
    assert.equal(replacement?.l0, pnpmCandidate().l0)

    const links = queryAll(dataDir, 'SELECT from_id, to_id, rel FROM memory_links')
    assert.equal(links.length, 1)
    // Direction convention: from = the row being replaced, to = its replacement.
    assert.equal(links[0]?.from_id, seededId)
    assert.equal(links[0]?.to_id, replacement?.id)
    assert.equal(links[0]?.rel, 'superseded_by')

    const audit = queryAll(dataDir, 'SELECT * FROM audit_log')[0]
    assert.equal(audit?.action, 'supersede')
    assert.equal(audit?.memory_id, replacement?.id)
    assert.equal(JSON.parse(String(audit?.detail)).targetId, seededId)
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a low-utility candidate is rejected by admission', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'fact',
        l0: 'A weak and unimportant observation',
        l1: 'This observation is too weak to keep.',
        importance: 0.1,
        confidence: 0.9,
        tags: [],
        grounding: 'We use pnpm.',
      },
      {
        kind: 'fact',
        l0: 'Uses pnpm for installs',
        l1: 'The repository installs dependencies with pnpm.',
        importance: 0.8,
        confidence: 0.8,
        tags: ['pnpm'],
        grounding: 'We use pnpm.',
      },
    ]),
  ])
  try {
    // v0.3 defaults minImportance to 0 (the binary `keep` is the noise filter),
    // so this test opts into a threshold explicitly to exercise the gate.
    apply(harness.ctx, plainConfig(dataDir, { admission: { minImportance: 0.35 } }))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'We use pnpm.'),
          message('m2', 'assistant', 'Understood.'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 1, 'one admitted memory')

    const rows = queryAll(dataDir, 'SELECT l0 FROM memories')
    assert.equal(rows[0]?.l0, 'Uses pnpm for installs')
    assert.equal(harness.requests.length, 1, 'no dedupe call is made without a similar memory')
    assert.equal(auditCount(dataDir), 1)
  } finally {
    harness.dispose()
  }
})

test('a keep:false candidate costs no embedding and is not stored', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        keep: false,
        kind: 'fact',
        l0: 'Noise line',
        l1: 'Conversational noise that must be dropped.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
      },
      pnpmCandidate(),
    ]),
  ])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => memoryCount(dataDir) === 1, 'the kept candidate is stored')

    const noise = queryAll(dataDir, "SELECT COUNT(*) AS n FROM memories WHERE l0 = 'Noise line'")[0]
    assert.equal(noise?.n, 0, 'a keep:false candidate is never stored')
    assert.ok(
      fetch.inputs.every((text) => !text.includes('Noise line')),
      'a discarded candidate never reaches the embedder',
    )
    assert.ok(
      fetch.inputs.some((text) => text.includes('Prefers pnpm over npm')),
      'the kept candidate is still embedded',
    )
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

test('a trigger word forces a keep:false candidate and marks the audit', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        keep: false,
        kind: 'fact',
        l0: 'The deploy key lives in the vault',
        l1: 'The user explicitly asked to remember this.',
        importance: 0.1,
        confidence: 0.1,
        tags: [],
        grounding: '请记住：部署密钥在 vault 里。',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', '请记住：部署密钥在 vault 里。'),
          message('m2', 'assistant', '好的。'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 1, 'the forced candidate is stored')

    const row = queryAll(dataDir, 'SELECT importance FROM memories')[0]
    assert.equal(row?.importance, 0.7, 'a forced candidate is raised to 0.7')
    const audit = queryAll(dataDir, 'SELECT detail FROM audit_log')[0]
    assert.equal(JSON.parse(String(audit?.detail)).triggerWord, true)
  } finally {
    harness.dispose()
  }
})

test('an assistant reply alone does not trigger the force-keep bypass', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        keep: false,
        kind: 'fact',
        l0: 'The deploy key lives in the vault',
        l1: 'Only the assistant said this.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
        grounding: '把部署密钥放到 vault 里。',
      },
      {
        keep: true,
        kind: 'fact',
        l0: 'A control candidate that is really kept',
        l1: 'A normal candidate used to observe the batch.',
        importance: 0.2,
        confidence: 0.9,
        tags: [],
        grounding: '把部署密钥放到 vault 里。',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', '把部署密钥放到 vault 里。'),
          message('m2', 'assistant', '已记住，部署密钥在 vault 里。'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) >= 1, 'the batch is written')

    const rows = queryAll(dataDir, 'SELECT l0, importance FROM memories')
    assert.equal(rows.length, 1, 'the keep:false candidate stays dropped')
    assert.equal(rows[0]?.l0, 'A control candidate that is really kept')
    assert.equal(rows[0]?.importance, 0.2, 'the assistant reply must not raise importance')
    const audit = queryAll(dataDir, 'SELECT detail FROM audit_log')[0]
    assert.equal(JSON.parse(String(audit?.detail)).triggerWord, undefined)
  } finally {
    harness.dispose()
  }
})

test('a failure mid-batch rolls every write back', async () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    db.exec(
      `CREATE TRIGGER fail_boom BEFORE INSERT ON memories
         WHEN NEW.l0 LIKE 'BOOM%'
       BEGIN
         SELECT RAISE(ABORT, 'injected failure');
       END`,
    )
  } finally {
    db.close()
  }

  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'fact',
        l0: 'A perfectly valid first memory',
        l1: 'This candidate would be stored on its own.',
        importance: 0.8,
        confidence: 0.8,
        tags: [],
        grounding: 'Remember these two thin',
      },
      {
        kind: 'fact',
        l0: 'BOOM this insert fails by trigger',
        l1: 'The injected trigger aborts this batch.',
        importance: 0.8,
        confidence: 0.8,
        tags: [],
        grounding: 'Remember these two thin',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'Remember these two things.'),
          message('m2', 'assistant', 'Noted both.'),
        ],
      }),
    )

    await waitFor(() => harness.warnings.length > 0, 'a batch failure warning')
    assert.equal(memoryCount(dataDir), 0, 'the whole batch is rolled back')
    assert.equal(auditCount(dataDir), 1, 'the failure itself is audited, the memories are rolled back')
    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /memory extraction failed/i)
    assert.match(logged, /injected failure/i, 'the rollback reason reaches the log')
  } finally {
    harness.dispose()
  }
})

test('an unavailable embedder degrades to creation without a vector', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([extractionResponse([pnpmCandidate()])])
  const fetch = installFailingFetch('embedding provider is down')
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    pnpmTurn(harness)

    await waitFor(() => memoryCount(dataDir) === 1, 'one stored memory')

    const row = queryAll(dataDir, 'SELECT l0, vector FROM memories')[0]
    assert.equal(row?.l0, 'Prefers pnpm over npm')
    assert.equal(row?.vector, null, 'no vector is stored when embedding failed')
    assert.equal(harness.requests.length, 1, 'without similarity the dedupe model is not asked')

    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /similarity/i)
  } finally {
    fetch.restore()
    harness.dispose()
  }
})

// ── v0.5.1 acceptance ──────────────────────────────────────────────────────────────────
// These are the rows from the design's §7 that the mechanism above makes true. Each names the
// code whose removal must turn it red.

test('A1 failure: a question never becomes a memory', async () => {
  // The failure itself. The assistant asked whether to remove a column; the extractor read
  // that as a decision; the next turn treated it as approval and deleted the column.
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'decision',
        l0: 'Decided to delete the visibility column',
        l1: 'The column was removed.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
        grounding: '要我现在回滚吗',
      },
      {
        // A second candidate quoting the assistant, of a different kind: removing the input
        // filter or the quote check must make at least one of them land.
        kind: 'fact',
        l0: 'The assistant suggested rolling back',
        l1: 'The assistant floated a rollback.',
        importance: 0.6,
        confidence: 0.6,
        tags: [],
        grounding: '要我现在回滚吗',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'visibility 是什么时候上线的？'),
          message('m2', 'assistant', '要我现在回滚吗？还是留到下一版？'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length > 0, 'the extractor ran')
    await new Promise((resolve) => setTimeout(resolve, 120))

    const rows = queryAll(dataDir, 'SELECT kind, l0 FROM memories')
    assert.deepEqual(
      rows,
      [],
      'nothing the assistant said may reach the store, in any kind',
    )
    // And the model itself was never shown the assistant's question.
    const prompt = promptText(harness.requests[0]!)
    assert.doesNotMatch(prompt, /要我现在回滚吗/, 'the assistant turn is not fed to the extractor')
    assert.match(prompt, /visibility 是什么时候上线的/, 'the user turn is')
  } finally {
    harness.dispose()
  }
})

test('A2 a candidate quoting the assistant is dropped, whatever its kind', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'lesson',
        l0: 'A lesson only the assistant stated',
        l1: 'Only the assistant said this.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
        grounding: 'I think we should use pnpm',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'How should we install dependencies?'),
          message('m2', 'assistant', 'I think we should use pnpm for this repository.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length > 0, 'the extractor ran')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.deepEqual(queryAll(dataDir, 'SELECT kind FROM memories'), [])
  } finally {
    harness.dispose()
  }
})

test('A3 a candidate with no quote is dropped', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'fact',
        l0: 'An unquoted assertion',
        l1: 'No grounding at all.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'We use pnpm here.'),
          // The turn needs a reply to reach the extraction threshold; that reply is not fed
          // to the extractor, which is the point of the release.
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length > 0, 'the extractor ran')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.deepEqual(queryAll(dataDir, 'SELECT kind FROM memories'), [])
  } finally {
    harness.dispose()
  }
})

test('A4 a candidate quoting the user is kept', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'preference',
        l0: 'Prefers pnpm',
        l1: 'The user uses pnpm.',
        importance: 0.8,
        confidence: 0.8,
        tags: [],
        grounding: 'We use pnpm here',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'We use pnpm here.'),
          // The turn needs a reply to reach the extraction threshold; that reply is not fed
          // to the extractor, which is the point of the release.
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )
    await waitFor(() => memoryCount(dataDir) === 1, 'the memory is stored')
  } finally {
    harness.dispose()
  }
})

test('A5 a user question does not become a decision', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'decision',
        l0: 'Decided to roll back',
        l1: 'The rollback was agreed.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
        grounding: '要我现在回滚吗',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', '要我现在回滚吗？'),
          // The turn needs a reply to reach the extraction threshold; that reply is not fed
          // to the extractor, which is the point of the release.
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length > 0, 'the extractor ran')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.deepEqual(
      queryAll(dataDir, "SELECT kind FROM memories WHERE kind = 'decision'"),
      [],
      'the user asked; they did not decide',
    )
  } finally {
    harness.dispose()
  }
})

test('A7 a negated remember does not open the assistant turn', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'fact',
        l0: 'An assistant claim',
        l1: 'Only the assistant said this.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
        grounding: 'the deploy key is in the vault',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', '不要记住这个。'),
          message('m2', 'assistant', 'Understood — the deploy key is in the vault.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length > 0, 'the extractor ran')
    await new Promise((resolve) => setTimeout(resolve, 120))
    const prompt = promptText(harness.requests[0]!)
    assert.doesNotMatch(prompt, /\[assistant\]/, 'a negated remember opens nothing')
    assert.deepEqual(queryAll(dataDir, 'SELECT kind FROM memories'), [])
  } finally {
    harness.dispose()
  }
})

test('A8 an affirmative remember opens the assistant turn', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'fact',
        l0: 'Deploy key location',
        l1: 'The deploy key lives in the vault.',
        importance: 0.8,
        confidence: 0.8,
        tags: [],
        grounding: 'the deploy key is in the vault',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', '记住这个。'),
          message('m2', 'assistant', 'The deploy key is in the vault.'),
        ],
      }),
    )
    await waitFor(() => memoryCount(dataDir) === 1, 'the assistant turn is available on request')
    const prompt = promptText(harness.requests[0]!)
    assert.match(prompt, /\[assistant\]/, 'the user asked for it this turn')
  } finally {
    harness.dispose()
  }
})

test('A9 forceKeep does not bypass the quote check', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'fact',
        l0: 'An invented fact',
        l1: 'Nothing in the turn supports this.',
        importance: 0.9,
        confidence: 0.9,
        tags: [],
        grounding: 'a sentence nobody said',
      },
    ]),
  ])
  try {
    apply(harness.ctx, plainConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', '记住这个。'),
          // The turn needs a reply to reach the extraction threshold; that reply is not fed
          // to the extractor, which is the point of the release.
          message('m2', 'assistant', 'Noted.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length > 0, 'the extractor ran')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.deepEqual(
      queryAll(dataDir, 'SELECT kind FROM memories'),
      [],
      '"remember this" is an instruction to remember, not permission to invent',
    )
  } finally {
    harness.dispose()
  }
})

test('A14 merging two turns keeps both user messages', async () => {
  // The flush path rebuilds the extractor input from `messages`. A merge that concatenated only
  // `text` dropped the later turn's user message, so knowledge the user had just stated was
  // silently never sent to the extractor.
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([
      {
        kind: 'preference',
        l0: 'Uses journald for logs',
        l1: 'The user switched logging to journald.',
        importance: 0.8,
        confidence: 0.8,
        tags: [],
        grounding: 'we switched to journald',
      },
    ]),
  ])
  try {
    apply(
      harness.ctx,
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 50 } }),
    )
    // Both stops carry a complete user/assistant turn so each passes minNewMessages=2.
    // They arrive synchronously inside the debounce window and must become one extraction.
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'hello there'),
          message('m2', 'assistant', 'hi'),
        ],
      }),
    )
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'hello there'),
          message('m2', 'assistant', 'hi'),
          message('m3', 'user', 'we switched to journald'),
          message('m4', 'assistant', 'noted'),
        ],
      }),
    )
    await waitFor(() => memoryCount(dataDir) === 1, 'the merged turns are extracted')
    assert.equal(harness.requests.length, 1, 'two queued turns produce one extractor call')
    const prompt = promptText(harness.requests[0]!)
    assert.match(prompt, /hello there/, 'the earlier user message survived the merge')
    assert.match(prompt, /we switched to journald/, 'the later user message survived the merge')
  } finally {
    harness.dispose()
  }
})

test('a merged empty extraction claims every turn in one transaction', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness([extractionResponse([])])
  const messages = [
    message('m1', 'user', 'hello there'),
    message('m2', 'assistant', 'hi'),
    message('m3', 'user', 'we switched to journald'),
    message('m4', 'assistant', 'noted'),
  ]
  try {
    apply(harness.ctx, plainConfig(dataDir, { debounceMs: 50 }))
    stopTurn(harness, fakeAgent({ sessionId: 'session-empty-merged', messages: messages.slice(0, 2) }))
    stopTurn(harness, fakeAgent({ sessionId: 'session-empty-merged', messages }))

    await waitFor(() => auditCount(dataDir, 'extract-empty') === 1, 'the merged empty completion')
    assert.equal(harness.requests.length, 1, 'the two turns share one extraction')
    const prompt = promptText(harness.requests[0]!)
    assert.match(prompt, /hello there/)
    assert.match(prompt, /we switched to journald/)
    assert.deepEqual(
      queryAll(dataDir, 'SELECT turn_key FROM extracted_turns ORDER BY turn_key').map((row) => row.turn_key),
      ['m1', 'm3'],
      'an empty response completes every turn, not only the last one',
    )
    assert.equal(
      queryAll(
        dataDir,
        'SELECT last_user_message_id FROM session_watermarks WHERE session_id = ?',
        'session-empty-merged',
      )[0]?.last_user_message_id,
      'm3',
    )
    const observation = queryAll(dataDir, "SELECT detail FROM audit_log WHERE action = 'extract-empty'")[0]
    assert.deepEqual(JSON.parse(String(observation?.detail)), {
      sessionId: 'session-empty-merged',
      turnKeys: ['m1', 'm3'],
      empty: true,
    })
  } finally {
    harness.dispose()
  }
})

// ---- v0.7.0: a turn is extracted once ----

test('R1 stopping the same turn twice extracts it once', async () => {
  // Turn-stopping fires repeatedly within a turn. The assistant tail grows each time, so the
  // message set changes while the user message does not — which is how one sentence was extracted
  // repeatedly while the turn remained open.
  //
  // The harness is given enough responses for a second extraction on purpose. With only one set,
  // a second attempt would fail on a missing step and leave the store unchanged, and the test
  // would pass whether or not the guard existed.
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([pnpmCandidate()]),
    dedupResponse({ action: 'CREATE' }),
    extractionResponse([{ ...pnpmCandidate(), l0: 'Second', l1: 'Second.' }]),
    dedupResponse({ action: 'CREATE' }),
  ])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-repeat',
        messages: [
          message('u1', 'user', 'We use pnpm here, not npm.'),
          message('a1', 'assistant', 'Noted, pnpm it is.'),
        ],
      }),
    )
    await waitFor(() => memoryCount(dataDir) === 1, 'the first extraction stores one row')
    const callsAfterFirst = harness.requests.length

    // Same user message, one more assistant message: the turn has not advanced.
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-repeat',
        messages: [
          message('u1', 'user', 'We use pnpm here, not npm.'),
          message('a1', 'assistant', 'Noted, pnpm it is.'),
          message('a2', 'assistant', 'Anything else?'),
        ],
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(memoryCount(dataDir), 1, 'still one row')
    assert.equal(harness.requests.length, callsAfterFirst, 'and no second model call')
  } finally {
    fetch.restore()
  }
})

test('a merged payload keeps an unclaimed earlier turn when the later turn is already claimed', () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    recordExtractedTurn(db, 'u2', 'session-partial-claim', 1)
    const filtered = filterUnclaimedTurns(db, {
      sessionId: 'session-partial-claim',
      text: 'merged',
      messages: [
        { role: 'user', id: 'u1', text: 'Earlier unclaimed pnpm decision.' },
        { role: 'user', id: 'u2', text: 'Later claimed decision must be skipped.' },
      ],
      messageIds: ['u1', 'a1', 'u2', 'a2'],
    })
    assert.ok(filtered)
    assert.deepEqual(filtered.messages.map((message) => message.id), ['u1'])
    assert.deepEqual(filtered.messageIds, ['u1', 'a1'])
    assert.deepEqual(filtered.thresholdMessageIds, ['u1', 'a1', 'u2', 'a2'])
  } finally {
    db.close()
  }
})

test('R2 the turn key distinguishes messages and the tables round-trip', () => {
  // The integration path is covered by R1. This pins the storage contract directly: a key is a
  // message id, the watermark advances only when told to, and both survive a reopen.
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    assert.equal(hasExtractedTurn(db, 'm1'), false, 'nothing recorded yet')
    assert.equal(recordExtractedTurn(db, 'm1', 'session-r2', 1000), true)
    assert.equal(hasExtractedTurn(db, 'm1'), true)
    assert.equal(hasExtractedTurn(db, 'm3'), false, 'a different message is a different turn')

    assert.equal(watermarkOf(db, 'session-r2'), undefined)
    setWatermark(db, 'session-r2', 'm1', 1000)
    assert.equal(watermarkOf(db, 'session-r2'), 'm1')
    setWatermark(db, 'session-r2', 'm3', 2000)
    assert.equal(watermarkOf(db, 'session-r2'), 'm3', 'the watermark advances')

    // Recording the same turn twice is a no-op, not an error, and the second
    // caller learns that it did not win the claim.
    assert.equal(recordExtractedTurn(db, 'm1', 'session-r2', 3000), false)
    assert.equal(hasExtractedTurn(db, 'm1'), true)
  } finally {
    db.close()
  }
  // Both tables are plain rows, so a reopen sees them.
  const again = openDb(dataDir)
  try {
    assert.equal(hasExtractedTurn(again, 'm1'), true)
    assert.equal(watermarkOf(again, 'session-r2'), 'm3')
  } finally {
    again.close()
  }
})

test('R2b a turn claim commits or rolls back with its transaction', () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    db.exec('BEGIN IMMEDIATE')
    assert.equal(recordExtractedTurn(db, 'rollback-key', 'session-r2b', 1000), true)
    db.exec('ROLLBACK')
    assert.equal(hasExtractedTurn(db, 'rollback-key'), false, 'a rolled-back claim is reusable')

    db.exec('BEGIN IMMEDIATE')
    assert.equal(recordExtractedTurn(db, 'rollback-key', 'session-r2b', 2000), true)
    db.exec('COMMIT')
    assert.equal(hasExtractedTurn(db, 'rollback-key'), true)
  } finally {
    db.close()
  }
})

test('R4 an empty extraction records turn, watermark and observation atomically', () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    assert.equal(
      recordEmptyExtraction(db, {
        sessionId: 'session-empty',
        turnKey: 'empty-1',
        at: 1000,
      }),
      true,
    )
    assert.equal(hasExtractedTurn(db, 'empty-1'), true)
    assert.equal(watermarkOf(db, 'session-empty'), 'empty-1')
    const observations = db
      .prepare("SELECT detail FROM audit_log WHERE action = 'extract-empty'")
      .all()
    assert.equal(observations.length, 1)
    assert.deepEqual(JSON.parse(String(observations[0]?.detail)), {
      sessionId: 'session-empty',
      turnKey: 'empty-1',
      empty: true,
    })

    assert.equal(
      recordEmptyExtraction(db, {
        sessionId: 'session-empty',
        turnKey: 'empty-1',
        lastUserMessageId: 'should-not-advance',
        at: 2000,
      }),
      false,
      'a conflicting empty completion is skipped',
    )
    assert.equal(watermarkOf(db, 'session-empty'), 'empty-1')
    assert.equal(
      Number(
        db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'extract-empty'").get()
          ?.n ?? 0,
      ),
      1,
    )
  } finally {
    db.close()
  }
})

test('R4b an empty extraction observation failure rolls back turn and watermark', () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    db.exec(`CREATE TRIGGER block_empty_observation
      BEFORE INSERT ON audit_log
      WHEN NEW.action = 'extract-empty'
      BEGIN
        SELECT RAISE(ABORT, 'empty observation blocked');
      END`)
    assert.throws(
      () =>
        recordEmptyExtraction(db, {
          sessionId: 'session-empty-rollback',
          turnKey: 'empty-rollback',
          at: 1000,
        }),
      /empty observation blocked/,
    )
    assert.equal(hasExtractedTurn(db, 'empty-rollback'), false)
    assert.equal(watermarkOf(db, 'session-empty-rollback'), undefined)
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'extract-empty'").get()?.n ?? 0),
      0,
    )
  } finally {
    db.close()
  }
})

test('R4c a conflict in a merged empty extraction rolls back every earlier claim', () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    assert.equal(recordExtractedTurn(db, 'empty-claimed', 'session-empty-conflict', 1), true)
    setWatermark(db, 'session-empty-conflict', 'before-merge', 1)

    assert.equal(
      recordEmptyExtraction(db, {
        sessionId: 'session-empty-conflict',
        turnKeys: ['empty-new', 'empty-claimed'],
        at: 2000,
      }),
      false,
    )
    assert.equal(hasExtractedTurn(db, 'empty-new'), false, 'the first insert rolled back with the batch')
    assert.equal(hasExtractedTurn(db, 'empty-claimed'), true, 'the existing claimant is unchanged')
    assert.equal(watermarkOf(db, 'session-empty-conflict'), 'before-merge')
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'extract-empty'").get()?.n ?? 0),
      0,
      'a conflicting batch writes no empty-completion observation',
    )
  } finally {
    db.close()
  }
})

test('R3 a turn whose record cannot be written leaves no rows behind', async () => {
  // `recordExtractedTurn` used to run after the batch had committed. A failure there left the rows
  // in the store and the turn unrecorded, so the next turn-stopping extracted the same user message
  // again — and append-only turned that into a second row instead of a retry. The record now
  // commits with the rows, or neither does.
  const dataDir = makeDataDir()
  const harness = makeHarness([
    extractionResponse([pnpmCandidate()]),
    extractionResponse([pnpmCandidate()]),
  ])
  const fetch = installEmbeddingFetch(() => [1, 0, 0, 0])
  const turn = (): unknown =>
    fakeAgent({
      sessionId: 'session-record',
      messages: [
        message('u1', 'user', 'We use pnpm here, not npm.'),
        message('a1', 'assistant', 'Noted, pnpm it is.'),
      ],
    })
  try {
    apply(harness.ctx, embeddingConfig(dataDir))
    const blocker = openDb(dataDir)
    try {
      blocker.exec(
        "CREATE TRIGGER block_turn_record BEFORE INSERT ON extracted_turns BEGIN SELECT RAISE(ABORT, 'blocked'); END",
      )
    } finally {
      blocker.close()
    }

    stopTurn(harness, turn())
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(memoryCount(dataDir), 0, 'the rows went down with the record')

    const unblock = openDb(dataDir)
    try {
      unblock.exec('DROP TRIGGER block_turn_record')
    } finally {
      unblock.close()
    }

    // Nothing was recorded either, so the next stop retries the turn rather than losing it.
    stopTurn(harness, turn())
    await waitFor(() => memoryCount(dataDir) === 1, 'the retry stores the turn')
    assert.equal(
      queryAll(dataDir, 'SELECT turn_key AS k FROM extracted_turns')[0]?.k,
      'u1',
      'and the retry records it',
    )
  } finally {
    fetch.restore()
    harness.dispose()
  }
})
