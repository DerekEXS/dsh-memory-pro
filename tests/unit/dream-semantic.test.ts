/**
 * Dream semantic (T12, fix round 1) and its runner composition.
 *
 * Every test runs against a real SQLite database and fake model/embedding
 * clients, so the suite never opens a socket. The fake generator records each
 * request, which lets the budget, abort and idempotency tests assert how many
 * model calls really happened; the fake embedder does the same so a test can
 * prove the merge scan never re-embeds stored rows.
 *
 * Pairing now reads the vectors already stored on each memory (one query, then
 * cosine similarity in memory), so the merge tests seed vectors instead of
 * relying on an embedder call. Only a rewrite (merge/summary) embeds again, and
 * the tests assert that too.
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
import { decodeVector, encodeVector } from '../../src/retrieval/vectors.ts'
import { openDb } from '../../src/store/db.ts'
import {
  saveMemory,
  setMemoryVector,
  type SaveMemoryInput,
} from '../../src/store/memories.ts'
import type { TierConfig } from '../../src/tiers.ts'
import { estimateTokens } from '../../src/util/token.ts'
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

/** Signature of the fake embedder, used for every seeded vector by default. */
const SIGNATURE = 'fake|embed|2'

/** A different model's signature: its vectors must not be paired. */
const FOREIGN_SIGNATURE = 'other|model|2'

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
  maxRows: 500,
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
    l2?: string
    tags?: string[]
    importance?: number
    provenance?: unknown
    scope?: SaveMemoryInput['scope']
    projectKey?: string
    kind?: SaveMemoryInput['kind']
    /** Stored vector; absence means the row has no embedding. */
    vector?: number[]
    /** Signature stored with {@link fields.vector}; defaults to {@link SIGNATURE}. */
    signature?: string
    pinned?: boolean
    tier?: number
  },
  updatedAt: number,
): string {
  const id = saveMemory(db, {
    scope: fields.scope ?? 'global',
    kind: fields.kind ?? 'fact',
    l0: fields.l0,
    l1: fields.l1,
    ...(fields.l2 === undefined ? {} : { l2: fields.l2 }),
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
  if (fields.tier !== undefined) {
    db.prepare(
      `UPDATE memories
          SET tier = ?,
              pool = CASE WHEN ? = 3 THEN 'cold' ELSE 'active' END,
              cold_since = CASE WHEN ? = 3 THEN COALESCE(cold_since, 0) ELSE NULL END
        WHERE id = ?`,
    ).run(fields.tier, fields.tier, fields.tier, id)
  }
  if (fields.pinned === true) {
    db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(id)
  }
  if (fields.vector !== undefined) {
    setMemoryVector(db, id, encodeVector(fields.vector), fields.signature ?? SIGNATURE)
  }
  return id
}

/** Read the fields the semantic phase is allowed to touch. */
function memoryOf(db: DatabaseSync, id: string): Record<string, unknown> | undefined {
  return db
    .prepare(
      `SELECT id, status, tier, pinned, l0, l1, l2, importance, tags, provenance,
              updated_at, summarized_at
         FROM memories WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined
}

/** Decode the stored vector and signature of one memory. */
function storedVectorOf(
  db: DatabaseSync,
  id: string,
): { values: number[]; signature: string | null } | null {
  const row = db.prepare('SELECT vector, embedding_signature FROM memories WHERE id = ?').get(id)
  if (row === undefined || !(row.vector instanceof Uint8Array)) return null
  return {
    values: [...decodeVector(Buffer.from(row.vector))],
    signature: typeof row.embedding_signature === 'string' ? row.embedding_signature : null,
  }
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

/** One recording fake embedder; its `calls` are the texts of every batch. */
interface CountingEmbedder extends NonNullable<SemanticDeps['embedder']> {
  readonly calls: string[][]
}

/** Deterministic fake embedder: every text maps through `vectorOf`. */
function createEmbedder(
  vectorOf: (text: string) => number[],
  signature: string = SIGNATURE,
): CountingEmbedder {
  const calls: string[][] = []
  return {
    calls,
    signature,
    async embed(texts: string[]): Promise<{ vectors: number[][]; model: string; dim: number }> {
      calls.push([...texts])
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

/** Skip decision naming the only similar memory the phase offered. */
function skipReply(request: FakeGenerateRequest): string {
  const payload = JSON.parse(request.user) as { similar: Array<{ id: string }> }
  return JSON.stringify({ action: 'SKIP', targetId: payload.similar[0].id, reason: 'already covered' })
}

/** Summary response derived from the stored memory in the prompt. */
function summarizedReply(request: FakeGenerateRequest): string {
  const payload = JSON.parse(request.user) as { l0: string }
  return JSON.stringify({
    l0: `Short: ${payload.l0}`,
    l1: 'Compressed overview',
    importance: 0.7,
  })
}

/** Semantic report for runner assertions. */
function makeSemanticStats(overrides: Partial<SemanticStats> = {}): SemanticStats {
  return {
    merges: 0,
    mergeCandidates: 0,
    superseded: 0,
    summarized: 0,
    llmCalls: 0,
    llmTokens: 0,
    embeddingCalls: 0,
    embeddingTokens: 0,
    budgetExhausted: false,
    errors: [],
    warnings: [],
    warningsTruncated: 0,
    projectIndexed: 0,
    aborted: false,
    truncated: false,
    ...overrides,
  }
}

/** Mechanical report for runner assertions. */
function makeMechStats(overrides: Partial<DreamStats> = {}): DreamStats {
  return {
    ranAt: NOW,
    tierChanges: 0,
    roleChanges: 0,
  roleChangeDetails: [],
  roleChangeDetailsTruncated: 0,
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
        vector: [1, 0],
        tier: 3,
      },
      NOW - HOUR,
    )
    const newer = seed(
      db,
      {
        l0: 'Installs use pnpm (restated)',
        l1: 'The project installs dependencies with pnpm.',
        l2: 'Full text from the newer memory.',
        tags: ['tooling'],
        importance: 0.8,
        provenance: { sessionId: 's-new', grounding: 'the newer quote', messageIds: ['new-1', 'new-2'] },
        vector: [1, 0],
      },
      NOW,
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder((text) =>
      text.includes('Merged install command') ? [0.25, 0.75] : [1, 0],
    )

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      // The merge decision is the one call this test locks; the summary job is
      // out of scope here and would otherwise pick up the carried full text.
      maxLlmCalls: 1,
    })

    assert.equal(stats.merges, 1)
    assert.equal(stats.superseded, 0)
    assert.equal(stats.llmCalls, 1)
    assert.deepEqual(stats.errors, [])
    assert.equal(stats.truncated, false)

    const merged = memoryOf(db, older)
    assert.equal(merged?.status, 'active')
    assert.equal(merged?.l0, 'Merged install command')
    assert.equal(merged?.l1, 'The project installs dependencies with pnpm.')
    assert.equal(merged?.importance, 0.8, 'the higher importance wins')
    assert.equal(merged?.l2, 'Full text from the newer memory.', 'the candidate l2 fills the gap')
    assert.equal(merged?.tier, 3, 'the semantic phase never changes a tier (R12/R13)')
    assert.equal(merged?.pinned, 0)
    assert.deepEqual(sortedJsonList(merged?.tags), ['merged', 'pnpm', 'tooling'])
    const provenance = JSON.parse(String(merged?.provenance)) as Record<string, unknown>
    assert.deepEqual(provenance.messageIds, ['old-1', 'new-1', 'new-2'])
    assert.equal(provenance.sessionId, 's-old', 'a stored session id is not replaced')
    assert.equal(provenance.grounding, 'the newer quote', 'missing grounding is filled from the candidate')

    assert.equal(memoryOf(db, newer)?.status, 'archived')
    const links = db.prepare('SELECT from_id, to_id, rel FROM memory_links').all()
    assert.deepEqual(
      links.map((row) => ({ from: row.from_id, to: row.to_id, rel: row.rel })),
      [{ from: newer, to: older, rel: 'merged_into' }],
    )

    assert.equal(embedder.calls.length, 1, 'only the rewritten memory is embedded again')
    const stored = storedVectorOf(db, older)
    assert.deepEqual(stored?.values, [0.25, 0.75], 'the surviving row carries its new vector')
    assert.equal(stored?.signature, SIGNATURE)
  })
})

test('runSemantic archives the old memory and links the replacement on SUPERSEDE', async () => {
  await withDb(async (db) => {
    const older = seed(
      db,
      { l0: 'Uses npm for package management', l1: 'The project uses npm.', vector: [1, 0] },
      NOW - HOUR,
    )
    const newer = seed(
      db,
      { l0: 'Uses pnpm for package management', l1: 'The project now uses pnpm.', vector: [1, 0] },
      NOW,
    )
    const generate = createGenerator(supersedeReply)

    const stats = await runSemantic(makeDeps(db, { generate }), SEMANTIC)

    assert.equal(stats.superseded, 1)
    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 1)
    assert.equal(memoryOf(db, older)?.status, 'archived')
    assert.equal(memoryOf(db, newer)?.status, 'active')
    assert.equal(memoryOf(db, newer)?.l0, 'Uses pnpm for package management')
    const links = db.prepare('SELECT from_id, to_id, rel FROM memory_links').all()
    assert.deepEqual(
      links.map((row) => ({ from: row.from_id, to: row.to_id, rel: row.rel })),
      [{ from: older, to: newer, rel: 'superseded_by' }],
    )
  })
})

test('a concurrent update of the merge target is never overwritten by the planned merge', async () => {
  await withDb(async (db) => {
    const older = seed(
      db,
      { l0: 'Uses npm for package management', l1: 'The project uses npm.', vector: [1, 0] },
      NOW - HOUR,
    )
    const newer = seed(
      db,
      { l0: 'Uses pnpm for package management', l1: 'The project now uses pnpm.', vector: [1, 0] },
      NOW,
    )
    const generate = createGenerator((request) => {
      // Extraction updates the target during the model window: the merge verdict
      // described text that no longer exists.
      db.prepare('UPDATE memories SET l0 = ?, l1 = ?, updated_at = ? WHERE id = ?').run(
        'Concurrent npm update',
        'Rewritten while the dream was planning.',
        NOW + 60_000,
        older,
      )
      return mergeReply(request)
    })

    const stats = await runSemantic(makeDeps(db, { generate }), SEMANTIC)
    assert.equal(stats.merges, 0)
    assert.equal(stats.superseded, 0)
    assert.ok(
      stats.warnings.some((warning) => /changed while the plan was built/.test(warning)),
      `the skip is reported: ${stats.warnings.join(' | ')}`,
    )
    assert.equal(memoryOf(db, older)?.l0, 'Concurrent npm update', 'the concurrent text survives')
    assert.equal(memoryOf(db, newer)?.status, 'active', 'the candidate is not archived')
  })
})

test('a concurrent update of the summary source is never overwritten by the planned rewrite', async () => {
  await withDb(async (db) => {
    const long = seed(
      db,
      { l0: 'Long preference', l1: 'A'.repeat(300), vector: [1, 0], tier: 3 },
      NOW - HOUR,
    )
    const generate = createGenerator(() => {
      db.prepare('UPDATE memories SET l1 = ?, updated_at = ? WHERE id = ?').run(
        'Concurrent overview',
        NOW + 60_000,
        long,
      )
      return JSON.stringify({ l0: 'Short preference', l1: 'Compressed overview', importance: 0.9 })
    })

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })
    assert.equal(stats.summarized, 0)
    assert.ok(
      stats.warnings.some((warning) => /changed while the plan was built/.test(warning)),
      `the skip is reported: ${stats.warnings.join(' | ')}`,
    )
    const row = memoryOf(db, long)
    assert.equal(row?.l1, 'Concurrent overview', 'the concurrent text survives')
    assert.equal(row?.summarized_at, null, 'the row stays eligible for the next run')
  })
})

test('runSemantic rewrites an over-long overview, re-embeds it and keeps its tier', async () => {
  await withDb(async (db) => {
    const long = seed(
      db,
      { l0: 'Long preference', l1: 'A'.repeat(300), vector: [1, 0], tier: 3 },
      NOW - HOUR,
    )
    const generate = createGenerator(() =>
      JSON.stringify({
        l0: 'Short preference',
        l1: 'Compressed overview',
        importance: 0.9,
      }),
    )
    const embedder = createEmbedder((text) =>
      text.includes('Compressed overview') ? [0.5, 0.5] : [1, 0],
    )

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(stats.summarized, 1)
    assert.equal(stats.llmCalls, 1)
    const rewritten = memoryOf(db, long)
    assert.equal(rewritten?.l0, 'Short preference')
    assert.equal(rewritten?.l1, 'Compressed overview')
    assert.equal(rewritten?.importance, 0.9)
    assert.equal(rewritten?.tier, 3, 'a summary rewrite never changes the tier')
    assert.equal(rewritten?.updated_at, NOW - HOUR, 'a summary rewrite leaves the idle clock alone')
    assert.equal(rewritten?.summarized_at, NOW, 'the rewrite is marked as summarized')
    const stored = storedVectorOf(db, long)
    assert.deepEqual(stored?.values, [0.5, 0.5], 'the vector matches the new text')
    assert.equal(stored?.signature, SIGNATURE)
  })
})

test('a summary batch skips events and decisions instead of rolling the batch back', async () => {
  await withDb(async (db) => {
    const fact = seed(db, { l0: 'Rewritable fact', l1: 'F'.repeat(300) }, NOW)
    const decision = seed(
      db,
      {
        kind: 'decision',
        l0: 'Immutable decision',
        l1: 'D'.repeat(300),
        l2: 'the owner decided this and it cannot be rewritten',
      },
      NOW,
    )
    const generate = createGenerator(() =>
      JSON.stringify({ l0: 'Rewritten fact', l1: 'Compressed overview' }),
    )

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(
      stats.warnings.some((warning) => /batch rolled back/.test(warning)),
      false,
      `an immutable row must not roll back the batch: ${JSON.stringify(stats.warnings)}`,
    )
    assert.equal(stats.summarized, 1)
    assert.equal(memoryOf(db, fact)?.l0, 'Rewritten fact')
    assert.equal(memoryOf(db, decision)?.l0, 'Immutable decision')
    assert.equal(memoryOf(db, decision)?.summarized_at, null)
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
    assert.equal(unchanged?.summarized_at, null)
  })
})

test('runSemantic stops after one LLM call when maxLlmCalls is one', async () => {
  await withDb(async (db) => {
    const first = seed(db, { l0: 'First pnpm install', l1: 'First install note.', vector: [1, 0] }, NOW)
    const second = seed(
      db,
      { l0: 'Second pnpm install', l1: 'Second install note.', vector: [1, 0] },
      NOW - HOUR,
    )
    const third = seed(
      db,
      { l0: 'Third pnpm install', l1: 'Third install note.', vector: [1, 0] },
      NOW - 2 * HOUR,
    )
    const fourth = seed(
      db,
      { l0: 'Fourth pnpm install', l1: 'Fourth install note.', vector: [1, 0] },
      NOW - 3 * HOUR,
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      maxLlmCalls: 1,
    })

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

test('runSemantic stops after one LLM call when the token budget is tiny', async () => {
  await withDb(async (db) => {
    seed(db, { l0: 'First pnpm install', l1: 'First install note.', vector: [1, 0] }, NOW)
    seed(db, { l0: 'Second pnpm install', l1: 'Second install note.', vector: [1, 0] }, NOW - HOUR)
    seed(db, { l0: 'Third pnpm install', l1: 'Third install note.', vector: [1, 0] }, NOW - 2 * HOUR)
    seed(db, { l0: 'Fourth pnpm install', l1: 'Fourth install note.', vector: [1, 0] }, NOW - 3 * HOUR)
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      maxLlmCalls: 20,
      maxTokens: 1,
    })

    assert.equal(stats.llmCalls, 1, 'the token budget stops further model calls')
    assert.equal(generate.requests.length, 1)
    assert.equal(stats.merges, 1, 'the pair already decided before the stop is still written')
    const request = generate.requests[0]
    const response = mergeReply(request)
    assert.equal(
      stats.llmTokens,
      estimateTokens(request.system) + estimateTokens(request.user) + estimateTokens(response),
      'the settled call is charged for its prompt and actual returned output',
    )
    assert.equal(stats.budgetExhausted, true)
  })
})

test('rewrite embeddings use a separate call budget and stop later embedding calls', async () => {
  await withDb(async (db) => {
    const ids = [0, 1, 2, 3].map((index) =>
      seed(
        db,
        { l0: `Install note ${index}`, l1: `Install detail ${index}.`, vector: [1, 0] },
        NOW - index * HOUR,
      ),
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [0.5, 0.5])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      batchSize: 1,
      maxLlmCalls: 2,
      maxEmbeddingCalls: 1,
    })

    assert.equal(stats.llmCalls, 2, 'embedding does not consume the LLM call budget')
    assert.equal(stats.merges, 2)
    assert.equal(embedder.calls.length, 1, 'the second rewrite is not embedded')
    assert.equal(stats.embeddingCalls, 1)
    assert.ok((stats.embeddingTokens ?? 0) > 0, 'embedding input is accounted after the call')
    assert.equal(stats.budgetExhausted, true)
    assert.deepEqual(storedVectorOf(db, ids[1])?.values, [0.5, 0.5])
    assert.equal(storedVectorOf(db, ids[3]), null, 'budget exhaustion clears the stale vector')
  })
})

/** Seed `count` memories that are long enough for the summary job to pick up. */
function seedLongOverviews(db: DatabaseSync, count: number): void {
  for (let index = 0; index < count; index += 1) {
    seed(db, { l0: `Long note ${index}`, l1: 'Z'.repeat(300) }, NOW - index * HOUR)
  }
}

test('a zero LLM budget means unlimited, not stop-immediately', async () => {
  await withDb(async (db) => {
    // One mergeable pair (short overviews) plus three memories the summary job
    // must rewrite: the zero budget has to let both jobs reach the model.
    seed(db, { l0: 'Installs use pnpm', l1: 'Dependencies use pnpm.', vector: [1, 0] }, NOW - HOUR)
    seed(db, { l0: 'Installs use pnpm v2', l1: 'The project uses pnpm.', vector: [1, 0] }, NOW)
    seedLongOverviews(db, 3)
    const generate = createGenerator((request) => {
      const payload = JSON.parse(request.user) as { similar?: unknown }
      return payload.similar === undefined ? summarizedReply(request) : mergeReply(request)
    })

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      maxLlmCalls: 0,
      maxTokens: 0,
      summaryMaxChars: 100,
    })

    assert.ok(stats.llmCalls > 0, 'zero must mean unlimited, not "one call is already too many"')
    assert.equal(stats.merges, 1, 'the merge job ran with a zero budget')
    assert.equal(stats.summarized, 3, 'the summary job ran with a zero budget')
    assert.equal(stats.llmCalls, 4, 'one merge decision plus one call per long memory')
    assert.equal(stats.aborted, false)
    assert.deepEqual(stats.errors, [])
  })
})

test('a positive LLM budget still stops the phase after that many calls', async () => {
  await withDb(async (db) => {
    seedLongOverviews(db, 3)
    const generate = createGenerator(summarizedReply)

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      maxLlmCalls: 1,
      maxTokens: 0,
      summaryMaxChars: 100,
    })

    assert.equal(stats.llmCalls, 1)
    assert.equal(generate.requests.length, 1)
    assert.equal(stats.summarized, 1, 'the rewrite decided before the stop is still written')
  })
})

test('runSemantic records the model route the caller resolved', async () => {
  await withDb(async (db) => {
    seed(db, { l0: 'Route note', l1: 'Y'.repeat(300) }, NOW)
    const generate = createGenerator(summarizedReply)
    const route = { provider: 'bailian', model: 'qwen-doc-turbo' }

    const stats = await runSemantic(makeDeps(db, { generate, route }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.deepEqual(stats.route, route)
    assert.equal(stats.llmCalls, 1)
  })
})

test('runSemantic returns partial stats and writes nothing when the signal aborts mid-run', async () => {
  await withDb(async (db) => {
    const older = seed(
      db,
      { l0: 'Installs use pnpm', l1: 'Dependencies use pnpm.', vector: [1, 0] },
      NOW - HOUR,
    )
    const newer = seed(db, { l0: 'Installs use pnpm again', l1: 'Again: pnpm.', vector: [1, 0] }, NOW)
    const controller = new AbortController()
    const generate = createGenerator((request) => {
      controller.abort()
      return mergeReply(request)
    })
    const embedder = createEmbedder(() => [1, 0])
    let refreshes = 0

    const stats = await runSemantic(
      makeDeps(db, {
        generate,
        embedder,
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
    assert.equal(stats.llmCalls, 1)
    assert.equal(embedder.calls.length, 0, 'the aborted batch is never re-embedded')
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
    const ids = [0, 1, 2, 3, 4, 5].map((index) =>
      seed(
        db,
        { l0: `Install note ${index}`, l1: `Install detail ${index}.`, vector: [1, 0] },
        NOW - index * HOUR,
      ),
    )
    const controller = new AbortController()
    let embeds = 0
    const abortingEmbedder: NonNullable<SemanticDeps['embedder']> = {
      signature: SIGNATURE,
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
    assert.equal(stats.merges, 2, 'the first batch committed before the abort')
    assert.equal(stats.llmCalls, 3)
    assert.equal(embeds, 2, 'the aborted batch is never written')
    assert.equal(memoryOf(db, ids[0])?.status, 'archived')
    assert.equal(memoryOf(db, ids[1])?.l0, 'Merged install command')
    assert.equal(memoryOf(db, ids[2])?.status, 'archived')
    assert.equal(memoryOf(db, ids[3])?.l0, 'Merged install command')
    assert.equal(memoryOf(db, ids[4])?.status, 'active', 'the aborted batch is discarded')
    assert.equal(memoryOf(db, ids[5])?.status, 'active')
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) AS total FROM memory_links').get()?.total ?? 0),
      2,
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
        vector: [1, 0],
      },
      NOW - HOUR,
    )
    seed(db, { l0: 'Installs use pnpm v2', l1: 'The project installs with pnpm.', vector: [1, 0] }, NOW)
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])
    const deps = makeDeps(db, { generate, embedder })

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

test('runSemantic pairs memories from their stored vectors without re-embedding them', async () => {
  await withDb(async (db) => {
    const ids = [0, 1, 2, 3].map((index) =>
      seed(
        db,
        {
          l0: `Stored vector note ${index}`,
          l1: `Stored detail ${index}.`,
          vector: index < 2 ? [1, 0] : [0, 1],
        },
        NOW - index * HOUR,
      ),
    )
    const generate = createGenerator(skipReply)
    const embedder = createEmbedder(() => {
      throw new Error('stored vectors must be used instead of embedding again')
    })

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), SEMANTIC)

    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 2, 'the two similar pairs reached the model')
    assert.equal(embedder.calls.length, 0, 'the scan never re-embeds a stored memory')
    assert.equal(generate.requests.length, 2)
    for (const id of ids) assert.equal(memoryOf(db, id)?.status, 'active')
  })
})

test('runSemantic skips memories whose stored vector belongs to another model', async () => {
  await withDb(async (db) => {
    const current = seed(db, { l0: 'Current vector', l1: 'A current embedding.', vector: [1, 0] }, NOW)
    const foreign = seed(
      db,
      {
        l0: 'Foreign vector',
        l1: 'An embedding from another model.',
        vector: [1, 0],
        signature: FOREIGN_SIGNATURE,
      },
      NOW - HOUR,
    )
    const older = seed(
      db,
      { l0: 'Older current vector', l1: 'Another current embedding.', vector: [1, 0] },
      NOW - 2 * HOUR,
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), SEMANTIC)

    assert.equal(stats.merges, 1, 'the foreign-signature row is not a pairing candidate')
    assert.ok(
      stats.warnings.some((warning) => /1 active memor/i.test(warning)),
      `expected a skipped-row count warning, got ${JSON.stringify(stats.warnings)}`,
    )
    assert.equal(memoryOf(db, current)?.status, 'archived')
    assert.equal(memoryOf(db, older)?.l0, 'Merged install command')
    assert.equal(memoryOf(db, foreign)?.status, 'active', 'a foreign vector is never paired')
    assert.deepEqual(storedVectorOf(db, older)?.values, [1, 0], 'the rewrite re-embeds its new text')
  })
})

test('runSemantic merges from stored vectors and clears a stale one without an embedder', async () => {
  await withDb(async (db) => {
    const current = seed(db, { l0: 'Current note', l1: 'A current note.', vector: [1, 0] }, NOW)
    const older = seed(db, { l0: 'Older note', l1: 'An older note.', vector: [1, 0] }, NOW - HOUR)
    const generate = createGenerator(mergeReply)

    const stats = await runSemantic(makeDeps(db, { generate }), SEMANTIC)

    assert.equal(stats.merges, 1)
    assert.equal(memoryOf(db, current)?.status, 'archived')
    assert.equal(memoryOf(db, older)?.l0, 'Merged install command')
    assert.equal(
      storedVectorOf(db, older),
      null,
      'without an embedder the obsolete vector is cleared instead of kept',
    )
    assert.ok(
      stats.warnings.some((warning) => /vector|embedder/i.test(warning)),
      `expected a vector warning, got ${JSON.stringify(stats.warnings)}`,
    )
  })
})

test('runSemantic bounds the merge scan with maxRows and reports truncation', async () => {
  await withDb(async (db) => {
    const newest = seed(db, { l0: 'Newest note', l1: 'Newest detail.', vector: [1, 0] }, NOW)
    const middle = seed(db, { l0: 'Middle note', l1: 'Middle detail.', vector: [0, 1] }, NOW - HOUR)
    const oldest = seed(db, { l0: 'Oldest note', l1: 'Oldest detail.', vector: [1, 0] }, NOW - 2 * HOUR)
    const generate = createGenerator(mergeReply)

    const bounded = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      maxRows: 2,
    })

    assert.equal(bounded.merges, 0, 'the similar row falls outside the cap')
    assert.equal(bounded.llmCalls, 0)
    assert.equal(bounded.truncated, true)
    assert.ok(
      bounded.warnings.some((warning) => /examined only the first 2/i.test(warning)),
      `expected a truncation warning, got ${JSON.stringify(bounded.warnings)}`,
    )

    const embedder = createEmbedder(() => [1, 0])
    const complete = await runSemantic(makeDeps(db, { generate, embedder }), SEMANTIC)

    assert.equal(complete.truncated, false)
    assert.equal(complete.merges, 1, 'the whole store is scanned once the cap allows it')
    assert.equal(memoryOf(db, newest)?.status, 'archived')
    assert.equal(memoryOf(db, oldest)?.l0, 'Merged install command')
    assert.equal(memoryOf(db, middle)?.status, 'active')
  })
})

test('runSemantic warns and skips a whole scan when no usable vector exists', async () => {
  await withDb(async (db) => {
    const older = seed(db, { l0: 'Installs use pnpm', l1: 'Dependencies use pnpm.' }, NOW - HOUR)
    const newer = seed(db, { l0: 'Installs use pnpm v2', l1: 'The project uses pnpm.' }, NOW)
    const generate = createGenerator(() => {
      throw new Error('the model must not be called without vectors')
    })

    const stats = await runSemantic(makeDeps(db, { generate }), SEMANTIC)

    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 0)
    assert.equal(generate.requests.length, 0)
    assert.ok(
      stats.warnings.some((warning) => /embedding|merge/i.test(warning)),
      `expected a merge-skip warning, got ${JSON.stringify(stats.warnings)}`,
    )
    assert.equal(memoryOf(db, older)?.status, 'active')
    assert.equal(memoryOf(db, newer)?.status, 'active')
  })
})

test('runSemantic clears a rewritten memory vector when no embedder is available', async () => {
  await withDb(async (db) => {
    const long = seed(db, { l0: 'Long note', l1: 'C'.repeat(300), vector: [1, 0] }, NOW - HOUR)
    const generate = createGenerator(() =>
      JSON.stringify({ l0: 'Short note', l1: 'Compressed overview', importance: 0.6 }),
    )

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(stats.summarized, 1)
    assert.equal(storedVectorOf(db, long), null, 'obsolete text must not keep a vector')
    assert.ok(
      stats.warnings.some((warning) => /vector|embedder/i.test(warning)),
      `expected a vector warning, got ${JSON.stringify(stats.warnings)}`,
    )
  })
})

test('a mismatched embedding response is charged once and clears the stale vector', async () => {
  await withDb(async (db) => {
    seed(db, { l0: 'Current note', l1: 'A current note.', vector: [1, 0] }, NOW)
    const older = seed(db, { l0: 'Older note', l1: 'An older note.', vector: [1, 0] }, NOW - HOUR)
    const generate = createGenerator(mergeReply)
    const embedder: NonNullable<SemanticDeps['embedder']> = {
      signature: SIGNATURE,
      async embed() {
        return { vectors: [], model: 'fake-embed', dim: 2 }
      },
    }

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), SEMANTIC)

    assert.equal(stats.merges, 1)
    assert.equal(stats.embeddingCalls, 1, 'validation failure does not double-charge the call')
    assert.ok((stats.embeddingTokens ?? 0) > 0)
    assert.ok(stats.warnings.some((warning) => /mismatched vector list/.test(warning)))
    assert.equal(storedVectorOf(db, older), null)
  })
})

test('runSemantic ignores the merge threshold when vectors are not similar enough', async () => {
  await withDb(async (db) => {
    seed(db, { l0: 'First install note', l1: 'First detail.', vector: [1, 0] }, NOW)
    seed(db, { l0: 'Second install note', l1: 'Second detail.', vector: [0, 1] }, NOW - HOUR)
    seed(db, { l0: 'Third install note', l1: 'Third detail.', vector: [-1, 0] }, NOW - 2 * HOUR)
    const generate = createGenerator(() => {
      throw new Error('no pair clears the threshold, so the model must not be called')
    })
    const embedder = createEmbedder(() => {
      throw new Error('the scan must not embed')
    })

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), SEMANTIC)

    assert.equal(stats.llmCalls, 0)
    assert.equal(stats.merges, 0)
    assert.equal(embedder.calls.length, 0)
    assert.equal(
      Number(
        db
          .prepare("SELECT COUNT(*) AS total FROM memories WHERE status = 'active'")
          .get()?.total ?? 0,
      ),
      3,
    )
  })
})

test('runSemantic caps consolidations at maxMerges', async () => {
  await withDb(async (db) => {
    for (let index = 0; index < 6; index += 1) {
      seed(
        db,
        { l0: `Install note ${index}`, l1: `Install detail ${index}.`, vector: [1, 0] },
        NOW - index * HOUR,
      )
    }
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      maxMerges: 2,
    })

    assert.equal(stats.merges, 2)
    assert.equal(stats.llmCalls, 2)
    assert.equal(
      Number(
        db
          .prepare("SELECT COUNT(*) AS total FROM memories WHERE status = 'active'")
          .get()?.total ?? 0,
      ),
      4,
    )
  })
})

test('runSemantic rolls back one failing batch and keeps the next one', async () => {
  await withDb(async (db) => {
    const ids = [0, 1, 2, 3, 4, 5].map((index) =>
      seed(
        db,
        { l0: `Install note ${index}`, l1: `Install detail ${index}.`, vector: [1, 0] },
        NOW - index * HOUR,
      ),
    )
    // The first batch's link insert fails, which must roll the whole batch back.
    db.exec(
      `CREATE TRIGGER fail_link BEFORE INSERT ON memory_links
       WHEN NEW.from_id = '${ids[0]}' BEGIN SELECT RAISE(ABORT, 'link boom'); END`,
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      batchSize: 2,
    })

    assert.equal(stats.merges, 1, 'only the second batch committed')
    assert.equal(stats.errors.length, 1)
    assert.match(stats.errors[0], /rolled back/)
    assert.equal(memoryOf(db, ids[0])?.status, 'active', 'the failed batch wrote nothing')
    assert.equal(memoryOf(db, ids[1])?.l0, 'Install note 1')
    assert.equal(memoryOf(db, ids[2])?.status, 'active')
    assert.equal(memoryOf(db, ids[3])?.l0, 'Install note 3')
    assert.equal(memoryOf(db, ids[4])?.status, 'archived')
    assert.equal(memoryOf(db, ids[5])?.l0, 'Merged install command')
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) AS total FROM memory_links').get()?.total ?? 0),
      1,
    )
  })
})

test('runSemantic detects a pair whose rows would land in different transaction batches', async () => {
  await withDb(async (db) => {
    const newest = seed(db, { l0: 'Backup note', l1: 'Backup detail.', vector: [1, 0] }, NOW)
    const middle = seed(
      db,
      { l0: 'Restored note', l1: 'Restore detail.', vector: [0, 1] },
      NOW - HOUR,
    )
    const oldest = seed(
      db,
      { l0: 'Restored note again', l1: 'Restore detail again.', vector: [0, 1] },
      NOW - 2 * HOUR,
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [0, 1])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      batchSize: 2,
    })

    assert.equal(stats.merges, 1, 'the pair is found across the batch boundary')
    assert.equal(memoryOf(db, newest)?.status, 'active', 'the orthogonal row is left alone')
    assert.equal(memoryOf(db, middle)?.status, 'archived')
    assert.equal(memoryOf(db, oldest)?.l0, 'Merged install command')
  })
})

test('runSemantic never merges or summarizes a pinned memory', async () => {
  await withDb(async (db) => {
    const newest = seed(
      db,
      { l0: 'Pinned context restated', l1: 'Fresh restatement.', vector: [1, 0] },
      NOW,
    )
    const pinned = seed(
      db,
      {
        l0: 'Pinned install rule',
        l1: 'D'.repeat(300),
        vector: [1, 0],
        pinned: true,
        tier: 1,
      },
      NOW - HOUR,
    )
    const oldest = seed(
      db,
      { l0: 'Pinned install rule older copy', l1: 'Old copy.', vector: [1, 0] },
      NOW - 2 * HOUR,
    )
    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(stats.merges, 1, 'the unpinned pair still consolidates')
    assert.equal(memoryOf(db, newest)?.status, 'archived')
    assert.equal(memoryOf(db, oldest)?.l0, 'Merged install command')

    const untouched = memoryOf(db, pinned)
    assert.equal(untouched?.status, 'active')
    assert.equal(untouched?.tier, 1, 'the semantic phase never changes a pinned tier')
    assert.equal(untouched?.pinned, 1)
    assert.equal(untouched?.l0, 'Pinned install rule')
    assert.equal(untouched?.l1, 'D'.repeat(300), 'a pinned memory is never summarized')
    assert.ok(
      stats.warnings.some((warning) => /pinned/i.test(warning)),
      `expected a pinned-skip warning, got ${JSON.stringify(stats.warnings)}`,
    )
  })
})

test('runSemantic leaves project-index rows (reserved kind) untouched', async () => {
  await withDb(async (db) => {
    const first = seed(
      db,
      {
        l0: 'Project index: src',
        l1: 'E'.repeat(300),
        kind: 'project_index',
        scope: 'project',
        projectKey: 'repo',
        vector: [1, 0],
      },
      NOW,
    )
    const second = seed(
      db,
      {
        l0: 'Project index: tests',
        l1: 'F'.repeat(300),
        kind: 'project_index',
        scope: 'project',
        projectKey: 'repo',
        vector: [1, 0],
      },
      NOW - HOUR,
    )
    const generate = createGenerator(() => {
      throw new Error('reserved kinds never reach the model')
    })
    const embedder = createEmbedder(() => {
      throw new Error('reserved kinds are never re-embedded')
    })

    const stats = await runSemantic(makeDeps(db, { generate, embedder }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(stats.merges, 0)
    assert.equal(stats.summarized, 0)
    assert.equal(stats.llmCalls, 0)
    assert.equal(embedder.calls.length, 0)
    assert.equal(memoryOf(db, first)?.status, 'active')
    assert.equal(memoryOf(db, second)?.status, 'active')
    assert.equal(memoryOf(db, first)?.l1, 'E'.repeat(300))
    assert.equal(memoryOf(db, second)?.l1, 'F'.repeat(300))
  })
})

test('runSemantic rewrites each memory once per content version', async () => {
  await withDb(async (db) => {
    const first = seed(db, { l0: 'Full text note one', l1: 'Short one.', l2: 'The complete first note.' }, NOW)
    const second = seed(
      db,
      { l0: 'Full text note two', l1: 'Short two.', l2: 'The complete second note.' },
      NOW - HOUR,
    )
    const generate = createGenerator(summarizedReply)

    const firstRun = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      maxLlmCalls: 2,
    })

    assert.equal(firstRun.summarized, 2)
    assert.equal(firstRun.llmCalls, 2)
    assert.equal(memoryOf(db, first)?.summarized_at, NOW)
    assert.equal(memoryOf(db, second)?.summarized_at, NOW)
    assert.equal(memoryOf(db, first)?.updated_at, NOW, 'the summary leaves updated_at alone')
    assert.equal(memoryOf(db, second)?.updated_at, NOW - HOUR, 'the summary leaves updated_at alone')

    const secondRun = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      maxLlmCalls: 2,
    })

    assert.equal(secondRun.summarized, 0)
    assert.equal(secondRun.llmCalls, 0, 'an unchanged memory is not summarized again')
    assert.equal(generate.requests.length, 2)
  })
})

test('runSemantic marks identical summary output without spending another call', async () => {
  await withDb(async (db) => {
    const long = seed(db, { l0: 'Stable preference', l1: 'G'.repeat(300) }, NOW - HOUR)
    const generate = createGenerator(() =>
      JSON.stringify({ l0: 'Stable preference', l1: 'G'.repeat(300) }),
    )

    const firstRun = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(firstRun.summarized, 0, 'identical output is not counted as a rewrite')
    assert.equal(firstRun.llmCalls, 1)
    assert.equal(memoryOf(db, long)?.summarized_at, NOW, 'the row is still marked as summarized')
    assert.equal(memoryOf(db, long)?.updated_at, NOW - HOUR)

    const secondRun = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      summaryMaxChars: 100,
    })

    assert.equal(secondRun.llmCalls, 0, 'the unchanged row is not offered to the model again')
    assert.equal(generate.requests.length, 1)
  })
})

test('runSemantic caps its warnings at fifty and counts the suppressed ones', async () => {
  await withDb(async (db) => {
    for (let index = 0; index < 52; index += 1) {
      seed(
        db,
        { l0: `Install note ${index}`, l1: `Install detail ${index}.`, vector: [1, 0] },
        NOW - index * HOUR,
      )
    }
    const generate = createGenerator(skipReply)

    const stats = await runSemantic(makeDeps(db, { generate }), {
      ...SEMANTIC,
      maxLlmCalls: 100,
    })

    assert.equal(stats.warnings.length, 50, 'the warning list is capped')
    assert.ok(stats.warningsTruncated > 0, 'suppressed warnings are counted')
    assert.equal(stats.merges, 0)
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

test('runSemantic refreshes the project index even when the LLM budget is zero', async () => {
  await withDb(async (db) => {
    let calls = 0
    const stats = await runSemantic(
      makeDeps(db, {
        projectRefresher: async () => {
          calls += 1
          return { indexed: 7, errors: [] }
        },
      }),
      { ...SEMANTIC, maxLlmCalls: 0 },
    )

    assert.equal(calls, 1, 'a free job is not gated by the model budget')
    assert.equal(stats.projectIndexed, 7)
    assert.equal(stats.llmCalls, 0)
  })
})

test('runSemantic sets aborted when the signal fires during the project refresh', async () => {
  await withDb(async (db) => {
    const controller = new AbortController()
    const stats = await runSemantic(
      makeDeps(db, {
        projectRefresher: async () => {
          controller.abort()
          return { indexed: 2, errors: [] }
        },
      }),
      SEMANTIC,
      controller.signal,
    )

    assert.equal(stats.aborted, true)
    assert.equal(stats.projectIndexed, 2)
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

test('runSemantic is inert when it is disabled', async () => {
  await withDb(async (db) => {
    seed(db, { l0: 'Installs use pnpm', l1: 'Dependencies use pnpm.', vector: [1, 0] }, NOW - HOUR)
    seed(db, { l0: 'Installs use pnpm v2', l1: 'The project uses pnpm.', vector: [1, 0] }, NOW)
    const generate = createGenerator(() => {
      throw new Error('a disabled phase calls no model')
    })
    const embedder = createEmbedder(() => {
      throw new Error('a disabled phase embeds nothing')
    })
    let refreshes = 0

    const stats = await runSemantic(
      makeDeps(db, {
        generate,
        embedder,
        projectRefresher: async () => {
          refreshes += 1
          return { indexed: 1, errors: [] }
        },
      }),
      { ...SEMANTIC, enabled: false },
    )

    assert.equal(stats.merges, 0)
    assert.equal(stats.llmCalls, 0)
    assert.equal(stats.summarized, 0)
    assert.equal(refreshes, 0)
    assert.deepEqual(stats.warnings, [])
    assert.equal(stats.aborted, false)
    assert.equal(stats.truncated, false)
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

test('pairs between the reporting floor and the merge threshold are counted but not merged', async () => {
  await withDb(async (db) => {
    // Two memories at cosine ≈0.87: above the 0.85 reporting floor and below the
    // 0.9 merge threshold. The default `makeDeps` generator throws, so a pair
    // below the threshold must never reach the model.
    const a = seed(
      db,
      {
        l0: 'AgentWire v1.5.5 整改完成',
        l1: 'AgentWire v1.5.5 整改完成，回归通过。',
        vector: [1, 0],
      },
      NOW - HOUR,
    )
    const b = seed(
      db,
      {
        l0: 'AgentWire v1.5.6 整改完成',
        l1: 'AgentWire v1.5.6 整改完成，回归通过。',
        vector: [0.87, 0.492],
      },
      NOW,
    )

    const stats = await runSemantic(makeDeps(db), { ...SEMANTIC, mergeThreshold: 0.9 })

    assert.equal(stats.merges, 0, '阈值以上没有对，不应合并')
    assert.equal(stats.mergeCandidates, 1, '0.85-0.9 之间的对必须被计数')
    assert.ok(memoryOf(db, a) && memoryOf(db, b), '两条记忆都保留')
  })
})

test('runSemantic never merges into a decision or an event', async () => {
  // The dreaming engine reaches the same rows the extraction flush does, by another path. Before
  // the guard it merged into a `decision` and rewrote what the row recorded — the second hole in
  // the append-only policy.
  await withDb(async (db) => {
    const older = seed(
      db,
      {
        l0: 'Adopt plan B',
        l1: 'The team settled on plan B.',
        tags: ['plan'],
        importance: 0.4,
        provenance: { sessionId: 's-old', messageIds: ['old-1'] },
        vector: [1, 0],
        tier: 3,
      },
      NOW - HOUR,
    )
    // The target records an event, so it must never be rewritten.
    db.prepare("UPDATE memories SET kind = 'decision' WHERE id = ?").run(older)
    const newer = seed(
      db,
      {
        l0: 'Adopt plan B (restated)',
        l1: 'The team settled on plan B after all.',
        tags: ['tooling'],
        importance: 0.8,
        provenance: { sessionId: 's-new', grounding: 'plan B', messageIds: ['new-1'] },
        vector: [1, 0],
      },
      NOW,
    )
    const before = db.prepare('SELECT l0 FROM memories WHERE id = ?').get(older) as { l0: string }

    const generate = createGenerator(mergeReply)
    const embedder = createEmbedder(() => [1, 0])
    const stats = await runSemantic(makeDeps(db, { generate, embedder }), { ...SEMANTIC, maxLlmCalls: 1 })

    // Assert on the warning, not only on the row surviving. `applyMerge` has its own guard that
    // throws, and the resulting rollback leaves the row intact even with the semantic-layer guard
    // removed — a test that only checked the row would pass for the wrong reason.
    const skipped = stats.warnings.find((line) => line.includes('records an event and cannot be rewritten'))
    assert.ok(skipped !== undefined, `the semantic guard skipped it; warnings: ${JSON.stringify(stats.warnings)}`)

    const after = db.prepare('SELECT l0, status FROM memories WHERE id = ?').get(older) as { l0: string; status: string }
    assert.equal(after.l0, before.l0, 'the decision text is untouched')
    assert.equal(after.status, 'active', 'and it is not archived as part of a merge')
    const newerRow = db.prepare('SELECT status FROM memories WHERE id = ?').get(newer) as { status: string }
    assert.equal(newerRow.status, 'active', 'the candidate is not consumed either')
  })
})
