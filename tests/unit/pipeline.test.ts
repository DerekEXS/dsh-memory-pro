import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { EmbeddingError, type Embedder } from '../../src/model/embedding.ts'
import type { Reranker } from '../../src/model/rerank.ts'
import {
  createPipeline,
  type PipelineConfig,
  type SearchItem,
} from '../../src/retrieval/pipeline.ts'
import { createBruteForceIndex, type VectorIndex } from '../../src/retrieval/vectors.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'
import { getMemory, saveMemory, type MemoryKind, type MemoryScope } from '../../src/store/memories.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-pipeline-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** The index signature expects this trailing dimension, so vectors are 8-d. */
const SIGNATURE = 'openai-compatible|test-embedding|8'

const AXIS_X = [1, 0, 0, 0, 0, 0, 0, 0]
const MIXED = [0.6, 0.8, 0, 0, 0, 0, 0, 0]
const AXIS_Y = [0, 1, 0, 0, 0, 0, 0, 0]

/** Clock shared by the fake providers and the pipeline. */
const NOW = Date.now()

const BASE_CONFIG: PipelineConfig = {
  threshold: 0,
  topK: 20,
  candidateLimit: 50,
  decayHalfLifeDays: 30,
  importanceWeight: 0.2,
  mmrLambda: 0.7,
  minVectorSimilarity: 0.2,
  blendWeight: 0.6,
}

/** A fixed-vector stand-in for the query embedder; no network is touched. */
function embedderFor(vector: number[]): Embedder {
  return {
    signature: SIGNATURE,
    async embed(texts) {
      return { vectors: texts.map(() => [...vector]), model: 'fake-embedder', dim: vector.length }
    },
    async embedOne() {
      return [...vector]
    },
  }
}

function failingEmbedder(): Embedder {
  const fail = async (): Promise<never> => {
    throw new EmbeddingError('http', 'embedding request failed: provider returned 500')
  }
  return { signature: SIGNATURE, embed: fail, embedOne: fail }
}

function failingReranker(): Reranker {
  return {
    async rerank() {
      throw new Error('rerank provider unavailable')
    },
  }
}

interface SeedInput {
  l0: string
  l1?: string
  tier?: number
  vector?: number[]
  scope?: MemoryScope
  kind?: MemoryKind
  projectKey?: string
}

function seedMemory(db: DatabaseSync, index: VectorIndex, input: SeedInput): string {
  const id = saveMemory(db, {
    scope: input.scope ?? 'global',
    kind: input.kind ?? 'fact',
    l0: input.l0,
    l1: input.l1 ?? `${input.l0} details`,
    ...(input.projectKey === undefined ? {} : { projectKey: input.projectKey }),
  })
  const tier = input.tier ?? 2
  if (tier !== 2) {
    db.prepare('UPDATE memories SET tier = ? WHERE id = ?').run(tier, id)
  }
  if (input.vector !== undefined) index.upsert(db, id, Float32Array.from(input.vector))
  return id
}

interface PipelineOverrides {
  embedder?: Embedder | null
  reranker?: Reranker | null
  config?: Partial<PipelineConfig>
  now?: () => number
}

function makePipeline(db: DatabaseSync, index: VectorIndex, overrides: PipelineOverrides = {}) {
  return createPipeline(
    {
      db,
      embedder: overrides.embedder ?? null,
      vectorIndex: index,
      reranker: overrides.reranker ?? null,
      searchFts,
      now: overrides.now ?? (() => NOW),
    },
    { ...BASE_CONFIG, ...overrides.config },
  )
}

function ids(items: SearchItem[]): string[] {
  return items.map((item) => item.id)
}

function hitCounts(db: DatabaseSync, id: string): { rows: number; kind: string | null } {
  const rows = db.prepare('SELECT COUNT(*) AS total FROM memory_hits WHERE memory_id = ?').get(id)!
  const last = db
    .prepare('SELECT kind FROM memory_hits WHERE memory_id = ? ORDER BY at DESC, id DESC LIMIT 1')
    .get(id)
  return {
    rows: typeof rows.total === 'number' ? rows.total : Number(rows.total ?? 0),
    kind: typeof last?.kind === 'string' ? last.kind : null,
  }
}

test('search ranks relevant L2 memories, returns their metadata and records tool hits', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const alpha = seedMemory(db, index, { l0: 'react alpha notes', vector: AXIS_X })
    const beta = seedMemory(db, index, { l0: 'react beta notes', vector: MIXED })
    const gamma = seedMemory(db, index, { l0: 'gamma unrelated', vector: AXIS_Y })
    const pipeline = makePipeline(db, index, { embedder: embedderFor(AXIS_X) })

    const result = await pipeline.search({ query: 'react alpha' })

    assert.deepEqual(
      result.items.map((item) => item.id),
      [alpha, beta, gamma],
      'fused relevance survives decay and MMR selection',
    )
    assert.equal(result.items[0].l0, 'react alpha notes')
    assert.equal(result.items[0].l1, 'react alpha notes details')
    assert.equal(result.items[0].tier, 2)
    assert.equal(result.items[0].provenance, null)
    for (let index = 1; index < result.items.length; index += 1) {
      assert.ok(
        result.items[index - 1].score >= result.items[index].score,
        'results are ordered by score descending',
      )
    }
    assert.equal(result.diagnostics.tier, 'L2')
    assert.equal(result.diagnostics.l3Fallback, false)
    assert.equal(result.diagnostics.hasRelevantSignal, true, 'FTS found matches, so L2 is relevant')
    assert.equal(result.diagnostics.degraded, false)
    assert.deepEqual(result.diagnostics.reasons, [])
    assert.deepEqual(result.diagnostics.revivedFromL3, [])

    assert.deepEqual(ids(result.items).map((id) => hitCounts(db, id)), [
      { rows: 1, kind: 'tool' },
      { rows: 1, kind: 'tool' },
      { rows: 1, kind: 'tool' },
    ])
    assert.equal(getMemory(db, alpha)!.hitCount, 1)
    assert.equal(getMemory(db, alpha)!.lastHitAt, NOW)

    const repeated = await pipeline.search({ query: 'react alpha' })
    assert.equal(
      getMemory(db, alpha)!.hitCount,
      1,
      'a second search inside the 30 minute window is deduplicated',
    )
    assert.equal(hitCounts(db, alpha).rows, 1)
    assert.deepEqual(ids(repeated.items), [alpha, beta, gamma])
  } finally {
    db.close()
  }
})

test('search degrades to fts results when the embedding provider fails', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const alpha = seedMemory(db, index, { l0: 'react notes' })
    const other = seedMemory(db, index, { l0: 'unrelated notes' })
    const pipeline = makePipeline(db, index, { embedder: failingEmbedder() })

    const result = await pipeline.search({ query: 'react' })

    assert.deepEqual(ids(result.items), [alpha])
    assert.equal(getMemory(db, other)!.hitCount, 0)
    assert.equal(result.diagnostics.degraded, true)
    assert.ok(
      result.diagnostics.reasons.some((reason) => /embedding/i.test(reason)),
      'the degradation must name the embedding failure',
    )
    assert.equal(result.diagnostics.hasRelevantSignal, true, 'the fts hit is still a signal')
    assert.equal(result.diagnostics.l3Fallback, false)
    assert.equal(hitCounts(db, alpha).kind, 'tool')
  } finally {
    db.close()
  }
})

test('search degrades when reranking fails but still returns the fused results', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const alpha = seedMemory(db, index, { l0: 'react alpha notes', vector: AXIS_X })
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      reranker: failingReranker(),
    })

    const result = await pipeline.search({ query: 'react alpha' })

    assert.equal(result.items[0].id, alpha)
    assert.equal(result.diagnostics.degraded, true)
    assert.ok(
      result.diagnostics.reasons.some((reason) => /rerank/i.test(reason)),
      'the fallback reason names the rerank failure',
    )
  } finally {
    db.close()
  }
})

test('R8: a weak absolute signal triggers an L3 search and revives its hits', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l2 = seedMemory(db, index, { l0: 'ordinary practical note', vector: AXIS_Y })
    const l3 = seedMemory(db, index, {
      l0: 'zebra archival note',
      tier: 3,
      vector: AXIS_Y,
    })
    const pipeline = makePipeline(db, index, { embedder: embedderFor(AXIS_X) })

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(
      result.diagnostics.hasRelevantSignal,
      false,
      'no fts hit and a 0 cosine are below retrieval.minVectorSimilarity',
    )
    assert.equal(result.diagnostics.l3Fallback, true)
    assert.equal(result.diagnostics.tier, 'L3')
    assert.deepEqual(result.diagnostics.revivedFromL3, [l3])
    assert.deepEqual(ids(result.items), [l3], 'the L3 match answers the query')
    assert.deepEqual(hitCounts(db, l3), { rows: 1, kind: 'tool' })
    assert.equal(hitCounts(db, l2).rows, 0, 'a superseded L2 candidate is not a hit')
    assert.equal(getMemory(db, l2)!.hitCount, 0)
  } finally {
    db.close()
  }
})

test('R8: a vector cosine above minVectorSimilarity keeps the L2 answer', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l2 = seedMemory(db, index, { l0: 'ordinary practical note', vector: AXIS_X })
    const l3 = seedMemory(db, index, { l0: 'zebra archival note', tier: 3, vector: AXIS_Y })
    const pipeline = makePipeline(db, index, { embedder: embedderFor(AXIS_X) })

    const result = await pipeline.search({ query: 'zebra' })

    assert.equal(result.diagnostics.hasRelevantSignal, true)
    assert.equal(result.diagnostics.l3Fallback, false)
    assert.equal(result.diagnostics.tier, 'L2')
    assert.deepEqual(result.diagnostics.revivedFromL3, [])
    assert.deepEqual(ids(result.items), [l2])
    assert.equal(hitCounts(db, l3).rows, 0, 'L3 is not searched when L2 has a signal')
  } finally {
    db.close()
  }
})

test('search narrows to one explicit tier without crossing the fallback', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l2 = seedMemory(db, index, { l0: 'ordinary practical note', vector: AXIS_Y })
    const l3 = seedMemory(db, index, { l0: 'zebra archival note', tier: 3, vector: AXIS_Y })
    const pipeline = makePipeline(db, index, { embedder: embedderFor(AXIS_X) })

    const onlyL2 = await pipeline.search({ query: 'zebra', tier: 'L2' })
    assert.equal(onlyL2.diagnostics.l3Fallback, false)
    assert.deepEqual(ids(onlyL2.items), [l2], 'an explicit L2 search never falls through')

    const onlyL3 = await pipeline.search({ query: 'zebra', tier: 'L3' })
    assert.equal(onlyL3.diagnostics.tier, 'L3')
    assert.equal(onlyL3.diagnostics.l3Fallback, false)
    assert.deepEqual(onlyL3.diagnostics.revivedFromL3, [])

    assert.deepEqual(ids(onlyL3.items), [l3])
  } finally {
    db.close()
  }
})

test('search honours the caller limit and filters by kind', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    // The decision wins both pools (two query tokens, matching vector), so the
    // fact is only a zero-cosine vector candidate and carries the normalized
    // minimum. Inside `kind: 'fact'` the subset must be renormalized or the
    // threshold would drop it entirely.
    const fact = seedMemory(db, index, {
      l0: 'unrelated fact',
      vector: AXIS_Y,
      kind: 'fact',
    })
    const decision = seedMemory(db, index, {
      l0: 'react alpha decision',
      vector: AXIS_X,
      kind: 'decision',
    })
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0.35 },
    })

    const all = await pipeline.search({ query: 'react alpha' })
    assert.equal(all.items[0].id, decision, 'the decision is the overall best match')

    const limited = await pipeline.search({ query: 'react alpha', limit: 1 })
    assert.deepEqual(ids(limited.items), [decision], 'the limit keeps the best match')

    const factsOnly = await pipeline.search({ query: 'react alpha', filter: { kind: 'fact' } })
    assert.deepEqual(ids(factsOnly.items), [fact], 'the lone kind survivor becomes the best match')
    assert.ok(!ids(factsOnly.items).includes(decision))
  } finally {
    db.close()
  }
})
