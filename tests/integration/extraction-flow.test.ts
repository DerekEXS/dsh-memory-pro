import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Config } from '../../src/config.ts'
import { apply } from '../../src/index.ts'
import { openDb } from '../../src/store/db.ts'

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
  dispose(): void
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
function makeHarness(response: string, sessionSelection = true): Harness {
  const listeners = new Map<string, unknown[]>()
  const requests: RecordedRequest[] = []
  const warnings: unknown[] = []
  const disposers: Array<() => void> = []

  const llm = {
    async *stream(options: RecordedRequest) {
      requests.push(options)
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
    dispose() {
      while (disposers.length > 0) disposers.pop()!()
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
      Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false }, extraction: { debounceMs: 5 } }),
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
        .prepare('SELECT scope, kind, l0, l1, tags, importance, confidence, provenance FROM memories ORDER BY l0')
        .all()
      assert.equal(rows.length, 2)

      const preference = rows[0]
      assert.equal(preference.scope, 'user')
      assert.equal(preference.kind, 'preference')
      assert.equal(preference.l0, 'Prefers pnpm')
      assert.equal(preference.l1, 'The user always uses pnpm for package management.')
      assert.deepEqual(JSON.parse(String(preference.tags)), ['pnpm', 'tooling'])
      assert.equal(preference.importance, 0.9)
      assert.equal(preference.confidence, 0.8)
      assert.deepEqual(JSON.parse(String(preference.provenance)), {
        sessionId: 'session-1',
        messageIds: ['m1', 'm2'],
        grounding: 'we use pnpm here',
        speaker: 'user',
      })
      // v0.5.1: a candidate without grounding is not stored at all, so every stored row
      // carries one. Provenance keeps the quote so a later reader can check it.
      assert.deepEqual(JSON.parse(String(rows[1].provenance)), {
        sessionId: 'session-1',
        messageIds: ['m1', 'm2'],
        grounding: 'the repo is typescript',
        speaker: 'user',
      })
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
    harness.dispose()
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
      assert.deepEqual(JSON.parse(String(row?.provenance)).messageIds, ['m1', 'm2'])
    } finally {
      db.close()
    }
  } finally {
    harness.dispose()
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
    harness.dispose()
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
    harness.dispose()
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
    harness.dispose()
  }
})
