/**
 * Dream semantic phase (T12) and its runner composition.
 *
 * Every test runs against a real SQLite database and fake model/embedding
 * clients, so the suite never opens a socket. The fake generator records each
 * request, which lets the budget, abort and idempotency tests assert how many
 * model calls really happened.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  runSemantic,
  type SemanticConfig,
  type SemanticDeps,
  type SemanticStats,
} from '../../src/dream/semantic.ts'
import { type DreamMechConfig, type DreamStats } from '../../src/dream/mechanical.ts'
import { createDreamRunner, type DreamTimer } from '../../src/dream/scheduler.ts'
import type { LlmJsonGenerator } from '../../src/model/extractor.ts'
import { createBruteForceIndex } from '../../src/retrieval/vectors.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory, type SaveMemoryInput } from '../../src/store/memories.ts'
import type { TierConfig } from '../../src/tiers.ts'
import { acquireFileLock, LockBusyError } from '../../src/util/lock.ts'
import type { FakeGenerateRequest } from '../fixtures/fake-llm.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-semantic-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

const TIERS: TierConfig = {
  l1IdleDays: 7,
  l2IdleDays: 30,
  promoteHits: 3,
  promoteWindowDays: 30,
  l3ReviveWindowDays: 30,
  forgetAfterDays: 90,
}

const DREAM: DreamMechConfig = { hitRetentionDays: 180, vacuumEveryDays: 7 }

const SEMANTIC: SemanticConfig = {
  enabled: true,
  batchSize: 10,
  maxMerges: 10,
  mergeThreshold: 0.9,
  maxLlmCalls: 20,
  maxTokens: 60000,
  summaryMaxChars: 2000,
}

/** Run one test body against a fresh database. */
async function withDb(run: (db: DatabaseSync) => Promise<void>): Promise<void> {
  const db = openDb(makeTempDir())
  try {
    await run(db)
  } finally {
    db.close()
  }
}

/** Seed one memory and pin its timestamps so pair order is deterministic. */
function seed(
  db: DatabaseSync,
  fields: {
    l0: string
    l1: string
    tags?: string[]
    importance?: number
    provenance?: unknown
    scope?: SaveMemoryInput['scope']
    projectKey?: string
  },
  updatedAt: number,
): string {
  const id = saveMemory(db, {
    scope: fields.scope ?? 'global',
    kind: 'fact',
    l0: fields.l0,
    l1: fields.l1,
    ...(fields.tags === undefined ? {} : { tags: fields.tags }),
    ...(fields.importance === undefined ? {} : { importance: fields.importance }),
    ...(fields.provenance === undefined ? {} : { provenance: fields.provenance }),
    ...(fields.scope === 'project' ? { projectKey: fields.projectKey ?? 'repo' } : {}),
  })
  db.prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?').run(
    updatedAt,
    updatedAt,
    id,
  )
  return id
}

/** Read the fields the semantic phase is allowed to touch. */
function memoryOf(db: DatabaseSync, id: string): Record<string, unknown> | undefined {
  return db
    .prepare(
      'SELECT id, status, tier, l0, l1, importance, tags, provenance FROM memories WHERE id = ?',
    )
    .get(id) as Record<string, unknown> | undefined
}

/** Sorted string list of a JSON array column, for order-insensitive assertions. */
function sortedJsonList(value: unknown): string[] {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
  return Array.isArray(parsed) ? parsed.map(String).sort() : []
}

/** One recording fake generator; no network, no keys. */
interface RecordingGenerator extends LlmJsonGenerator {
  readonly requests: FakeGenerateRequest[]
}

function createGenerator(
  respond: (request: FakeGenerateRequest) => string | Promise<string>,
): RecordingGenerator {
  const requests: FakeGenerateRequest[] = []
  return {
    requests,
    async generate(request: FakeGenerateRequest): Promise<string> {
      requests.push(request)
      return await respond(request)
    },
  }
}

/** Deterministic fake embedder: every text maps through `vectorOf`. */
function createEmbedder(
  vectorOf: (text: string) => number[],
): NonNullable<SemanticDeps['embedder']> {
  return {
    async embed(texts: string[]): Promise<{ vectors: number[][]; model: string; dim: number }> {
      return { vectors: texts.map((text) => vectorOf(text)), model: 'fake-embed', dim: 2 }
    },
  }
}

/** Dependencies with an overridable generator that fails when it must not run. */
function makeDeps(db: DatabaseSync, overrides: Partial<SemanticDeps> = {}): SemanticDeps {
  return {
    db,
    generate: createGenerator(() => {
      throw new Error('the model must not be called here')
    }),
    now: () => NOW,
    ...overrides,
  }
}

/** Merge decision naming the only similar memory the phase offered. */
function mergeReply(request: FakeGenerateRequest): string {
  const payload = JSON.parse(request.user) as { similar: Array<{ id: string }> }
  return JSON.stringify({
    action: 'MERGE',
    targetId: payload.similar[0].id,
    mergedL0: 'Merged install command',
    mergedL1: 'The project installs dependencies with pnpm.',
    tags: ['merged'],
  })
}

/** Supersede decision naming the only similar memory the phase offered. */
function supersedeReply(request: FakeGenerateRequest): string {
  const payload = JSON.parse(request.user) as { similar: Array<{ id: string }> }
  return JSON.stringify({ action: 'SUPERSEDE', targetId: payload.similar[0].id })
}

/** Semantic report for runner assertions. */
function makeSemanticStats(overrides: Partial<SemanticStats> = {}): SemanticStats {
  return {
    merges: 0,
    superseded: 0,
    summarized: 0,
    llmCalls: 0,
    errors: [],
    warnings: [],
    projectIndexed: 0,
    aborted: false,
    ...overrides,
  }
}

/** Mechanical report for runner assertions. */
function makeMechStats(overrides: Partial<DreamStats> = {}): DreamStats {
  return {
    ranAt: NOW,
    tierChanges: 0,
    forgotten: 0,
    hitsPruned: 0,
    vacuumed: false,
    warnings: [],
    ...overrides,
  }
}

/** Settle the microtask queue so async timer callbacks finish before assertions. */
async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

/** Deterministic clock plus timer queue, copied from the dream scheduler tests. */
class FakeClock {
  now: number
  private nextId = 1
  private readonly timers = new Map<number, { at: number; callback: () => void }>()

  constructor(now: number) {
    this.now = now
  }

  readonly timer: DreamTimer = {
    setTimeout: ((callback: () => void, delay: number): unknown => {
      const id = this.nextId
      this.nextId += 1
      this.timers.set(id, { at: this.now + Math.max(0, delay), callback })
      return id
    }) as unknown as typeof setTimeout,
    clearTimeout: ((handle: unknown): void => {
      this.timers.delete(Number(handle))
    }) as unknown as typeof clearTimeout,
  }

  get pending(): number {
    return this.timers.size
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + ms
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)
      if (due.length === 0) break
      const [id, timer] = due[0]
      this.timers.delete(id)
      this.now = timer.at
      timer.callback()
      await settle()
    }
    this.now = target
    await settle()
  }
}

/** Read and parse a lock file written by `acquireFileLock`. */
function readLockFile(lockPath: string): { pid: number; at: number; token?: string } {
  return JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; at: number; token?: string }
}

/** Age a lock file's mtime by `seconds` relative to the real clock. */
function ageLock(lockPath: string, seconds: number): void {
  const mtime = statSync(lockPath).mtimeMs / 1000 - seconds
  utimesSync(lockPath, mtime, mtime)
}

/** Wait for real time to pass, used to let filesystem I/O finish. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('runSemantic merges a high-similarity pair into the older memory and links it', async () => {
  await withDb(async (db) => {
    const older = seed(
      db,
      {
        l0: 'Installs use pnpm',
        l1: 'Dependencies are installed with pnpm.',
        tags: ['pnpm'],
        importance: 0.4,
        provenance: { sessionId: 's-old', messageIds: ['old-1'] },
      },
      NOW - HOUR,
    )
    const newer = seed(
      db,
      {
        l0: 'Installs use pnpm (restated)',
        l1: 'The project installs dependencies with pnpm.',
        tags: ['tooling'],
        importance: 0.8,
        provenance: { sessionId: 's-new', messageIds: ['new-1', 'new-2'] },
      },
      NOW,
    )
    const generate = createGenerator(mergeReply)

    const stats = await runSemantic(
      makeDeps(db, {
        generate,
        embedder: createEmbedder(() => [1, 0]),
        vectorIndex: createBruteForceIndex(),
      }),
      SEMANTIC,
    )

    assert.equal(stats.merges, 1)
    assert.equal(stats.superseded, 0)
    assert.equal(stats.llmCalls, 1)
    assert.deepEqual(stats.errors, [])

    const merged = memoryOf(db, older)
    assert.equal(merged?.status, 'active')
    assert.equal(merged?.l0, 'Merged install command')
    assert.equal(merged?.l1, 'The project installs dependencies with pnpm.')
    assert.equal(merged?.importance, 0.8, 'the higher importance wins')
    assert.equal(merged?.tier, 2, 'the semantic phase never changes a tier (R12/R13)')
    assert.deepEqual(sortedJsonList(merged?.tags), ['merged', 'pnpm', 'tooling'])
    assert.deepEqual(JSON.parse(String(merged?.provenance)).messageIds, [
      'old-1',
      'new-1',
      'new-2',
    ])

    assert.equal(memoryOf(db, newer)?.status, 'archived')
    const links = db.prepare('SELECT from_id, to_id, rel FROM memory_links').all()
    assert.deepEqual(
      links.map((row) => ({ from: row.from_id, to: row.to_id, rel: row.rel })),
      [{ from: newer, to: older, rel: 'merged_into' }],
    )
  })
})

test('runSemantic archives the old memory and links the replacement on SUPERSEDE', async () => {
  await withDb(async (db) => {
    const older = seed(
      db,
      { l0: 'Uses npm for package management', l1: 'The project uses npm.' },
      NOW - HOUR,
    )
    const newer = seed(
      db,
      { l0: 'Uses pnpm for package management', l1: 'The project now uses pnpm.' },
      NOW,
    )
    const generate = createGenerator(supersedeReply)

    const stats = await runSemantic(
      makeDeps(db, { generate, embedder: createEmbedder(() => [1, 0]) }),
      SEMANTIC,
    )

    assert.equal(stats.superseded, 1)
    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 1)
    assert.equal(memoryOf(db, older)?.status, 'archived')
    assert.equal(memoryOf(db, newer)?.status, 'active')
    assert.equal(memoryOf(db, newer)?.l0, 'Uses pnpm for package management')
    const links = db.prepare('SELECT from_id, to_id, rel FROM memory_links').all()
    assert.deepEqual(
      links.map((row) => ({ from: row.from_id, to: row.to_id, rel: row.rel })),
      [{ from: newer, to: older, rel: 'supersede' }],
    )
  })
})

test('runSemantic rewrites an over-long overview from the model summary', async () => {
  await withDb(async (db) => {
    const long = seed(db, { l0: 'Long preference', l1: 'A'.repeat(300) }, NOW)
    const generate = createGenerator(() =>
      JSON.stringify({
        l0: 'Short preference',
        l1: 'Compressed overview',
        importance: 0.9,
      }),
    )

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(stats.summarized, 1)
    assert.equal(stats.llmCalls, 1)
    const rewritten = memoryOf(db, long)
    assert.equal(rewritten?.l0, 'Short preference')
    assert.equal(rewritten?.l1, 'Compressed overview')
    assert.equal(rewritten?.importance, 0.9)
  })
})

test('runSemantic warns and writes nothing when the summary response is invalid', async () => {
  await withDb(async (db) => {
    const long = seed(db, { l0: 'Unchanged summary', l1: 'B'.repeat(300) }, NOW)
    const generate = createGenerator(() => 'this is not JSON at all')

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(stats.summarized, 0)
    assert.equal(stats.llmCalls, 1)
    assert.ok(
      stats.warnings.some((warning) => /summary|invalid/i.test(warning)),
      `expected a summary warning, got ${JSON.stringify(stats.warnings)}`,
    )
    const unchanged = memoryOf(db, long)
    assert.equal(unchanged?.l0, 'Unchanged summary')
    assert.equal(unchanged?.l1, 'B'.repeat(300))
  })
})

test('runSemantic stops after one LLM call when maxLlmCalls is one', async () => {
  await withDb(async (db) => {
    const first = seed(db, { l0: 'First pnpm install', l1: 'First install note.' }, NOW)
    const second = seed(db, { l0: 'Second pnpm install', l1: 'Second install note.' }, NOW - HOUR)
    const third = seed(db, { l0: 'Third pnpm install', l1: 'Third install note.' }, NOW - 2 * HOUR)
    const fourth = seed(db, { l0: 'Fourth pnpm install', l1: 'Fourth install note.' }, NOW - 3 * HOUR)
    const generate = createGenerator(mergeReply)

    const stats = await runSemantic(
      makeDeps(db, { generate, embedder: createEmbedder(() => [1, 0]) }),
      { ...SEMANTIC, maxLlmCalls: 1 },
    )

    assert.equal(stats.llmCalls, 1, 'the budget stops the run after the first call')
    assert.equal(generate.requests.length, 1)
    assert.equal(stats.merges, 1)
    assert.equal(memoryOf(db, first)?.status, 'archived')
    assert.equal(memoryOf(db, second)?.l0, 'Merged install command')
    assert.equal(memoryOf(db, third)?.status, 'active', 'the second pair is left alone')
    assert.equal(memoryOf(db, fourth)?.status, 'active')
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) AS total FROM memory_links').get()?.total ?? 0),
      1,
    )
  })
})

test('runSemantic returns partial stats and writes nothing when the signal aborts mid-run', async () => {
  await withDb(async (db) => {
    const older = seed(db, { l0: 'Installs use pnpm', l1: 'Dependencies use pnpm.' }, NOW - HOUR)
    const newer = seed(db, { l0: 'Installs use pnpm again', l1: 'Again: pnpm.' }, NOW)
    const controller = new AbortController()
    const abortingEmbedder: NonNullable<SemanticDeps['embedder']> = {
      async embed(texts: string[]): Promise<{ vectors: number[][]; model: string; dim: number }> {
        controller.abort()
        return { vectors: texts.map(() => [1, 0]), model: 'fake-embed', dim: 2 }
      },
    }
    const generate = createGenerator(() => {
      throw new Error('the model must not be reached after the abort')
    })
    let refreshes = 0

    const stats = await runSemantic(
      makeDeps(db, {
        generate,
        embedder: abortingEmbedder,
        projectRefresher: async () => {
          refreshes += 1
          return { indexed: 0, errors: [] }
        },
      }),
      SEMANTIC,
      controller.signal,
    )

    assert.equal(stats.aborted, true)
    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 0)
    assert.equal(generate.requests.length, 0)
    assert.equal(refreshes, 0, 'an aborted run performs no project refresh')
    assert.equal(memoryOf(db, older)?.status, 'active')
    assert.equal(memoryOf(db, newer)?.status, 'active')
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) AS total FROM memory_links').get()?.total ?? 0),
      0,
    )
  })
})

test('an abort between batches keeps the committed batch and stops the rest', async () => {
  await withDb(async (db) => {
    const first = seed(db, { l0: 'First pnpm install', l1: 'First install note.' }, NOW)
    const second = seed(db, { l0: 'Second pnpm install', l1: 'Second install note.' }, NOW - HOUR)
    const third = seed(db, { l0: 'Third pnpm install', l1: 'Third install note.' }, NOW - 2 * HOUR)
    const fourth = seed(db, { l0: 'Fourth pnpm install', l1: 'Fourth install note.' }, NOW - 3 * HOUR)
    const controller = new AbortController()
    let embeds = 0
    const abortingEmbedder: NonNullable<SemanticDeps['embedder']> = {
      async embed(texts: string[]): Promise<{ vectors: number[][]; model: string; dim: number }> {
        embeds += 1
        if (embeds === 2) controller.abort()
        return { vectors: texts.map(() => [1, 0]), model: 'fake-embed', dim: 2 }
      },
    }
    const generate = createGenerator(mergeReply)

    const stats = await runSemantic(
      makeDeps(db, { generate, embedder: abortingEmbedder }),
      { ...SEMANTIC, batchSize: 2 },
      controller.signal,
    )

    assert.equal(stats.aborted, true)
    assert.equal(stats.merges, 1, 'the first batch committed before the abort')
    assert.equal(stats.llmCalls, 1)
    assert.equal(memoryOf(db, first)?.status, 'archived')
    assert.equal(memoryOf(db, second)?.l0, 'Merged install command')
    assert.equal(memoryOf(db, third)?.status, 'active')
    assert.equal(memoryOf(db, fourth)?.status, 'active')
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) AS total FROM memory_links').get()?.total ?? 0),
      1,
    )
  })
})

test('a second semantic run neither merges nor rewrites again', async () => {
  await withDb(async (db) => {
    seed(
      db,
      {
        l0: 'Installs use pnpm',
        l1: 'Dependencies are installed with pnpm.',
        tags: ['pnpm'],
        provenance: { messageIds: ['old-1'] },
      },
      NOW - HOUR,
    )
    seed(db, { l0: 'Installs use pnpm v2', l1: 'The project installs with pnpm.' }, NOW)
    const generate = createGenerator(mergeReply)
    const deps = makeDeps(db, { generate, embedder: createEmbedder(() => [1, 0]) })

    const first = await runSemantic(deps, SEMANTIC)
    assert.equal(first.merges, 1)
    assert.equal(generate.requests.length, 1)

    const second = await runSemantic(deps, SEMANTIC)
    assert.equal(second.merges, 0, 'the merged pair no longer participates')
    assert.equal(second.superseded, 0)
    assert.equal(second.summarized, 0)
    assert.equal(second.llmCalls, 0, 'no LLM call is spent on an idempotent run')
    assert.equal(generate.requests.length, 1)
    assert.equal(
      Number(
        db
          .prepare("SELECT COUNT(*) AS total FROM memories WHERE status = 'active'")
          .get()?.total ?? 0,
      ),
      1,
    )
  })
})

test('runSemantic skips merging with a warning when no embedder is configured', async () => {
  await withDb(async (db) => {
    const older = seed(db, { l0: 'Installs use pnpm', l1: 'Dependencies use pnpm.' }, NOW - HOUR)
    const newer = seed(db, { l0: 'Installs use pnpm v2', l1: 'The project uses pnpm.' }, NOW)
    const generate = createGenerator(() => {
      throw new Error('the model must not be called without an embedder')
    })

    const stats = await runSemantic(makeDeps(db, { generate }), SEMANTIC)

    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 0)
    assert.equal(generate.requests.length, 0)
    assert.ok(
      stats.warnings.some((warning) => /embedder|merge/i.test(warning)),
      `expected a merge-skip warning, got ${JSON.stringify(stats.warnings)}`,
    )
    assert.equal(memoryOf(db, older)?.status, 'active')
    assert.equal(memoryOf(db, newer)?.status, 'active')
  })
})

test('runSemantic calls the project refresher once and records its result', async () => {
  await withDb(async (db) => {
    let calls = 0
    const stats = await runSemantic(
      makeDeps(db, {
        projectRefresher: async () => {
          calls += 1
          return { indexed: 3, errors: ['project index walk failed'] }
        },
      }),
      SEMANTIC,
    )

    assert.equal(calls, 1)
    assert.equal(stats.projectIndexed, 3)
    assert.ok(stats.errors.some((error) => error.includes('project index walk failed')))
  })
})

test('runSemantic warns when no project refresher is configured yet', async () => {
  await withDb(async (db) => {
    const stats = await runSemantic(makeDeps(db), SEMANTIC)

    assert.ok(
      stats.warnings.some((warning) => /project|refresher/i.test(warning)),
      `expected a project-refresh warning, got ${JSON.stringify(stats.warnings)}`,
    )
  })
})

test('the dream runner runs the semantic phase after the mechanical phase in one run row', async () => {
  await withDb(async (db) => {
    const lockPath = join(makeTempDir(), 'memory.lock')
    const order: string[] = []
    const semantic = makeSemanticStats({ merges: 1, llmCalls: 2 })
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => NOW,
      mechanical: async () => {
        order.push('mechanical')
        return makeMechStats({ tierChanges: 2 })
      },
      semantic: async () => {
        order.push('semantic')
        return semantic
      },
    })

    const stats = await runner('manual')

    assert.deepEqual(order, ['mechanical', 'semantic'])
    assert.equal(stats.tierChanges, 2)
    assert.deepEqual(stats.semantic, semantic)
    const rows = db.prepare('SELECT finished_at, stats FROM dream_runs ORDER BY id').all()
    assert.equal(rows.length, 1, 'both phases share one dream_runs row')
    assert.equal(Number(rows[0].finished_at), NOW)
    assert.deepEqual(JSON.parse(String(rows[0].stats)).semantic, semantic)
    assert.equal(existsSync(lockPath), false)
  })
})

test('a failing semantic phase is reported but the dream run still finishes', async () => {
  await withDb(async (db) => {
    const lockPath = join(makeTempDir(), 'memory.lock')
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => NOW,
      mechanical: async () => makeMechStats(),
      semantic: async () => {
        throw new Error('semantic boom')
      },
    })

    const stats = await runner('manual')

    assert.equal(stats.semantic, undefined)
    assert.ok(
      stats.warnings.some((warning) => /semantic boom/.test(warning)),
      `expected the semantic failure in warnings, got ${JSON.stringify(stats.warnings)}`,
    )
    const run = db.prepare('SELECT finished_at, stats, errors FROM dream_runs').get()
    assert.equal(Number(run?.finished_at), NOW, 'the run still records its finish time')
    assert.equal(run?.errors, null)
    assert.equal(JSON.parse(String(run?.stats)).semantic, undefined)
    assert.equal(existsSync(lockPath), false)
  })
})

test('a reclaimed lock aborts the semantic phase through its signal', async () => {
  await withDb(async (db) => {
    const lockPath = join(makeTempDir(), 'memory.lock')
    const clock = new FakeClock(NOW)
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let observedAborted = false
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => clock.now,
      timer: clock.timer,
      heartbeatMs: 200,
      lock: { staleMs: 600 },
      mechanical: async () => makeMechStats(),
      semantic: async (signal) => {
        entered()
        const deadline = Date.now() + 2_000
        while (!signal.aborted && Date.now() < deadline) await delay(5)
        observedAborted = signal.aborted
        return makeSemanticStats({ aborted: signal.aborted })
      },
    })

    const run = runner('manual')
    await started

    // Another process reclaimed the lock: the record now carries a foreign token.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, at: clock.now, token: 'another-owner' }))
    await clock.advance(200)
    const stats = await run

    assert.equal(observedAborted, true, 'the heartbeat aborted the semantic signal')
    assert.equal(stats.semantic?.aborted, true)
    assert.equal(
      JSON.parse(readFileSync(lockPath, 'utf8')).token,
      'another-owner',
      'the run never deletes another owner lock',
    )
  })
})

test('the semantic phase keeps the dream lock heartbeat alive', async () => {
  await withDb(async (db) => {
    const lockPath = join(makeTempDir(), 'memory.lock')
    const clock = new FakeClock(NOW)
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => clock.now,
      timer: clock.timer,
      heartbeatMs: 200,
      lock: { staleMs: 600 },
      mechanical: async () => makeMechStats(),
      semantic: async () => {
        entered()
        await gate
        return makeSemanticStats()
      },
    })

    const run = runner('manual')
    await started

    ageLock(lockPath, 5)
    await clock.advance(200)
    await delay(50)

    assert.equal(readLockFile(lockPath).at, clock.now, 'the heartbeat refreshed during semantic')
    await assert.rejects(acquireFileLock(lockPath, { staleMs: 600 }), LockBusyError)

    finish()
    await run
    assert.equal(existsSync(lockPath), false)
    assert.equal(clock.pending, 0, 'the heartbeat timer is stopped when the run ends')
  })
})
