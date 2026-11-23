/**
 * Cold vector mirror (Task 19, M8).
 *
 * The cold index is an *optional* acceleration of the L3 pool: SQLite stays the
 * only authority and the mirror stores `{id, vector, signature}` only. These
 * tests run without `@lancedb/lancedb` installed — the LanceDB adapter must
 * degrade instead of failing — and cover the sync bookkeeping, the brute-force
 * semantics, the LanceDB table lifecycle (through a fake module), the pipeline
 * filtering/exact-cosine gate and the dream-phase integration. No network is
 * touched.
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
  createLazyColdIndex,
  readColdIndexSeed,
  syncColdIndex,
  type ColdIndexHealth,
  type ColdSearchHit,
  type ColdVectorEntry,
  type ColdVectorIndex,
} from '../../src/retrieval/cold-index.ts'
import {
  createColdIndex,
  createLanceColdIndex,
  isLanceDbInstalled,
} from '../../src/retrieval/lancedb-index.ts'
import {
  createPipeline,
  type PipelineConfig,
  type PipelineDeps,
} from '../../src/retrieval/pipeline.ts'
import { createBruteForceIndex, encodeVector } from '../../src/retrieval/vectors.ts'
import { createMemoryRemote } from '../../src/remote.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'
import { getMemory, saveMemoryWithVector, type MemoryKind } from '../../src/store/memories.ts'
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

/** 8-dimensional signature used by the dimension-change fixture. */
const SIGNATURE_8 = 'openai-compatible|test-embedding|8'

const AXIS_X = [1, 0, 0, 0]
const MIXED = [0.6, 0.8, 0, 0]
const AXIS_Y = [0, 1, 0, 0]
/** Cosine 0.9 with {@link AXIS_X}: chosen so order differs from id order. */
const HIGH_COSINE = [0.9, Math.sqrt(1 - 0.9 ** 2), 0, 0]
/** Cosine 0.05 with {@link AXIS_X}: below `retrieval.minVectorSimilarity`. */
const LOW_COSINE = [0.05, Math.sqrt(1 - 0.05 ** 2), 0, 0]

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

interface SeedOptions {
  status?: 'active' | 'archived'
  scope?: 'global' | 'user' | 'project'
  kind?: MemoryKind
  projectKey?: string
  signature?: string
}

/** Insert one L3 memory with its stored vector. */
function seedL3(
  db: DatabaseSync,
  l0: string,
  vector: number[],
  options: SeedOptions = {},
): string {
  const id = saveMemoryWithVector(
    db,
    {
      scope: options.scope ?? 'global',
      kind: options.kind ?? 'fact',
      l0,
      l1: `${l0} details`,
      ...(options.projectKey === undefined ? {} : { projectKey: options.projectKey }),
    },
    encodeVector(vector),
    options.signature ?? SIGNATURE,
  )
  db.prepare("UPDATE memories SET tier = 3, pool = 'cold', cold_since = COALESCE(cold_since, 0), status = ? WHERE id = ?").run(
    options.status ?? 'active',
    id,
  )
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
function entry(
  id: string,
  first: number,
  dim = 4,
  signature: string | null = SIGNATURE,
): ColdVectorEntry {
  const vector = new Float32Array(dim)
  vector[0] = first
  return { id, vector, signature }
}

/** Parse the persisted cold mirror metadata, `null` when the table is absent. */
function coldMeta(db: DatabaseSync): Record<string, unknown> | null {
  try {
    const row = db.prepare('SELECT value FROM cold_index_meta WHERE id = 1').get()
    if (row === undefined) return null
    return JSON.parse(String(row.value)) as Record<string, unknown>
  } catch {
    return null
  }
}

/** A scripted cold index; the counters prove which adapter path ran. */
interface FakeColdIndex extends ColdVectorIndex {
  searchCalls: number
  syncCalls: number
  healthCalls: number
  lastQuery: Float32Array | undefined
  lastSync: ColdVectorEntry[]
  lastSyncOptions: Record<string, unknown> | undefined
}

interface FakeColdOptions {
  hits?: ColdSearchHit[]
  searchError?: Error
  syncError?: Error
  healthError?: Error
  /** Mirror health overrides; the adapter kind is the first argument. */
  ok?: boolean
  stale?: boolean
  entries?: number
  signature?: string | null
  dim?: number | null
}

function fakeColdIndex(
  kind: 'lancedb' | 'bruteforce',
  options: FakeColdOptions = {},
): FakeColdIndex {
  let synced = 0
  let version = 0
  const fake: FakeColdIndex = {
    kind,
    get version(): number {
      return version
    },
    searchCalls: 0,
    syncCalls: 0,
    healthCalls: 0,
    lastQuery: undefined,
    lastSync: [],
    lastSyncOptions: undefined,
    async sync(entries: ColdVectorEntry[], opts): Promise<void> {
      version += 1
      fake.syncCalls += 1
      fake.lastSync = entries
      fake.lastSyncOptions = opts as Record<string, unknown> | undefined
      if (options.syncError !== undefined) throw options.syncError
      synced = entries.length
    },
    async search(query: Float32Array): Promise<ColdSearchHit[]> {
      fake.searchCalls += 1
      fake.lastQuery = query
      if (options.searchError !== undefined) throw options.searchError
      return [...(options.hits ?? [])]
    },
    async health(): Promise<ColdIndexHealth> {
      fake.healthCalls += 1
      if (options.healthError !== undefined) throw options.healthError
      const stale = options.stale === true
      return {
        ok: options.ok ?? !stale,
        kind,
        // A mirror that returns hits is expected to hold entries; an explicit
        // `entries: 0` models the pre-first-dream state.
        entries: options.entries ?? Math.max(synced, options.hits?.length ?? 0),
        signature: options.signature === undefined ? SIGNATURE : options.signature,
        dim: options.dim === undefined ? 4 : options.dim,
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
function makePipeline(
  db: DatabaseSync,
  coldIndex?: ColdVectorIndex,
  overrides: Partial<PipelineDeps> = {},
) {
  const embedder = overrides.embedder === undefined ? embedderFor(AXIS_X) : overrides.embedder
  return {
    embedder,
    pipeline: createPipeline(
      {
        db,
        embedder,
        vectorIndex: createBruteForceIndex({ signature: SIGNATURE }),
        searchFts,
        now: () => NOW,
        // The health probe is cached across searches in production; tests opt
        // out so a mirror state change is visible on the next search.
        coldHealthTtlMs: 0,
        ...(coldIndex === undefined ? {} : { coldIndex }),
        ...overrides,
      },
      PIPELINE_CONFIG,
    ),
  }
}

/**
 * In-memory stand-in for the LanceDB module, so the table lifecycle is exercised
 * without the optional native package. Only the calls the adapter makes exist.
 */
class FakeLanceTable {
  rows: Array<Record<string, unknown>>
  private readonly onWrite: (() => void) | undefined

  constructor(rows: Array<Record<string, unknown>> = [], onWrite?: () => void) {
    this.rows = [...rows]
    this.onWrite = onWrite
  }

  get dimension(): number | null {
    const vector = this.rows[0]?.vector
    return Array.isArray(vector) ? vector.length : null
  }

  async countRows(): Promise<number> {
    return this.rows.length
  }

  async add(rows: Array<Record<string, unknown>>): Promise<void> {
    this.onWrite?.()
    this.rows.push(...rows)
  }

  async delete(where: string): Promise<void> {
    if (where === "id = ''") this.rows = this.rows.filter((row) => row.id !== '')
  }

  mergeInsert(_column: string) {
    const table = this
    const builder = {
      whenMatchedUpdateAll: () => builder,
      whenNotMatchedInsertAll: () => builder,
      async execute(rows: Array<Record<string, unknown>>): Promise<void> {
        table.onWrite?.()
        for (const row of rows) {
          const index = table.rows.findIndex((existing) => existing.id === row.id)
          if (index >= 0) table.rows[index] = row
          else table.rows.push(row)
        }
      },
    }
    return builder
  }

  search(_values: number[], _column?: string) {
    const rows = this.rows
    let limit = rows.length
    const query = {
      limit(count: number) {
        limit = count
        return query
      },
      async toArray() {
        return rows.slice(0, limit).map((row, index) => ({ id: row.id, _distance: index }))
      },
    }
    return query
  }
}

interface FakeLanceModule {
  module: { connect(dir: string): Promise<unknown> }
  tables: Map<string, FakeLanceTable>
  calls: { created: number; dropped: number; emptyTables: number; connects: number; writes: number }
}

/**
 * Build a fake LanceDB module with observable table creation.
 *
 * Passing another module's `tables` map models a process restart: a fresh module
 * handle over the same persisted database directory.
 */
function fakeLanceModule(sharedTables?: Map<string, FakeLanceTable>): FakeLanceModule {
  const tables = sharedTables ?? new Map<string, FakeLanceTable>()
  const calls = { created: 0, dropped: 0, emptyTables: 0, connects: 0, writes: 0 }
  const connection = {
    async openTable(name: string): Promise<FakeLanceTable> {
      const table = tables.get(name)
      if (table === undefined) throw new Error(`table "${name}" not found`)
      return table
    },
    async tableNames(): Promise<string[]> {
      return [...tables.keys()]
    },
    async createTable(name: string, rows: unknown): Promise<FakeLanceTable> {
      calls.created += 1
      calls.writes += 1
      if (!Array.isArray(rows)) throw new Error('the fake module creates tables from rows only')
      const table = new FakeLanceTable(rows as Array<Record<string, unknown>>, () => {
        calls.writes += 1
      })
      tables.set(name, table)
      return table
    },
    async createEmptyTable(name: string): Promise<FakeLanceTable> {
      calls.emptyTables += 1
      const table = new FakeLanceTable()
      tables.set(name, table)
      return table
    },
    async dropTable(name: string): Promise<void> {
      calls.dropped += 1
      tables.delete(name)
    },
    async close(): Promise<void> {},
  }
  return {
    module: {
      async connect(): Promise<unknown> {
        calls.connects += 1
        return connection
      },
    },
    tables,
    calls,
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

test("createColdIndex('lancedb') is an explicit request and falls back with one warning", async (t) => {
  if (isLanceDbInstalled()) {
    t.skip('@lancedb/lancedb is installed in this environment')
    return
  }
  const warnings: string[] = []
  const index = await createColdIndex('lancedb', {
    dir: join(makeTempDir(), 'cold-index'),
    logger: { warn: (message) => warnings.push(message) },
  })
  assert.equal(index.kind, 'bruteforce')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /lancedb/i)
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
  assert.equal(health.dim, 4)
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

test('bruteforce sync records the expected signature/dimension and clears a sticky stale', async () => {
  const index = createBruteforceColdIndex()
  await index.sync([entry('a', 1)], { signature: SIGNATURE, dim: 4 })
  assert.deepEqual(
    { signature: (await index.health()).signature, dim: (await index.health()).dim },
    { signature: SIGNATURE, dim: 4 },
  )

  // A query of another dimension is unusable in this vector space: it marks the
  // mirror stale instead of silently comparing unrelated numbers.
  await index.search(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]))
  assert.equal((await index.health()).stale, true)
  assert.equal((await index.health()).ok, false)

  // The next successful sync is the recovery path; it must clear the sticky
  // failure instead of leaving the mirror permanently unusable.
  await index.sync([entry('a', 1)], { replace: true, signature: SIGNATURE, dim: 4 })
  const health = await index.health()
  assert.equal(health.stale, false)
  assert.equal(health.ok, true)
  assert.equal(health.error, undefined)
})

test('a sync that observed foreign rows keeps the mirror stale until a clean sync', async () => {
  const index = createBruteforceColdIndex()
  await index.sync([entry('a', 1)], { signature: SIGNATURE, dim: 4, stale: true })
  assert.equal((await index.health()).stale, true)

  await index.sync([entry('a', 1)], { signature: SIGNATURE, dim: 4 })
  assert.equal((await index.health()).stale, false)
})

test('a large cold sync reads pages and writes in bounded batches', async () => {
  const db = openDb(makeTempDir())
  try {
    // More rows than the SQL page size (2000) and than one native write batch
    // (1000): the sync must page the read and chunk the write instead of
    // materializing the whole pool at once.
    const total = 2_100
    db.exec('BEGIN IMMEDIATE')
    try {
      for (let index = 0; index < total; index += 1) {
        seedL3(db, `paged memory ${String(index).padStart(4, '0')}`, AXIS_X)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    const fake = fakeLanceModule()
    const index = await createLanceColdIndex(join(makeTempDir(), 'cold-index'), {
      table: 'memories',
      signature: SIGNATURE,
      dim: 4,
      load: async () => fake.module,
    })
    assert.ok(index)
    const result = await syncColdIndex(db, index, { signature: SIGNATURE, now: NOW })

    assert.equal(result.synced, total)
    assert.equal(result.stale, false)
    assert.equal(fake.calls.created, 1, 'the first batch creates the table')
    assert.equal(fake.calls.writes, 3, 'create + two append batches of at most 1000 rows')
    assert.equal(fake.tables.get('memories')?.rows.length, total)
    const health = await index.health()
    assert.equal(health.entries, total)
    const hits = await index.search(new Float32Array(AXIS_X), { limit: 3 })
    assert.equal(hits.length, 3)
    await index.close()
  } finally {
    db.close()
  }
})

test('lancedb adapter defers table creation until a non-empty sync and recreates on replace', async () => {
  const fake = fakeLanceModule()
  const index = await createLanceColdIndex(join(makeTempDir(), 'cold-index'), {
    table: 'memories',
    load: async () => fake.module,
  })
  assert.notEqual(index, null)

  await index!.sync([], { replace: true, signature: SIGNATURE, dim: 4 })
  assert.equal(fake.tables.has('memories'), false, 'an empty sync must not create a table')
  assert.equal(fake.calls.emptyTables, 0, 'no unknown-dimension empty table is created')
  assert.deepEqual(await index!.search(new Float32Array(AXIS_X)), [])

  await index!.sync([entry('a', 1)], { signature: SIGNATURE, dim: 4 })
  assert.equal(fake.tables.get('memories')?.dimension, 4)
  assert.equal(fake.calls.created, 1)

  // The configured dimension was unknown (0) or wrong when the empty sync ran;
  // the first real vectors decide it. A full replace (what `syncColdIndex`
  // requests on a signature or dimension change) recreates the table instead of
  // writing incomparable rows into it. The no-replace dimension-change branch is
  // covered by the restart tests below.
  await index!.sync([entry('b', 1, 8)], { replace: true, signature: SIGNATURE, dim: 8 })
  assert.equal(fake.tables.get('memories')?.dimension, 8)
  assert.equal(fake.calls.dropped, 2, 'the empty first sync and the dimension change each drop')
  assert.equal(fake.calls.created, 2)
  assert.equal((await index!.health()).entries, 1)
})

test('lancedb adapter drops the table on an empty replace and stays searchable afterwards', async () => {
  const fake = fakeLanceModule()
  const index = await createLanceColdIndex(join(makeTempDir(), 'cold-index'), {
    table: 'memories',
    load: async () => fake.module,
  })
  await index!.sync([entry('a', 1)], { signature: SIGNATURE, dim: 4 })
  assert.equal((await index!.search(new Float32Array(AXIS_X))).length, 1)

  await index!.sync([], { replace: true, signature: SIGNATURE, dim: 4 })
  assert.equal(fake.tables.has('memories'), false, 'the orphaned table is dropped')
  assert.deepEqual(await index!.search(new Float32Array(AXIS_X)), [])
  assert.equal((await index!.health()).entries, 0)
})

test('lancedb adapter recreates the table on a dimension change after a restart without replace', async () => {
  const dir = join(makeTempDir(), 'cold-index')
  const before = fakeLanceModule()
  const first = await createLanceColdIndex(dir, {
    table: 'memories',
    load: async () => before.module,
  })
  await first!.sync([entry('a', 1)], { signature: SIGNATURE, dim: 4 })
  assert.equal(before.tables.get('memories')?.dimension, 4)

  // A new process over the same database: the adapter's in-memory table handle is
  // gone, so the persisted identity (the `dim` written by the previous sync) is
  // the only thing that can prove the physical table is 4-dimensional.
  const after = fakeLanceModule(before.tables)
  const second = await createLanceColdIndex(dir, {
    table: 'memories',
    meta: { entries: 1, signature: SIGNATURE, dim: 4, stale: false },
    load: async () => after.module,
  })
  await second!.sync([entry('b', 1, 8, SIGNATURE_8)], { signature: SIGNATURE_8, dim: 8 })

  assert.equal(after.tables.get('memories')?.dimension, 8)
  assert.equal(after.calls.dropped, 1, 'the mismatched table is dropped, not appended to')
  assert.equal(after.calls.created, 1)
  assert.equal((await second!.health()).entries, 1)
  assert.deepEqual(
    (await second!.search(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]))).map((hit) => hit.id),
    ['b'],
  )
})

test('a fresh lancedb adapter reports the persisted meta count when the table cannot be opened', async () => {
  const unavailable = {
    async connect(): Promise<unknown> {
      throw new Error('native module crashed while opening C:\\secret\\data.lance')
    },
  }
  const index = await createLanceColdIndex(join(makeTempDir(), 'cold-index'), {
    table: 'memories',
    meta: { entries: 3, signature: SIGNATURE, dim: 4, stale: false },
    load: async () => unavailable,
  })

  const health = await index!.health()

  assert.equal(health.entries, 3, 'the persisted count, never a misleading fresh-process 0')
  assert.equal(health.ok, false)
  assert.equal(health.stale, true)
  assert.equal(health.error, 'cold index health probe failed')
  assert.doesNotMatch(String(health.error), /secret|lancedb|C:\\/i)
})

test('a restarted lancedb adapter reports the persisted count and serves retrieval', async () => {
  const dir = makeTempDir()
  const db = openDb(dir)
  try {
    const alpha = seedL3(db, 'zebra archived alpha', AXIS_X)
    const beta = seedL3(db, 'zebra archived beta', MIXED)

    const before = fakeLanceModule()
    const first = await createLanceColdIndex(join(dir, 'cold-index'), {
      table: 'memories',
      load: async () => before.module,
    })
    await syncColdIndex(db, first!, { signature: SIGNATURE, now: 1000 })

    // Simulated process restart: a fresh adapter and module handle over the same
    // persisted tables, seeded from the identity row the sync wrote.
    const seed = readColdIndexSeed(db)
    assert.deepEqual(seed, { entries: 2, signature: SIGNATURE, dim: 4, stale: false })
    const after = fakeLanceModule(before.tables)
    const second = await createLanceColdIndex(join(dir, 'cold-index'), {
      table: 'memories',
      meta: seed!,
      load: async () => after.module,
    })

    const health = await second!.health()
    assert.equal(health.entries, 2, 'the fresh adapter reports the persisted count')
    assert.equal(health.ok, true)
    assert.equal(health.dim, 4)

    // The restarted adapter is what retrieval serves: the pipeline no longer
    // treats the mirror as empty and does not fall back to the SQLite scan.
    const { pipeline } = makePipeline(db, second!)
    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'lancedb')
    assert.ok(!result.diagnostics.reasons.includes('cold-empty'))
    assert.deepEqual(result.items.map((item) => item.id).sort(), [alpha, beta].sort())
  } finally {
    db.close()
  }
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
    assert.equal(health.dim, 4)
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
      stale: false,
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
    assert.equal((await index.health()).stale, true, 'the sync staleness reaches the adapter health')
    assert.equal(coldMeta(db)?.stale, true, 'the sync staleness reaches the persisted metadata')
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
    assert.equal((await index.health()).stale, true)
  } finally {
    db.close()
  }
})

test('syncColdIndex truncation at the cap is an explicit stale state', async () => {
  const db = openDb(makeTempDir())
  try {
    for (let position = 0; position < 5; position += 1) {
      seedL3(db, `zebra archived ${position}`, AXIS_X)
    }

    const index = createBruteforceColdIndex()
    const result = await syncColdIndex(db, index, { signature: SIGNATURE, now: 4000, limit: 2 })

    assert.equal(result.synced, 2, 'only the limit is mirrored')
    assert.equal(
      result.stale,
      true,
      'an incomplete mirror must not gate L3 results: the SQLite scan takes over',
    )
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0], /limit|truncat/i)
    assert.equal(coldMeta(db)?.stale, true)
  } finally {
    db.close()
  }
})

test('syncColdIndex limit 0 mirrors nothing and leaves the previous metadata untouched', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const index = createBruteforceColdIndex()
    const result = await syncColdIndex(db, index, { signature: SIGNATURE, now: 5000, limit: 0 })

    assert.deepEqual(result, { synced: 0, skipped: 0, stale: false, warnings: [] })
    assert.equal((await index.health()).entries, 0)
    assert.equal(coldMeta(db), null, 'a disabled sync must not write mirror metadata')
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

test('syncColdIndex prunes a row that left the L3 pool (archived becomes active L2)', async () => {
  const db = openDb(makeTempDir())
  try {
    const promoted = seedL3(db, 'zebra archived alpha', AXIS_X, { status: 'archived' })
    const stays = seedL3(db, 'quiet archived beta', MIXED, { status: 'archived' })
    const index = createBruteforceColdIndex()

    await syncColdIndex(db, index, { signature: SIGNATURE, now: 8000 })
    assert.equal((await index.health()).entries, 2, 'archived L3 rows are valid cold storage')

    db.prepare("UPDATE memories SET tier = 2, pool = 'active', cold_since = NULL, status = 'active' WHERE id = ?").run(promoted)
    await syncColdIndex(db, index, { signature: SIGNATURE, now: 9000 })

    assert.equal(
      (await index.health()).entries,
      1,
      'the mirror shrinks with the L3 pool instead of accumulating dead ids',
    )
    assert.deepEqual(
      (await index.search(new Float32Array(AXIS_X), { limit: 10 })).map((hit) => hit.id),
      [stays],
    )
  } finally {
    db.close()
  }
})

test('syncColdIndex prunes after a restart using the persisted count', async () => {
  const dir = makeTempDir()
  const db = openDb(dir)
  try {
    const stays = seedL3(db, 'zebra archived alpha', AXIS_X)
    const leaves = seedL3(db, 'quiet archived beta', MIXED)

    const before = fakeLanceModule()
    const first = await createLanceColdIndex(join(dir, 'cold-index'), {
      table: 'memories',
      load: async () => before.module,
    })
    await syncColdIndex(db, first!, { signature: SIGNATURE, now: 8000 })
    assert.equal((await first!.health()).entries, 2)

    // The L3 pool shrinks while the process is down. A restarted adapter starts
    // with the persisted identity, so the first sync must still rebuild (prune)
    // instead of appending the surviving row to a mirror that holds a dead id.
    db.prepare("UPDATE memories SET tier = 2, pool = 'active', cold_since = NULL, status = 'active' WHERE id = ?").run(leaves)
    const after = fakeLanceModule(before.tables)
    const second = await createLanceColdIndex(join(dir, 'cold-index'), {
      table: 'memories',
      meta: readColdIndexSeed(db)!,
      load: async () => after.module,
    })
    await syncColdIndex(db, second!, { signature: SIGNATURE, now: 9000 })

    assert.equal((await second!.health()).entries, 1)
    assert.equal(after.tables.get('memories')?.rows.length, 1, 'the dead id is gone')
    assert.equal(after.calls.dropped, 1, 'the shrunken L3 set forced a rebuild')
    assert.deepEqual(
      (await second!.search(new Float32Array(AXIS_X), { limit: 10 })).map((hit) => hit.id),
      [stays],
    )
  } finally {
    db.close()
  }
})

test('pipeline fuses an lancedb cold result with the L3 fts pool', async () => {
  const db = openDb(makeTempDir())
  try {
    const ftsHit = seedL3(db, 'zebra archived alpha', AXIS_X)
    const coldOnly = seedL3(db, 'quiet archived beta', AXIS_Y)
    const cold = fakeColdIndex('lancedb', {
      hits: [
        { id: coldOnly, score: 0.9 },
        { id: ftsHit, score: 0.1 },
      ],
    })
    const embedder = embedderFor(AXIS_X)
    const { pipeline } = makePipeline(db, cold, { embedder })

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
    assert.ok(
      Math.abs(result.diagnostics.l3MaxVectorScore - 1) < 1e-6,
      'the L3 signal is the exact cosine of the stored vector, not the adapter score',
    )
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
    const cold = fakeColdIndex('lancedb', {
      entries: 1,
      searchError: new Error('lance table is corrupted'),
    })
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

test('pipeline embeds the query once and reuses the L3 fts pool when the mirror falls back', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', {
      entries: 1,
      searchError: new Error('lance table is corrupted'),
    })
    const embedder = embedderFor(AXIS_X)
    let ftsCalls = 0
    const countingFts: typeof searchFts = (...args) => {
      ftsCalls += 1
      return searchFts(...args)
    }
    const { pipeline } = makePipeline(db, cold, { embedder, searchFts: countingFts })

    // The explicit L3 pool isolates the cold→fallback path; a default search
    // additionally embeds once for the L2 pool, which is a separate stage.
    const result = await pipeline.search({ query: 'zebra', tier: 'L3' })

    assert.deepEqual(result.items.map((item) => item.id), [archived])
    assert.equal(embedder.calls.length, 1, 'the cold path and the fallback share one embedding')
    assert.equal(ftsCalls, 1, 'the cold path and the fallback share one L3 fts query')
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
    assert.equal(result.diagnostics.degraded, false)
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

test('pipeline applies the search scope filter to mirror candidates before fusion', async () => {
  const db = openDb(makeTempDir())
  try {
    const global = seedL3(db, 'zebra global note', HIGH_COSINE)
    const project = seedL3(db, 'zebra project note', AXIS_X, {
      scope: 'project',
      projectKey: 'project-b',
    })
    // The mirror holds both ids; only the SQL predicate of the L3 pool may decide
    // which of them can answer.
    const cold = fakeColdIndex('lancedb', {
      hits: [
        { id: project, score: 0.99 },
        { id: global, score: 0.9 },
      ],
    })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra', filter: { scopes: ['global'] } })

    assert.deepEqual(result.items.map((item) => item.id), [global])
    assert.deepEqual(result.diagnostics.revivedFromL3, [global])
    assert.ok(
      !result.diagnostics.revivedFromL3.includes(project),
      'another scope must never leak into the answer or be revived',
    )
    assert.equal(getMemory(db, project)?.hitCount, 0, 'the excluded row records no hit')
    assert.equal(getMemory(db, project)?.tier, 3, 'the excluded row is not revived')

    const scoped = await pipeline.search({
      query: 'zebra',
      filter: { scopes: ['project'], projectKey: 'project-b' },
    })
    assert.deepEqual(scoped.items.map((item) => item.id), [project])
  } finally {
    db.close()
  }
})

test('pipeline applies the kind and project filters to mirror candidates', async () => {
  const db = openDb(makeTempDir())
  try {
    const fact = seedL3(db, 'zebra fact note', AXIS_X)
    const decision = seedL3(db, 'zebra decision note', AXIS_X, {
      kind: 'decision',
      projectKey: 'project-b',
      scope: 'project',
    })
    const cold = fakeColdIndex('lancedb', {
      hits: [
        { id: decision, score: 0.99 },
        { id: fact, score: 0.98 },
      ],
    })
    const { pipeline } = makePipeline(db, cold)

    const byKind = await pipeline.search({ query: 'zebra', filter: { kind: 'fact' } })
    assert.deepEqual(byKind.items.map((item) => item.id), [fact])

    const byProject = await pipeline.search({
      query: 'zebra',
      filter: { projectKey: 'project-b', scopes: ['project'], kind: 'decision' },
    })
    assert.deepEqual(byProject.items.map((item) => item.id), [decision])

    const otherProject = await pipeline.search({
      query: 'zebra',
      filter: { projectKey: 'project-c', scopes: ['project'], kind: 'decision' },
    })
    assert.deepEqual(otherProject.items, [], 'a project filter excludes another project key')
    assert.equal(otherProject.diagnostics.l3HasRelevantSignal, false, 'the fts hit is filtered too')
  } finally {
    db.close()
  }
})

test('pipeline filters archived and promoted ids before the result limit', async () => {
  const db = openDb(makeTempDir())
  try {
    // The mirror ranks the archived row above the active one. A default
    // (active-only) search with limit 1 must still return the active row.
    const archived = seedL3(db, 'quiet archived note', AXIS_X, { status: 'archived' })
    const active = seedL3(db, 'quiet active note', HIGH_COSINE)
    const cold = fakeColdIndex('lancedb', {
      hits: [
        { id: archived, score: 0.99 },
        { id: active, score: 0.9 },
      ],
    })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra', limit: 1 })

    assert.deepEqual(result.items.map((item) => item.id), [active])
    assert.equal(result.items.length, 1, 'the archived row does not consume the quota')
    assert.equal(result.diagnostics.l3HasRelevantSignal, true)
    assert.ok(
      !result.diagnostics.reasons.includes('no-relevant-signal'),
      'a valid active match always explains itself',
    )
    assert.equal(getMemory(db, archived)?.hitCount, 0)

    const archivedSearch = await pipeline.search({
      query: 'zebra',
      filter: { status: 'archived' },
      limit: 1,
    })
    assert.deepEqual(archivedSearch.items.map((item) => item.id), [archived])
    assert.equal(archivedSearch.items[0].tier, 3)

    // A stale mirror can hold an id promoted to L2; it must not take the quota
    // either. The promoted row is off-axis so the L2 vector pool stays weak and
    // the L3 path is consulted.
    const promoted = seedL2(db, 'quiet promoted note', AXIS_Y)
    const coldWithPromoted = fakeColdIndex('lancedb', {
      hits: [
        { id: promoted, score: 0.99 },
        { id: active, score: 0.8 },
      ],
    })
    const { pipeline: promotedPipeline } = makePipeline(db, coldWithPromoted)
    const promotedSearch = await promotedPipeline.search({ query: 'zebra', limit: 1 })
    assert.deepEqual(promotedSearch.items.map((item) => item.id), [active])
  } finally {
    db.close()
  }
})

test('pipeline falls back when the mirror reports itself stale', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { stale: true, hits: [{ id: archived, score: 0.99 }] })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'fallback')
    assert.ok(result.diagnostics.reasons.includes('cold-stale'))
    assert.equal(result.diagnostics.degraded, true)
    assert.equal(cold.searchCalls, 0, 'a stale mirror must not answer')
    assert.deepEqual(result.items.map((item) => item.id), [archived], 'the SQLite L3 pool answers')
  } finally {
    db.close()
  }
})

test('pipeline falls back when the mirror reports itself unhealthy', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { ok: false, hits: [{ id: 'irrelevant', score: 1 }] })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'fallback')
    assert.ok(result.diagnostics.reasons.includes('cold-unhealthy'))
    assert.equal(result.diagnostics.degraded, true)
    assert.equal(cold.searchCalls, 0)
    assert.equal(result.diagnostics.l3HasRelevantSignal, true, 'the fallback scan still answers')
  } finally {
    db.close()
  }
})

test('pipeline treats a throwing health probe as an unhealthy mirror', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { healthError: new Error('native module crashed') })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'fallback')
    assert.ok(result.diagnostics.reasons.includes('cold-unhealthy'))
    assert.equal(result.diagnostics.degraded, true)
    assert.equal(cold.searchCalls, 0)
  } finally {
    db.close()
  }
})

test('pipeline falls back when the mirror signature or dimension no longer matches', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const wrongSignature = fakeColdIndex('lancedb', {
      signature: OTHER_SIGNATURE,
      hits: [{ id: archived, score: 0.99 }],
    })
    const bySignature = await makePipeline(db, wrongSignature).pipeline.search({ query: 'zebra' })
    assert.equal(bySignature.diagnostics.cold, 'fallback')
    assert.ok(bySignature.diagnostics.reasons.includes('cold-stale'))
    assert.equal(wrongSignature.searchCalls, 0)

    const wrongDimension = fakeColdIndex('lancedb', {
      dim: 8,
      hits: [{ id: archived, score: 0.99 }],
    })
    const byDimension = await makePipeline(db, wrongDimension).pipeline.search({ query: 'zebra' })
    assert.equal(byDimension.diagnostics.cold, 'fallback')
    assert.ok(byDimension.diagnostics.reasons.includes('cold-stale'))
    assert.equal(wrongDimension.searchCalls, 0)
  } finally {
    db.close()
  }
})

test('pipeline gates L3 on the exact stored cosine, never on the adapter score', async () => {
  const db = openDb(makeTempDir())
  try {
    // The stored vector is far below the absolute floor; a high adapter score is
    // meaningless and must not revive it.
    const weak = seedL3(db, 'quiet weak note', LOW_COSINE)
    const optimistic = fakeColdIndex('lancedb', { hits: [{ id: weak, score: 0.99 }] })
    const weakResult = await makePipeline(db, optimistic).pipeline.search({ query: 'zebra' })

    assert.deepEqual(weakResult.items, [])
    assert.equal(weakResult.diagnostics.l3HasRelevantSignal, false)
    assert.ok(weakResult.diagnostics.reasons.includes('no-relevant-signal'))
    assert.ok(weakResult.diagnostics.l3MaxVectorScore < 0.2)
    assert.equal(getMemory(db, weak)?.hitCount, 0, 'a weak exact match records no hit')

    // The reverse: a low adapter score hides a strong exact match.
    const strong = seedL3(db, 'quiet strong note', HIGH_COSINE)
    const pessimistic = fakeColdIndex('lancedb', { hits: [{ id: strong, score: 0.01 }] })
    const strongResult = await makePipeline(db, pessimistic).pipeline.search({ query: 'zebra' })

    assert.deepEqual(strongResult.items.map((item) => item.id), [strong])
    assert.equal(strongResult.diagnostics.l3HasRelevantSignal, true)
    assert.ok(Math.abs(strongResult.diagnostics.l3MaxVectorScore - 0.9) < 1e-6)
  } finally {
    db.close()
  }
})

test('pipeline reports an empty mirror separately and never as a fallback', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { entries: 0 })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'empty')
    assert.ok(result.diagnostics.reasons.includes('cold-empty'))
    assert.ok(!result.diagnostics.reasons.includes('cold-fallback'))
    assert.equal(result.diagnostics.degraded, false, 'pre-first-dream emptiness is normal')
    assert.deepEqual(result.items.map((item) => item.id), [archived], 'the SQLite pool still answers')
    assert.equal(cold.searchCalls, 0)
  } finally {
    db.close()
  }
})

test('pipeline does not report a mirror that holds entries but returns no ids as empty', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    // The persisted mirror holds entries, but this search answered no ids: that
    // is an anomaly, not the normal pre-first-dream empty state.
    const cold = fakeColdIndex('lancedb', { entries: 2, hits: [] })
    const { pipeline } = makePipeline(db, cold)

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.cold, 'fallback')
    assert.ok(result.diagnostics.reasons.includes('cold-search-empty'))
    assert.ok(!result.diagnostics.reasons.includes('cold-empty'))
    assert.equal(result.diagnostics.degraded, true, 'an empty answer from a populated mirror degrades')
    assert.deepEqual(result.items.map((item) => item.id), [archived], 'the SQLite pool answers')
  } finally {
    db.close()
  }
})

test('pipeline caches the mirror health briefly instead of probing on every search', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const cold = fakeColdIndex('lancedb', { hits: [{ id: 'missing', score: 0.5 }] })
    const { pipeline } = makePipeline(db, cold, { coldHealthTtlMs: 5000 })

    await pipeline.search({ query: 'zebra' })
    await pipeline.search({ query: 'zebra' })

    assert.equal(cold.healthCalls, 1, 'the health probe is cached across searches')
  } finally {
    db.close()
  }
})

test('a dream sync invalidates the cached mirror health', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const options: FakeColdOptions = { hits: [{ id: archived, score: 0.9 }] }
    const cold = fakeColdIndex('lancedb', options)
    const { pipeline } = makePipeline(db, cold, { coldHealthTtlMs: 5000 })

    const first = await pipeline.search({ query: 'zebra' })
    assert.equal(first.diagnostics.cold, 'lancedb', 'the healthy mirror answers')
    assert.equal(cold.healthCalls, 1)
    assert.equal(cold.searchCalls, 1)

    // The dream sync leaves the mirror stale and bumps its write generation. A
    // healthy cache from before that sync must not keep serving it for 5 s.
    options.stale = true
    await cold.sync([entry(archived, 1)], { replace: true, signature: SIGNATURE, dim: 4 })
    const second = await pipeline.search({ query: 'zebra' })

    assert.equal(second.diagnostics.cold, 'fallback')
    assert.ok(second.diagnostics.reasons.includes('cold-stale'))
    assert.equal(second.diagnostics.degraded, true)
    assert.equal(cold.healthCalls, 2, 'the changed generation forces a fresh probe')
    assert.equal(cold.searchCalls, 1, 'the stale mirror is never served from the cached state')
    assert.deepEqual(second.items.map((item) => item.id), [archived], 'the SQLite pool answers')
  } finally {
    db.close()
  }
})

test('mechanical dream syncs the lancedb cold index and reports its state', async () => {
  const db = openDb(makeTempDir())
  try {
    const archived = seedL3(db, 'zebra archived alpha', AXIS_X)
    const index = fakeColdIndex('lancedb')

    const stats = await runMechanical(db, {
      tiers: TIERS,
      dream: DREAM,
      now: NOW,
      coldIndex: index,
      coldSignature: () => SIGNATURE,
    })

    assert.equal(index.syncCalls, 1)
    assert.deepEqual(stats.cold, { kind: 'lancedb', entries: 1, stale: false })
    assert.deepEqual(stats.warnings, [])
    assert.equal((await index.health()).entries, 1)
    assert.deepEqual(
      index.lastSync.map((entry) => entry.id),
      [archived],
    )
    assert.deepEqual(index.lastSyncOptions, {
      replace: true,
      signature: SIGNATURE,
      dim: 4,
      stale: false,
    })
  } finally {
    db.close()
  }
})

test('mechanical dream skips the redundant brute-force mirror', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const index = fakeColdIndex('bruteforce')

    const stats = await runMechanical(db, {
      tiers: TIERS,
      dream: DREAM,
      now: NOW,
      coldIndex: index,
      coldSignature: () => SIGNATURE,
    })

    assert.equal(index.syncCalls, 0, 'retrieval never serves a brute mirror, so it is not synced')
    assert.deepEqual(stats.cold, { kind: 'bruteforce', entries: 0, stale: false })
    assert.deepEqual(stats.warnings, [])
  } finally {
    db.close()
  }
})

test('mechanical dream with maxEntries 0 does not sync and treats the mirror as disabled', async () => {
  const db = openDb(makeTempDir())
  try {
    seedL3(db, 'zebra archived alpha', AXIS_X)
    const index = fakeColdIndex('lancedb')

    const stats = await runMechanical(db, {
      tiers: TIERS,
      dream: DREAM,
      now: NOW,
      coldIndex: index,
      coldSignature: () => SIGNATURE,
      coldLimit: 0,
    })

    assert.equal(index.syncCalls, 0, 'a zero cap means no sync, not the default 50000')
    assert.deepEqual(stats.cold, { kind: 'lancedb', entries: 0, stale: false })
    assert.deepEqual(stats.warnings, [])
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
  assert.equal(health.dim, 4)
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
      dim: 4,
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
      dim: null,
      stale: false,
    })
  } finally {
    db.close()
  }
})

test('remote health never surfaces a native error message or path', async () => {
  const dir = makeTempDir()
  const db = openDb(dir)
  try {
    const broken = fakeColdIndex('lancedb', {
      healthError: new Error('failed to open C:\\Users\\secret\\cold-index\\data.lance'),
    })
    const remote = createMemoryRemote(new Context(), {
      db,
      config: Config({ dataDir: dir }),
      vaultStatus: () => ({ enabled: false, initialized: false, unlocked: false }),
      coldIndex: broken,
    })
    const health = await remote.health()
    assert.equal(health.cold.ok, false)
    assert.equal(health.cold.stale, true)
    assert.equal(health.cold.kind, 'lancedb')
    assert.doesNotMatch(String(health.cold.error), /secret|Users|lancedb|C:\\/i)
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
    maxEntries: 20000,
  })
})
