import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { MemoryRemote, VaultSession } from '../../src/remote.ts'
import { Config } from '../../src/config.ts'
import { apply } from '../../src/index.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'

/** One model request the fake `ctx.llm` received. */
interface RecordedRequest {
  provider: string
  model: string
  system?: string
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>
  temperature?: number
  signal?: AbortSignal
}

/** A plugin context that captures `agent/turn-stopping` and serves a fake LLM. */
interface Harness {
  ctx: Context
  listeners: Map<string, unknown[]>
  requests: RecordedRequest[]
  warnings: unknown[]
  dispose(): Promise<void>
}

const createdDirs: string[] = []

/** Fresh database directory for one test. */
function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-extract-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/**
 * Build a minimal host around `apply`.
 *
 * @param response Raw text the fake model streams back.
 * @param sessionSelection Whether the host exposes `agentDefaultModel`.
 * @returns The context, recorded listeners/requests and a disposer.
 */
function makeHarness(response: string, sessionSelection = true, responseDelayMs = 0): Harness {
  const listeners = new Map<string, unknown[]>()
  const requests: RecordedRequest[] = []
  const warnings: unknown[] = []
  const disposers: Array<() => void | Promise<void>> = []

  const llm = {
    async *stream(options: RecordedRequest) {
      requests.push(options)
      if (responseDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, responseDelayMs))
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
      if (name === 'agentDefaultModel' && sessionSelection) {
        return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) }
      }
      if (name === 'llm') return llm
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
    async dispose() {
      while (disposers.length > 0) await disposers.pop()!()
    },
  }
}

/** One derived session message in the shape `lib/types` documents. */
function message(id: string, role: string, text: string): unknown {
  return { id, role, content: [{ type: 'text', text }] }
}

/** A structurally valid live agent with a fake session log. */
function fakeAgent(options: {
  sessionId: string
  depth?: number
  cwd?: string
  messages: unknown[]
}): unknown {
  const header: Record<string, unknown> = {}
  if (options.depth !== undefined) header.delegationDepth = options.depth
  if (options.cwd !== undefined) header.cwd = options.cwd
  return {
    id: 'agent-1',
    session: {
      id: options.sessionId,
      header,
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

/** Count memory rows through a separate connection. */
function memoryCount(dataDir: string): number {
  const db = openDb(dataDir)
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM memories').get()
    return typeof row?.n === 'number' ? row.n : 0
  } finally {
    db.close()
  }
}

const TWO_MEMORIES = JSON.stringify({
  memories: [
    {
      kind: 'preference',
      l0: 'Prefers pnpm',
      l1: 'The user always uses pnpm for package management.',
      importance: 0.9,
      confidence: 0.8,
      tags: ['pnpm', 'tooling'],
      grounding: 'we use pnpm here',
      evidence: { text: 'We use pnpm here. The repo is TypeScript.', quote: 'we use pnpm here' },
    },
    {
      kind: 'fact',
      l0: 'Repository is TypeScript',
      l1: 'Modules are TypeScript compiled by tsc.',
      importance: 0.7,
      confidence: 0.9,
      tags: ['typescript'],
      grounding: 'the repo is typescript',
    },
  ],
})

test('a finished turn is extracted and stored with provenance', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(TWO_MEMORIES)
  try {
    apply(
      harness.ctx,
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 5 }, write: { source: 'test-extractor' } }),
    )

    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'We use pnpm here. The repo is TypeScript.'),
          message('m2', 'assistant', 'Understood, pnpm it is.'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 2, 'two stored memories')

    const db = openDb(dataDir)
    try {
      const rows = db
        .prepare('SELECT id, scope, kind, l0, l1, l2, source, search_text, tags, importance, confidence, provenance FROM memories ORDER BY l0')
        .all()
      assert.equal(rows.length, 2)

      const preference = rows[0]
      assert.equal(preference.scope, 'user')
      assert.equal(preference.kind, 'preference')
      assert.equal(preference.l0, 'Prefers pnpm')
      assert.equal(preference.l1, 'The user always uses pnpm for package management.')
      assert.equal(preference.l2, 'We use pnpm here. The repo is TypeScript.')
      assert.equal(preference.source, 'test-extractor')
      assert.match(String(preference.search_text), /we use pnpm here/i)
      assert.deepEqual(JSON.parse(String(preference.tags)), ['pnpm', 'tooling'])
      assert.equal(preference.importance, 0.9)
      assert.equal(preference.confidence, 0.8)
      const preferenceProvenance = JSON.parse(String(preference.provenance))
      assert.equal(preferenceProvenance.sessionId, 'session-1')
      assert.deepEqual(preferenceProvenance.messageIds, ['m1', 'm2'])
      assert.equal(preferenceProvenance.grounding, 'we use pnpm here')
      assert.equal(preferenceProvenance.speaker, 'user')
      assert.match(preferenceProvenance.evidenceId, /^EVD-[0-9a-f-]+$/u)
      assert.equal(preferenceProvenance.summaryOf, preferenceProvenance.evidenceId)
      assert.equal(preferenceProvenance.summaryRevision, 1)
      assert.equal(typeof preferenceProvenance.summaryUpdatedAt, 'number')
      assert.ok(
        searchFts(db, 'here').some((hit) => hit.id === preference.id),
        'original evidence is searchable even when the word is absent from the summary',
      )
      const factProvenance = JSON.parse(String(rows[1].provenance))
      assert.equal(factProvenance.sessionId, 'session-1')
      assert.deepEqual(factProvenance.messageIds, ['m1', 'm2'])
      assert.equal(factProvenance.grounding, 'the repo is typescript')
      assert.equal(factProvenance.speaker, 'user')
      assert.match(factProvenance.evidenceId, /^EVD-[0-9a-f-]+$/u)
      assert.equal(factProvenance.summaryOf, factProvenance.evidenceId)
    } finally {
      db.close()
    }

    assert.equal(harness.requests.length, 1)
    const request = harness.requests[0]
    assert.equal(request.provider, 'fake-provider')
    assert.equal(request.model, 'fake-model')
    assert.equal(request.temperature, 0)
    assert.match(request.system ?? '', /memory extractor/i)
    assert.match(request.system ?? '', /at most 5 memories/i)
    assert.equal(request.messages[0].role, 'user')
    assert.match(request.messages[0].content[0].text ?? '', /\[user\] We use pnpm here\./)
    // v0.5.1: the assistant's own reply is not fed to the extractor. It is context, not a
    // knowledge source — an assistant turn cannot become a memory.
    assert.doesNotMatch(request.messages[0].content[0].text ?? '', /\[assistant\]/)
    assert.deepEqual(harness.warnings, [], 'a healthy extraction logs nothing')
  } finally {
    await harness.dispose()
  }
})

test('a delegated turn stores project-scope memories keyed by cwd', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(
    JSON.stringify({
      memories: [
        {
          kind: 'decision',
          l0: 'Use Docker for deployment',
          l1: 'The project deploys with Docker.',
          importance: 0.6,
          confidence: 0.7,
          tags: [],
          // A decision must be attributable to the user turn, or the write path
          // demotes it to `fact` (v0.5.0). This test is about scope attribution, so
          // the grounding points at what the user actually said.
          grounding: 'Deploy with Docker please.',
        },
      ],
    }),
  )
  try {
    apply(
      harness.ctx,
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 5 } }),
    )

    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'child-1',
        depth: 1,
        cwd: 'E:/repo',
        messages: [
          message('m1', 'user', 'Deploy with Docker please.'),
          message('m2', 'assistant', 'Docker it is.'),
        ],
      }),
    )

    await waitFor(() => memoryCount(dataDir) === 1, 'one stored project memory')

    const db = openDb(dataDir)
    try {
      const row = db.prepare('SELECT scope, kind, project_key, provenance FROM memories').get()
      assert.equal(row?.scope, 'project')
      assert.equal(row?.kind, 'decision')
      assert.equal(row?.project_key, 'e:/repo')
      const provenance = JSON.parse(String(row?.provenance))
      assert.deepEqual(provenance.messageIds, ['m1', 'm2'])
      assert.match(provenance.decisionId, /^DEC-[0-9a-f-]+$/u)
      assert.match(provenance.evidenceId, /^EVD-[0-9a-f-]+$/u)
      assert.equal(provenance.summaryOf, provenance.evidenceId)
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('the collector budget uses the token-estimate upper bound', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(JSON.stringify({ memories: [] }))
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        extraction: { debounceMs: 5, maxInputTokens: 100 },
      }),
    )

    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'u'.repeat(350)),
          message('m2', 'assistant', 'a'.repeat(350)),
        ],
      }),
    )

    await waitFor(() => harness.requests.length === 1, 'one extraction request')
    const userText = harness.requests[0].messages[0].content[0].text ?? ''
    // 100 tokens is up to 400 Latin characters; a 2x bound would cut this to 200.
    assert.ok(userText.length > 200, `the collector kept ${userText.length} characters`)
    assert.ok(userText.length <= 400, 'the collector never exceeds the 4x upper bound')
  } finally {
    await harness.dispose()
  }
})

test('a malformed model response logs a short, safe error', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness('{"memories": [ MODEL_MARKER_XYZ ]}')
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        extraction: { debounceMs: 5 },
      }),
    )

    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'We use pnpm here. The repo is TypeScript.'),
          message('m2', 'assistant', 'Understood.'),
        ],
      }),
    )

    await waitFor(() => harness.warnings.length > 0, 'an extraction warning')
    const logged = harness.warnings
      .map((entry) => (Array.isArray(entry) ? entry.join(' ') : String(entry)))
      .join('\n')
    assert.match(logged, /invalid-json/, 'the log names the failure code')
    assert.doesNotMatch(logged, /MODEL_MARK/, 'the log never quotes the model output')
    assert.equal(memoryCount(dataDir), 0)
  } finally {
    await harness.dispose()
  }
})

test('project refresh deduplicates one root and unload waits for it', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(JSON.stringify({ memories: [] }))
  let scans = 0
  let completed = false
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        extraction: { enabled: false },
        project: { refreshMinutes: 0 },
      }),
      {
        projectScan: async () => {
          scans += 1
          await new Promise((resolve) => setTimeout(resolve, 150))
          completed = true
          return {
            files: [],
            skipped: { binary: 0, tooLarge: 0, ignored: 0 },
            truncated: false,
            incomplete: false,
            unreadable: 0,
          }
        },
      },
    )
    const handler = harness.listeners.get('agent/pre-step')?.[0] as
      | ((payload: unknown, next: () => Promise<unknown>) => unknown)
      | undefined
    assert.ok(handler !== undefined)
    const payload = { agent: { session: { header: { cwd: 'E:/repo-refresh' } } } }
    const first = handler(payload, async () => ({}))
    const second = handler(payload, async () => ({}))
    await waitFor(() => scans === 1, 'one root scan')
    const closing = harness.dispose()
    await closing
    await Promise.all([first, second])
    assert.equal(completed, true, 'unload waits for the in-flight root refresh')
    assert.equal(scans, 1, 'concurrent pre-steps share the per-root refresh promise')
  } finally {
    await harness.dispose()
  }
})

test('unload waits for an in-flight extraction before closing the database', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(TWO_MEMORIES, true, 150)
  try {
    apply(
      harness.ctx,
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 5 } }),
    )
    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-unload',
        messages: [
          message('unload-1', 'user', 'We use pnpm here. The repo is TypeScript.'),
          message('unload-2', 'assistant', 'Understood.'),
        ],
      }),
    )
    await waitFor(() => harness.requests.length === 1, 'in-flight model call')
    await harness.dispose()
    assert.notEqual(harness.requests[0].signal?.aborted, true, 'unload does not cancel the running extraction')
    assert.equal(memoryCount(dataDir), 2, 'the drained extraction commits before SQLite closes')
  } finally {
    await harness.dispose()
  }
})

test('unload bounds a stuck extraction, refuses Remote work and safely finishes a delayed close', { timeout: 10_000 }, async (t) => {
  const dataDir = makeDataDir()
  const ctx = new Context()
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('systemPrompt', { section: () => () => {} })
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }),
  })
  let releaseModel!: () => void
  const model = new Promise<void>((resolve) => { releaseModel = resolve })
  let request: RecordedRequest | undefined
  ctx.provide('llm', {
    async *stream(options: RecordedRequest) {
      request = options
      await model
      yield { type: 'text-delta', index: 0, text: TWO_MEMORIES }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const fiber = ctx.plugin({
    apply: (child) => apply(
      child,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        dream: { enabled: false },
        project: { enabled: false },
        extraction: { debounceMs: 5 },
        vault: { autoCapture: false },
      }),
    ),
  })
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const originalClose = DatabaseSync.prototype.close
  const closed: DatabaseSync[] = []
  let failClose = true
  let disposing: Promise<void> | undefined
  try {
    await fiber
    const remote = (ctx as unknown as { get(name: string): unknown }).get('memory') as MemoryRemote
    t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync) {
      closed.push(this)
      originalClose.call(this)
      if (failClose) throw new Error('CLOSE_FAILURE_PRIVATE_VALUE')
    })
    ;(ctx as unknown as { emit(event: string, payload: unknown): void }).emit(
      'agent/turn-stopping',
      {
        agent: fakeAgent({
          sessionId: 'session-stuck-unload',
          messages: [
            message('stuck-1', 'user', 'We use pnpm here. The repo is TypeScript.'),
            message('stuck-2', 'assistant', 'Understood.'),
          ],
        }),
        turn: 1,
        signal: new AbortController().signal,
      },
    )
    await waitFor(() => request !== undefined, 'in-flight extraction')

    const started = Date.now()
    disposing = fiber.dispose()
    await disposing
    assert.ok(Date.now() - started < 5_500, 'dispose honours the five-second budget plus timer scheduling allowance')
    assert.equal(closed.length, 0, 'SQLite stays open while the model promise is pending')
    assert.notEqual(request?.signal?.aborted, true, 'unload leaves the running extraction alive')
    await assert.rejects(
      () => remote.stats(),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/stopped',
    )

    releaseModel()
    await waitFor(() => closed.length === 1, 'deferred database close', 2_000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.throws(() => closed[0]!.prepare('SELECT 1'), /not open/i)
    assert.deepEqual(unhandled, [], 'a delayed close rejection is handled')
    const log = readdirSync(join(dataDir, 'logs'))
      .filter((file) => file.endsWith('.log'))
      .map((file) => readFileSync(join(dataDir, 'logs', file), 'utf8'))
      .join('\n')
    assert.match(log, /plugin unload database close failed/)
    assert.doesNotMatch(log, /CLOSE_FAILURE_PRIVATE_VALUE/, 'the close warning carries no failure value')
  } finally {
    failClose = false
    releaseModel()
    if (disposing !== undefined) await disposing
    await fiber.dispose()
    process.off('unhandledRejection', onUnhandled)
  }
})

test('unload defers database close until a timed-out Remote call finishes', { timeout: 10_000 }, async (t) => {
  const dataDir = makeDataDir()
  const ctx = new Context()
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('systemPrompt', { section: () => () => {} })
  const fiber = ctx.plugin({
    apply: (child) => apply(
      child,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        dream: { enabled: false },
        project: { enabled: false },
        extraction: { enabled: false },
        vault: { autoCapture: false },
      }),
    ),
  })
  let releaseInitialize!: () => void
  const initializeBlocked = new Promise<void>((resolve) => { releaseInitialize = resolve })
  let markInitializeStarted!: () => void
  const initializeStarted = new Promise<void>((resolve) => { markInitializeStarted = resolve })
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  const originalClose = DatabaseSync.prototype.close
  const closed: DatabaseSync[] = []
  let remoteCall: Promise<unknown> | undefined
  let disposing: Promise<void> | undefined
  process.on('unhandledRejection', onUnhandled)
  try {
    await fiber
    const remote = (ctx as unknown as { get(name: string): unknown }).get('memory') as MemoryRemote
    const session = (remote as unknown as { deps: { vaultSession: VaultSession } }).deps.vaultSession
    session.initialize = async () => {
      markInitializeStarted()
      await initializeBlocked
    }
    session.unlock = session.initialize
    t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync) {
      closed.push(this)
      originalClose.call(this)
    })
    const callErrors: unknown[] = []
    remoteCall = remote.vaultUnlock({ passphrase: 'delayed-test-passphrase' }).catch((error: unknown) => {
      callErrors.push(error)
    })
    await initializeStarted

    const started = Date.now()
    disposing = fiber.dispose()
    await disposing
    assert.ok(Date.now() - started < 5_500, 'dispose honours the shared five-second drain budget')
    assert.equal(closed.length, 0, 'SQLite stays open while the Remote call is pending')
    await assert.rejects(
      () => remote.stats(),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/stopped',
    )

    releaseInitialize()
    await remoteCall
    assert.deepEqual(callErrors, [], 'the admitted call finishes its post-await database audit')
    await waitFor(() => closed.length === 1, 'deferred Remote database close', 2_000)
    assert.throws(() => closed[0]!.prepare('SELECT 1'), /not open/i)
    assert.deepEqual(unhandled, [], 'a delayed close rejection is handled')
  } finally {
    releaseInitialize()
    if (remoteCall !== undefined) await remoteCall
    if (disposing !== undefined) await disposing
    await fiber.dispose()
    process.off('unhandledRejection', onUnhandled)
  }
})

test('an empty extraction commits turn and watermark together and retries after rollback', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(JSON.stringify({ memories: [] }))
  const agent = fakeAgent({
    sessionId: 'session-empty',
    messages: [
      message('empty-1', 'user', 'Nothing durable was said in this turn.'),
      message('empty-2', 'assistant', 'Understood.'),
    ],
  })
  try {
    apply(
      harness.ctx,
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 5 } }),
    )
    const db = openDb(dataDir)
    db.exec(`
      CREATE TRIGGER fail_empty_watermark
      BEFORE INSERT ON session_watermarks
      BEGIN
        SELECT RAISE(ABORT, 'forced watermark failure');
      END
    `)
    db.close()

    stopTurn(harness, agent)
    await waitFor(() => harness.warnings.length > 0, 'empty extraction failure')
    const failed = openDb(dataDir)
    try {
      assert.equal(failed.prepare('SELECT COUNT(*) AS n FROM extracted_turns').get()?.n, 0)
      assert.equal(failed.prepare('SELECT COUNT(*) AS n FROM session_watermarks').get()?.n, 0)
      assert.equal(failed.prepare('SELECT COUNT(*) AS n FROM memories').get()?.n, 0)
      failed.exec('DROP TRIGGER fail_empty_watermark')
    } finally {
      failed.close()
    }

    stopTurn(harness, agent)
    await waitFor(() => {
      const check = openDb(dataDir)
      try {
        return Number(check.prepare('SELECT COUNT(*) AS n FROM extracted_turns').get()?.n) === 1 &&
          Number(check.prepare('SELECT COUNT(*) AS n FROM session_watermarks').get()?.n) === 1
      } finally {
        check.close()
      }
    }, 'empty turn retry')
    assert.equal(harness.requests.length, 2)
  } finally {
    await harness.dispose()
  }
})

test('one cross-process turn claim writes only one batch', async () => {
  const dataDir = makeDataDir()
  const first = makeHarness(TWO_MEMORIES)
  const second = makeHarness(TWO_MEMORIES)
  const agent = fakeAgent({
    sessionId: 'session-shared',
    messages: [
      message('shared-1', 'user', 'We use pnpm here. The repo is TypeScript.'),
      message('shared-2', 'assistant', 'Understood.'),
    ],
  })
  try {
    const config = () => Config({
      dataDir,
      embedding: { enabled: false },
      rerank: { enabled: false },
      extraction: { debounceMs: 5 },
    })
    apply(first.ctx, config())
    apply(second.ctx, config())
    stopTurn(first, agent)
    stopTurn(second, agent)
    await waitFor(
      () => first.requests.length + second.requests.length >= 1 && memoryCount(dataDir) === 2,
      'one winning extraction batch',
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(memoryCount(dataDir), 2, 'the conflicting claimant writes no duplicate rows')
    const db = openDb(dataDir)
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM extracted_turns').get()?.n, 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_watermarks').get()?.n, 1)
    } finally {
      db.close()
    }
  } finally {
    await first.dispose()
    await second.dispose()
  }
})

test('an unavailable extraction model degrades without breaking the turn', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness(TWO_MEMORIES, false)
  try {
    apply(
      harness.ctx,
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 5 } }),
    )

    stopTurn(
      harness,
      fakeAgent({
        sessionId: 'session-1',
        messages: [
          message('m1', 'user', 'We use pnpm here. The repo is TypeScript.'),
          message('m2', 'assistant', 'Understood.'),
        ],
      }),
    )

    await waitFor(() => harness.warnings.length > 0, 'an extraction warning')
    assert.equal(memoryCount(dataDir), 0, 'nothing is stored when the model route is unknown')
    assert.equal(harness.requests.length, 0, 'no model call is attempted without a route')
  } finally {
    await harness.dispose()
  }
})
