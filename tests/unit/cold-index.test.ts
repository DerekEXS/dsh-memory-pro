/**
 * Cold vector mirror (Task 19, M8).
 *
 * The cold index is an *optional* acceleration of the L3 pool: SQLite stays the
 * only authority and the mirror stores `{id, vector, signature}` only. These
 * tests run without `@lancedb/lancedb` installed — the LanceDB adapter must
 * degrade to a brute-force index instead of failing — and cover the sync
 * bookkeeping, the brute-force semantics, the pipeline fusion/fallback and the
 * dream-phase integration. No network is touched.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { Config } from '../../src/config.ts'
import { runMechanical } from '../../src/dream/mechanical.ts'
import type { Embedder } from '../../src/model/embedding.ts'
import {
  createBruteforceColdIndex,
  createColdIndex,
  createLanceColdIndex,
  createLazyColdIndex,
  isLanceDbInstalled,
  syncColdIndex,
  type ColdSearchHit,
  type ColdVectorEntry,
  type ColdVectorIndex,
} from '../../src/retrieval/cold-index.ts'
import { createPipeline, type PipelineConfig } from '../../src/retrieval/pipeline.ts'
import { createBruteForceIndex, encodeVector } from '../../src/retrieval/vectors.ts'
import { createMemoryRemote } from '../../src/remote.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'
import { saveMemoryWithVector } from '../../src/store/memories.ts'
import type { TierConfig } from '../../src/tiers.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-cold-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** 4-dimensional embedding signature used by every fixture. */
const SIGNATURE = 'openai-compatible|test-embedding|4'

/** Signature of a model this store was not embedded with. */
const OTHER_SIGNATURE = 'openai-compatible|other-embedding|4'

const AXIS_X = [1, 0, 0, 0]
const MIXED = [0.6, 0.8, 0, 0]
const AXIS_Y = [0, 1, 0, 0]

/** Clock shared by the retrieval fixtures. */
const NOW = Date.now()

const PIPELINE_CONFIG: PipelineConfig = {
  threshold: 0.35,
  topK: 20,
  candidateLimit: 50,
  decayHalfLifeDays: 30,
  importanceWeight: 0.2,
  mmrLambda: 0.7,
  minVectorSimilarity: 0.2,
  blendWeight: 0.6,
}

const TIERS: TierConfig = {
  l1IdleDays: 7,
  l2IdleDays: 30,
  promoteHits: 3,
  promoteWindowDays: 30,
  l3ReviveWindowDays: 30,
  forgetAfterDays: 90,
}

const DREAM = { hitRetentionDays: 180, vacuumEveryDays: 7 }

/** Fixed-vector stand-in for the query embedder; no network is touched. */
function embedderFor(vector: number[]): Embedder & { calls: string[] } {
  const calls: string[] = []
  return {
    signature: SIGNATURE,
    calls,
    async embed(texts) {
      calls.push(...texts)
      return { vectors: texts.map(() => [...vector]), model: 'fake-embedder', dim: vector.length }
    },
    async embedOne(text) {
      calls.push(text)
      return [...vector]
    },
  }
}

/** Insert one L3 memory with its stored vector. */
function seedL3(db: DatabaseSync, l0: string, vector: number[], signature = SIGNATURE): string {
  const id = saveMemoryWithVector(
    db,
    { scope: 'global', kind: 'fact', l0, l1: `${l0} details` },
    encodeVector(vector),
    signature,
  )
  db.prepare('UPDATE memories SET tier = 3 WHERE id = ?').run(id)
  return id
}

/** Insert one L2 memory with its stored vector. */
function seedL2(db: DatabaseSync, l0: string, vector: number[]): string {
  return saveMemoryWithVector(
    db,
    { scope: 'global', kind: 'fact', l0, l1: `${l0} details` },
    encodeVector(vector),
    SIGNATURE,
  )
}

/** A cold entry of `dim` dimensions with the first value set. */
function entry(id: string, first: number, dim = 4, signature: string | null = SIGNATURE): ColdVectorEntry {
  const vector = new Float32Array(dim)
  vector[0] = first
  return { id, vector, signature }
}

/** Parse the persisted cold mirror metadata. */
function coldMeta(db: DatabaseSync): Record<string, unknown> | null {
  const row = db.prepare('SELECT value FROM cold_index_meta WHERE id = 1').get()
  if (row === undefined) return null
  return JSON.parse(String(row.value)) as Record<string, unknown>
}

/** A scripted cold index; the counters prove which adapter path ran. */
interface FakeColdIndex extends ColdVectorIndex {
  searchCalls: number
  syncCalls: number
  lastQuery: Float32Array | undefined
  lastSync: ColdVectorEntry[]
}

function fakeColdIndex(
  kind: 'lancedb' | 'bruteforce',
  options: { hits?: ColdSearchHit[]; searchError?: Error; syncError?: Error } = {},
): FakeColdIndex {
  let synced = 0
  let stale = false
  const fake: FakeColdIndex = {
    kind,
    searchCalls: 0,
    syncCalls: 0,
    lastQuery: undefined,
    lastSync: [],
    async sync(entries: ColdVectorEntry[]): Promise<void> {
      fake.syncCalls += 1
      fake.lastSync = entries
      if (options.syncError !== undefined) throw options.syncError
      synced = entries.length
    },
    async search(query: Float32Array): Promise<ColdSearchHit[]> {
      fake.searchCalls += 1
      fake.lastQuery = query
      if (options.searchError !== undefined) throw options.searchError
      return [...(options.hits ?? [])]
    },
    async health() {
      return {
        ok: !stale,
        kind,
        entries: synced,
        signature: SIGNATURE,
        stale,
      }
    },
    async close(): Promise<void> {
      synced = 0
    },
  }
  return fake
}

/** Build the retrieval pipeline over a real database. */
function makePipeline(db: DatabaseSync, coldIndex?: ColdVectorIndex) {
  const embedder = embedderFor(AXIS_X)
  return {
    embedder,
    pipeline: createPipeline(
      {
        db,
        embedder,
        vectorIndex: createBruteForceIndex({ signature: SIGNATURE }),
        searchFts,
        now: () => NOW,
        ...(coldIndex === undefined ? {} : { coldIndex }),
      },
      PIPELINE_CONFIG,
    ),
  }
}

test('createLanceColdIndex returns null when the optional package is not installed', async (t) => {
  if (isLanceDbInstalled()) {
    t.skip('@lancedb/lancedb is installed in this environment')
    return
  }
  const index = await createLanceColdIndex(join(makeTempDir(), 'cold-index'), { table: 'memories' })
  assert.equal(index, null, 'a missing optional dependency is reported as null, never a throw')
})

test("createColdIndex('auto') falls back to the brute-force index and warns once", async (t) => {
  if (isLanceDbInstalled()) {
    t.skip('@lancedb/lancedb is installed in this environment')
    return
  }
  const warnings: string[] = []
  const index = await createColdIndex('auto', {
    dir: join(makeTempDir(), 'cold-index'),
    table: 'memories',
    signature: SIGNATURE,
    dim: 4,
    logger: { warn: (message) => warnings.push(message) },
  })
  assert.equal(index.kind, 'bruteforce')
  assert.equal(warnings.length, 1, 'the fallback is logged once, not per entry')
  assert.match(warnings[0], /lancedb/i)
  const health = await index.health()
  assert.equal(health.ok, true)
  assert.equal(health.kind, 'bruteforce')
  assert.equal(health.entries, 0)
})

test("createColdIndex('bruteforce') is explicit and never warns", async () => {
  const warnings: string[] = []
  const index = await createColdIndex('bruteforce', {
    dir: join(makeTempDir(), 'cold-index'),
    logger: { warn: (message) => warnings.push(message) },
  })
  assert.equal(index.kind, 'bruteforce')
  assert.deepEqual(warnings, [])
})

test('bruteforce cold index ranks by exact cosine and applies the limit', async () => {
  const index = createBruteforceColdIndex([
    entry('a', 1),
    { id: 'b', vector: new Float32Array(MIXED), signature: SIGNATURE },
    entry('c', -1),
  ])
  const query = new Float32Array(AXIS_X)

  const all = await index.search(query)
  assert.deepEqual(
    all.map((hit) => hit.id),
    ['a', 'b', 'c'],
    'cosine 1 > 0.6 > -1',
  )
  assert.ok(Math.abs(all[0].score - 1) < 1e-6)
  assert.ok(Math.abs(all[1].score - 0.6) < 1e-6)
  assert.ok(Math.abs(all[2].score + 1) < 1e-6)

  const limited = await index.search(query, { limit: 2 })
  assert.deepEqual(
    limited.map((hit) => hit.id),
    ['a', 'b'],
    'the requested limit cuts the tail',
  )

  const health = await index.health()
  assert.equal(health.kind, 'bruteforce')
  assert.equal(health.entries, 3)
  assert.equal(health.signature, SIGNATURE)
  assert.equal(health.stale, false)
})

test('bruteforce cold index ignores an empty or zero query and skips zero-norm entries', async () => {
  const index = createBruteforceColdIndex([
    entry('zero', 0),
    { id: 'axis', vector: new Float32Array(AXIS_X), signature: SIGNATURE },
  ])

  assert.deepEqual(await index.search(new Float32Array(0)), [], 'an empty query matches nothing')
  assert.deepEqual(
    await index.search(new Float32Array([0, 0, 0, 0])),
    [],
    'a zero-norm query has no direction to compare',
  )

  const hits = await index.search(new Float32Array(AXIS_X))
  assert.deepEqual(
    hits.map((hit) => hit.id),
    ['axis'],
    'a zero-norm stored vector has no cosine and is skipped',
  )
})

test('bruteforce cold index defaults to 50 results and replaces or appends entries', async () => {
  const many: ColdVectorEntry[] = Array.from({ length: 60 }, (_, position) =>
    entry(`m${String(position).padStart(2, '0')}`, 1),
  )
  const index = createBruteforceColdIndex(many)
  const hits = await index.search(new Float32Array(AXIS_X))
  assert.equal(hits.length, 50, 'the documented default limit is 50')
  assert.equal(hits[0].id, 'm00', 'ties keep id order')

  const fresh = createBruteforceColdIndex([entry('a', 1)])
  await fresh.sync([entry('b', 1)])
  assert.equal((await fresh.health()).entries, 2, 'sync appends by default')

  await fresh.sync([entry('c', 1)], { replace: true })
  assert.equal((await fresh.health()).entries, 1, 'replace clears the previous mirror')
  assert.deepEqual(
    (await fresh.search(new Float32Array(AXIS_X))).map((hit) => hit.id),
    ['c'],
  )
})

test('bruteforce cold index rejects more entries than the documented cap', async () => {
  const index = createBruteforceColdIndex()
  // The same vector instance is shared so the fixture stays cheap; only the
  // entry objects are distinct.
  const shared = new Float32Array([1])
  const tooMany: ColdVectorEntry[] = Array.from({ length: 200_001 }, (_, position) => ({
    id: `cap${position}`,
    vector: shared,
    signature: null,
  }))

  await assert.rejects(index.sync(tooMany, { replace: true }), /200000|cap/i)
  const health = await index.health()
  assert.equal(health.stale, true, 'an over-cap mirror is reported stale instead of half-written')
  assert.equal(health.entries, 0)
})

test('syncColdIndex mirrors tier-3 vectors and writes the cold metadata', async () => {
  const db = openDb(makeTempDir())
  try {
    const alpha = seedL3(db, 'zebra archived alpha', AXIS_X)
    const beta = seedL3(db, 'quiet archived beta', MIXED)
    const gamma = seedL3(db, 'gamma archived', AXIS_Y)
    // An L2 memory must never enter the cold mirror.
    seedL2(db, 'ordinary l2 note', AXIS_X)

    const index = createBruteforceColdIndex()
    const result = await syncColdIndex(db, index, { signature: SIGNATURE, now: 1000 })

    assert.deepEqual(result, { synced: 3, skipped: 0, stale: false, warnings: [] })
    const health = await index.health()
    assert.equal(health.entries, 3)
    assert.equal(health.signature, SIGNATURE)
    assert.equal(health.stale, false)

    const hits = await index.search(new Float32Array(AXIS_X), { limit: 10 })
    assert.deepEqual(
      hits.map((hit) => hit.id).sort(),
      [alpha, beta, gamma].sort(),
      'the mirror exposes every L3 vector',
    )
    assert.equal(hits[0].id, alpha, 'the exact match ranks first')

    assert.deepEqual(coldMeta(db), {
      kind: 'bruteforce',
      entries: 3,
      signature: SIGNATURE,
      dim: 4,
      syncedAt: 1000,
    })
  } finally {
    db.close()
  }
})

test('syncColdIndex marks a signature mismatch stale and writes nothing', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    seedL3(db, 'quiet archived beta', MIXED)
    seedL3(db, 'gamma archived', AXIS_Y)

    const index = createBruteforceColdIndex()
    const result = await syncColdIndex(db, index, { signature: OTHER_SIGNATURE, now: 2000 })

    assert.equal(result.synced, 0)
    assert.equal(result.skipped, 3)
    assert.equal(result.stale, true)
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /stale|signature/i)
    assert.equal((await index.health()).entries, 0, 'the mirror must not mix vector spaces')
  } finally {
    db.close()
  }
})

test('syncColdIndex skips vectors of another dimension and reports stale', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    seedL3(db, 'quiet archived beta', MIXED)
    // Stored with the 4-d signature but only two values: a corrupt/legacy row.
    seedL3(db, 'broken archived note', [1, 0])

    const index = createBruteforceColdIndex()
    const result = await syncColdIndex(db, index, { signature: SIGNATURE, now: 3000 })

    assert.equal(result.synced, 2)
    assert.equal(result.skipped, 1)
    assert.equal(result.stale, true)
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /stale|dimension/i)
    assert.equal((await index.health()).entries, 2)
  } finally {
    db.close()
  }
})

test('syncColdIndex truncates the mirror at the requested limit', async () => {
  const db = openDb(makeTempDir())
  try {
    for (let position = 0; position < 5; position += 1) {
      seedL3(db, `zebra archived ${position}`, AXIS_X)
    }

    const index = createBruteforceColdIndex()
    const result = await syncColdIndex(db, index, { signature: SIGNATURE, now: 4000, limit: 2 })

    assert.equal(result.synced, 2, 'only the limit is mirrored')
    assert.equal(result.stale, false)
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /limit|truncat/i)
    assert.equal((await index.health()).entries, 2)
  } finally {
    db.close()
  }
})

test('syncColdIndex rebuilds on the first sync and appends on the next one', async () => {
  const db = openDb(makeTempDir())
  try {
    const first = seedL3(db, 'zebra archived alpha', AXIS_X)
    const second = seedL3(db, 'quiet archived beta', MIXED)
    const index = createBruteforceColdIndex()

    await syncColdIndex(db, index, { signature: SIGNATURE, now: 5000 })
    assert.equal((await index.health()).entries, 2)

    seedL3(db, 'gamma archived', AXIS_Y)
    await syncColdIndex(db, index, { signature: SIGNATURE, now: 6000 })
    assert.equal((await index.health()).entries, 3, 'a repeated sync appends new L3 rows')

    // Losing the metadata marker (a rebuilt store, or a failed write) means the
    // mirror cannot be trusted as incremental: the next sync starts over.
    db.prepare('DELETE FROM cold_index_meta').run()
    db.prepare('DELETE FROM memories WHERE id = ?').run(first)
    db.prepare('DELETE FROM memories WHERE id = ?').run(second)
    await syncColdIndex(db, index, { signature: SIGNATURE, now: 7000 })
    assert.equal((await index.health()).entries, 1, 'a full rebuild drops the vanished rows')
  } finally {
    db.close()
  }
})

test('pipeline fuses an lancedb cold result with the L3 fts pool', async () => {
  const db = openDb(makeTempDir())
  try {
    const ftsHit = seedL3(db, 'zebra archived alpha', AXIS_X)
    const coldOnly = seedL3(db, 'quiet archived beta', AXIS_Y)
    const cold = fakeColdIndex('lancedb', { hits: [{ id: coldOnly, score: 0.9 }] })
    const { pipeline, embedder } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(cold.searchCalls, 1, 'the cold mirror serves the L3 vector pool')
    assert.deepEqual(cold.lastQuery, new Float32Array(AXIS_X), 'the query is embedded once')
    assert.ok(
      embedder.calls.length > 0 && embedder.calls.every((call) => call === 'zebra'),
      'the query text is embedded, never the memory text',
    )
    assert.deepEqual(
      result.items.map((item) => item.id).sort(),
      [ftsHit, coldOnly].sort(),
      'the fts match and the cold-only match are fused',
    )
    assert.equal(result.diagnostics.cold, 'lancedb')
    assert.equal(result.diagnostics.l3Consulted, true)
    assert.equal(result.diagnostics.l3HasRelevantSignal, true)
    assert.ok(Math.abs(result.diagnostics.l3MaxVectorScore - 0.9) < 1e-9)
    assert.ok(
      !result.diagnostics.reasons.includes('cold-fallback'),
      'a working mirror is not reported as a fallback',
    )
    assert.deepEqual(result.diagnostics.revivedFromL3.slice().sort(), [ftsHit, coldOnly].sort())
  } finally {
    db.close()
  }
})

test('pipeline falls back to the hybrid L3 pool when the cold search fails', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { searchError: new Error('lance table is corrupted') })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.deepEqual(
      result.items.map((item) => item.id),
      [archived],
      'a broken mirror never loses a match the SQLite pool can still find',
    )
    assert.equal(result.diagnostics.cold, 'fallback')
    assert.ok(
      result.diagnostics.reasons.includes('cold-fallback'),
      'the fallback explains itself without quoting the storage error',
    )
    assert.equal(result.diagnostics.degraded, true)
    assert.equal(result.diagnostics.l3Consulted, true)
    assert.equal(result.diagnostics.l3HasRelevantSignal, true)
  } finally {
    db.close()
  }
})

test('pipeline keeps the existing L3 behaviour for a brute-force cold index', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('bruteforce')
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(cold.searchCalls, 0, 'the brute-force cold index does not replace the hybrid pool')
    assert.equal(result.diagnostics.cold, 'bruteforce')
    assert.deepEqual(
      result.items.map((item) => item.id),
      [archived],
    )
    assert.ok(!result.diagnostics.reasons.includes('cold-fallback'))
  } finally {
    db.close()
  }
})

test('pipeline reports cold off when no cold index is configured', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const { pipeline } = makePipeline(db)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'off')
  } finally {
    db.close()
  }
})

test('mechanical dream syncs the cold index and reports its state', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const index = createBruteforceColdIndex()

    const stats = await runMechanical(db, {
      tiers: TIERS,
      dream: DREAM,
      now: NOW,
      coldIndex: index,
      coldSignature: () => SIGNATURE,
    })

    assert.deepEqual(stats.cold, { kind: 'bruteforce', entries: 1, stale: false })
    assert.deepEqual(stats.warnings, [])
    assert.equal((await index.health()).entries, 1)
    assert.deepEqual(
      (await index.search(new Float32Array(AXIS_X), { limit: 5 })).map((hit) => hit.id),
      [archived],
    )
  } finally {
    db.close()
  }
})

test('mechanical dream turns a cold sync failure into a warning and still succeeds', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { syncError: new Error('lance write failed') })

    const stats = await runMechanical(db, {
      tiers: TIERS,
      dream: DREAM,
      now: NOW,
      coldIndex: cold,
      coldSignature: () => SIGNATURE,
    })

    assert.equal(stats.ranAt, NOW, 'the dream run itself still reports success')
    assert.equal(stats.tierChanges, 0)
    assert.ok(
      stats.warnings.some((warning) => /cold index sync failed/i.test(warning)),
      'the optional mirror failure is one warning, not an error',
    )
    assert.deepEqual(stats.cold, { kind: 'lancedb', entries: 0, stale: true })
  } finally {
    db.close()
  }
})

test('lazy cold index reports its kind before the loader resolves and delegates after', async () => {
  const inner = fakeColdIndex('lancedb', { hits: [{ id: 'cold-id', score: 0.5 }] })
  const lazy = createLazyColdIndex('lancedb', async () => inner)

  assert.equal(lazy.kind, 'lancedb', 'the configured kind is known synchronously')
  assert.deepEqual(await lazy.search(new Float32Array(AXIS_X), { limit: 1 }), [
    { id: 'cold-id', score: 0.5 },
  ])
  assert.equal(inner.searchCalls, 1, 'the first operation resolves and delegates')

  const health = await lazy.health()
  assert.equal(health.kind, 'lancedb')
  assert.equal(health.ok, true)
  await lazy.close()
})

test('remote health exposes the cold mirror state, unavailable included', async () => {
  const dir = makeTempDir()
  const db = openDb(dir)
  try {
    const cold = fakeColdIndex('bruteforce')
    const remote = createMemoryRemote(new Context(), {
      db,
      config: Config({ dataDir: dir }),
      vaultStatus: () => ({ enabled: false, initialized: false, unlocked: false }),
      coldIndex: cold,
    })
    const health = await remote.health()
    assert.deepEqual(health.cold, {
      ok: true,
      kind: 'bruteforce',
      entries: 0,
      signature: SIGNATURE,
      stale: false,
    })

    const bare = createMemoryRemote(new Context(), {
      db,
      config: Config({ dataDir: dir }),
      vaultStatus: () => ({ enabled: false, initialized: false, unlocked: false }),
    })
    const withoutMirror = await bare.health()
    assert.deepEqual(withoutMirror.cold, {
      ok: false,
      kind: 'unavailable',
      entries: 0,
      signature: null,
      stale: false,
    })
  } finally {
    db.close()
  }
})

test('config exposes the documented cold-index defaults', () => {
  const config = Config({})
  assert.deepEqual(config.retrieval.cold, {
    enabled: false,
    backend: 'auto',
    table: 'memories',
    maxEntries: 50000,
    dimThreshold: 20000,
  })
})
