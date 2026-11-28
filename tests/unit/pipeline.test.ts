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

/** Signature of a model the fixture index was not built for. */
const OTHER_SIGNATURE = 'openai-compatible|stale-model|8'

const AXIS_X = [1, 0, 0, 0, 0, 0, 0, 0]
const MIXED = [0.6, 0.8, 0, 0, 0, 0, 0, 0]
const AXIS_Y = [0, 1, 0, 0, 0, 0, 0, 0]

/** Cosine 0.05 with {@link AXIS_X}: below `retrieval.minVectorSimilarity`. */
const LOW_COSINE = [0.05, Math.sqrt(1 - 0.05 ** 2), 0, 0, 0, 0, 0, 0]

/** Milliseconds in one day. */
const DAY_MS = 86_400_000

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
    db.prepare('UPDATE memories SET tier = ?, pool = ? WHERE id = ?').run(
      tier,
      tier === 3 ? 'cold' : 'active',
      id,
    )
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

/** Fail when two floating point values are not within rounding distance. */
function assertClose(actual: number, expected: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    message ?? `expected ${expected}, received ${actual}`,
  )
}

/** Backdate one memory so decay has a real age to work with. */
function setUpdatedAt(db: DatabaseSync, id: string, updatedAt: number): void {
  db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(updatedAt, id)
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
    assert.equal(Object.hasOwn(result.items[0], 'provenance'), false)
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
    assertClose(result.diagnostics.maxVectorScore, 1, 'the raw cosine evidence is exposed')
    assert.equal(result.diagnostics.l3Consulted, false, 'L2 answered, so L3 was not searched')
    assert.equal(result.diagnostics.l3HasRelevantSignal, false)
    assert.equal(result.diagnostics.l3MaxVectorScore, 0)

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
    assert.equal(result.diagnostics.l3Consulted, true)
    assert.equal(result.diagnostics.l3HasRelevantSignal, true, 'the exact fts match is the L3 signal')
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
    assertClose(result.diagnostics.maxVectorScore, 1)
    assert.equal(result.diagnostics.l3Consulted, false)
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

test('search honours the caller limit and scores kind-filtered candidate pools', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    // The decision wins both unfiltered pools (two query tokens, matching
    // vector); the fact only matches the "react" token. Inside `kind: 'fact'`
    // both pools are filtered in SQL, so the fact is normalized within its own
    // pool instead of inheriting a score measured against the decision.
    const fact = seedMemory(db, index, {
      l0: 'react fact',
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
    assert.deepEqual(ids(factsOnly.items), [fact], 'the filtered pools contain only the fact')
    assert.equal(
      factsOnly.diagnostics.hasRelevantSignal,
      true,
      'the fact is a real FTS hit inside the filtered pool',
    )
    assert.ok(!ids(factsOnly.items).includes(decision))
  } finally {
    db.close()
  }
})

test('L3: a cold memory is not decayed and is judged by its absolute signal', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l3 = seedMemory(db, index, { l0: 'zebra archived fact', tier: 3 })
    setUpdatedAt(db, l3, NOW - 90 * DAY_MS)
    const pipeline = makePipeline(db, index, { config: { threshold: 0.35 } })

    const result = await pipeline.search({ query: 'zebra' })

    assert.deepEqual(ids(result.items), [l3], 'the 90-day-old exact match is still revived')
    assert.equal(result.items[0].tier, 3)
    assertClose(result.items[0].score, 1, 'L3 is not decayed: the normalized fusion score is kept')
    assert.equal(result.diagnostics.tier, 'L3')
    assert.equal(result.diagnostics.l3Fallback, true)
    assert.equal(result.diagnostics.l3Consulted, true)
    assert.equal(result.diagnostics.l3HasRelevantSignal, true)
    assert.deepEqual(result.diagnostics.revivedFromL3, [l3])
    assert.deepEqual(hitCounts(db, l3), { rows: 1, kind: 'tool' })
    assert.equal(getMemory(db, l3)!.hitCount, 1)
  } finally {
    db.close()
  }
})

test('L3: no absolute signal returns nothing, records no hit and marks no revival', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l3 = seedMemory(db, index, {
      l0: 'ordinary archived note',
      tier: 3,
      vector: AXIS_X,
    })
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(LOW_COSINE),
      config: { threshold: 0.35 },
    })

    const result = await pipeline.search({ query: 'gibberish' })

    assert.deepEqual(result.items, [], 'L3 without an absolute signal must not answer')
    assert.equal(result.diagnostics.tier, 'L3')
    assert.equal(result.diagnostics.l3Consulted, true)
    assert.equal(result.diagnostics.l3HasRelevantSignal, false)
    assert.ok(
      Math.abs(result.diagnostics.l3MaxVectorScore - 0.05) < 1e-5,
      `L3 must report its own raw cosine, got ${result.diagnostics.l3MaxVectorScore}`,
    )
    assert.equal(result.diagnostics.hasRelevantSignal, false)
    assert.ok(
      result.diagnostics.reasons.includes('no-relevant-signal'),
      'an unsignalled L3 answer explains itself',
    )
    assert.deepEqual(result.diagnostics.revivedFromL3, [])
    assert.equal(hitCounts(db, l3).rows, 0, 'an unsignalled L3 candidate is not a hit')
    assert.equal(getMemory(db, l3)!.hitCount, 0)
  } finally {
    db.close()
  }
})

test('L3: a raw cosine at the absolute floor is enough to revive a cold memory', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l3 = seedMemory(db, index, {
      l0: 'ordinary archived note',
      tier: 3,
      vector: MIXED,
    })
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0.99 },
    })

    const result = await pipeline.search({ query: 'gibberish' })

    assert.deepEqual(ids(result.items), [l3], 'cosine 0.6 clears the absolute L3 floor')
    assert.equal(result.diagnostics.l3HasRelevantSignal, true, 'the vector path is an L3 signal')
    assert.ok(
      Math.abs(result.diagnostics.l3MaxVectorScore - 0.6) < 1e-5,
      'the raw cosine, not the normalized fusion score, gates L3',
    )
    assertClose(result.items[0].score, 1, 'L3 is not decayed and not judged by the 0.99 threshold')
    assert.deepEqual(result.diagnostics.revivedFromL3, [l3])
    assert.deepEqual(hitCounts(db, l3), { rows: 1, kind: 'tool' })
  } finally {
    db.close()
  }
})

test('L2: the relevance threshold is applied before decay', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l2 = seedMemory(db, index, { l0: 'zebra alpha archive', vector: AXIS_X })
    setUpdatedAt(db, l2, NOW - 45 * DAY_MS)
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0.35 },
    })

    const result = await pipeline.search({ query: 'zebra alpha' })

    assert.deepEqual(ids(result.items), [l2], 'a 45-day-old exact match stays above the threshold')
    assert.equal(result.diagnostics.l3Fallback, false)
    assert.equal(result.diagnostics.tier, 'L2')
    assertClose(
      result.items[0].score,
      0.9 * 0.5 ** 1.5,
      'decay only rescales the returned score, it does not decide relevance',
    )
  } finally {
    db.close()
  }
})

test('kind is filtered in the candidate pools, so the R8 signal can reach L3', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const weakFact = seedMemory(db, index, {
      l0: 'unrelated fact',
      vector: AXIS_Y,
      kind: 'fact',
    })
    // The decision wins both pools, but `kind:'fact'` must remove it from both
    // pools *before* the absolute signal is measured.
    seedMemory(db, index, { l0: 'zebra decision', vector: AXIS_X, kind: 'decision' })
    const l3Fact = seedMemory(db, index, {
      l0: 'zebra archived fact',
      tier: 3,
      kind: 'fact',
    })
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0.35 },
    })

    const result = await pipeline.search({ query: 'zebra', filter: { kind: 'fact' } })

    assert.deepEqual(ids(result.items), [l3Fact], 'the L3 fact answers instead of the weak L2 fact')
    assert.equal(result.items[0].tier, 3)
    assert.equal(result.diagnostics.l3Fallback, true)
    assert.equal(
      result.diagnostics.hasRelevantSignal,
      false,
      'L2 signal counts only fact candidates: the decision is filtered out',
    )
    assert.equal(result.diagnostics.l3Consulted, true)
    assert.equal(result.diagnostics.l3HasRelevantSignal, true)
    assert.deepEqual(result.diagnostics.revivedFromL3, [l3Fact])
    assert.deepEqual(hitCounts(db, l3Fact), { rows: 1, kind: 'tool' })
    assert.equal(hitCounts(db, weakFact).rows, 0, 'the weak L2 fact is never returned or hit')
  } finally {
    db.close()
  }
})

test('MMR runs over the full candidate set before the threshold and limit', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const first = seedMemory(db, index, { l0: 'zebra alpha', vector: AXIS_X })
    const second = seedMemory(db, index, { l0: 'zebra beta', vector: AXIS_X })
    const third = seedMemory(db, index, { l0: 'gamma unrelated', vector: AXIS_Y })
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0.35, mmrLambda: 0.1 },
    })

    const result = await pipeline.search({ query: 'zebra alpha', limit: 2 })

    // The duplicate pair can tie exactly after fusion, and their UUID v7 ids do
    // not follow creation order when both rows land in the same millisecond, so
    // MMR's id tie-break — not insertion order — owns the order. The threshold
    // semantics this test guards are about the returned set.
    assert.deepEqual(
      ids(result.items).slice().sort(),
      [first, second].sort(),
      'the threshold keeps the relevant duplicate instead of the diverse low scorer',
    )

    const again = await pipeline.search({ query: 'zebra alpha', limit: 2 })
    assert.deepEqual(
      ids(again.items),
      ids(result.items),
      'equal candidates rank deterministically: MMR breaks value ties by id ascending',
    )
  } finally {
    db.close()
  }
})

test('decayHalfLifeDays 0 means no decay instead of falling back to 30 days', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l2 = seedMemory(db, index, { l0: 'zebra alpha archive', vector: AXIS_X })
    setUpdatedAt(db, l2, NOW - 90 * DAY_MS)
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { decayHalfLifeDays: 0, threshold: 0 },
    })

    const result = await pipeline.search({ query: 'zebra alpha' })

    assert.deepEqual(ids(result.items), [l2])
    assertClose(result.items[0].score, 0.9, 'recency is 1, so only the importance factor remains')
  } finally {
    db.close()
  }
})

test('MMR ignores stored vectors from another embedding model', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const first = seedMemory(db, index, { l0: 'zebra alpha', vector: AXIS_X })
    const duplicate = seedMemory(db, index, { l0: 'zebra alpha beta', vector: AXIS_X })
    const stale = seedMemory(db, index, { l0: 'zebra gamma' })
    index.upsert(db, stale, Float32Array.from(AXIS_X), OTHER_SIGNATURE)
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0, mmrLambda: 0.1 },
    })

    const result = await pipeline.search({ query: 'zebra alpha' })

    assert.deepEqual(
      ids(result.items),
      [first, stale, duplicate],
      'a stale-model vector must not count as redundancy against the active model',
    )
  } finally {
    db.close()
  }
})

test('a failed hit write degrades the result instead of losing the computed answer', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const alpha = seedMemory(db, index, { l0: 'react alpha notes', vector: AXIS_X })
    // Make the hit insert fail exactly like a locked/corrupt hit table would.
    db.exec(
      `CREATE TRIGGER fail_pipeline_hit_insert BEFORE INSERT ON memory_hits
       BEGIN SELECT RAISE(ABORT, 'hit storage unavailable'); END`,
    )
    const pipeline = makePipeline(db, index, { embedder: embedderFor(AXIS_X) })

    const result = await pipeline.search({ query: 'react alpha' })

    assert.deepEqual(ids(result.items), [alpha], 'the computed answer is still returned')
    assert.equal(result.diagnostics.degraded, true)
    assert.ok(
      result.diagnostics.reasons.includes('hit-recording-failed'),
      `the degradation is named: ${result.diagnostics.reasons.join(', ')}`,
    )
    assert.equal(getMemory(db, alpha)!.hitCount, 0, 'the failed counter update was rolled back')

    // The pipeline keeps working once the store recovers.
    db.exec('DROP TRIGGER fail_pipeline_hit_insert')
    const recovered = await pipeline.search({ query: 'react alpha' })
    assert.deepEqual(ids(recovered.items), [alpha])
    assert.equal(recovered.diagnostics.degraded, false)
    assert.equal(getMemory(db, alpha)!.hitCount, 1)
  } finally {
    db.close()
  }
})

test('the hit dedupe window follows tiers.hitDedupWindowMinutes', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const l2 = seedMemory(db, index, { l0: 'zebra alpha', vector: AXIS_X })
    let now = NOW
    const pipeline = makePipeline(db, index, {
      embedder: embedderFor(AXIS_X),
      config: { threshold: 0, hitDedupWindowMinutes: 1 },
      now: () => now,
    })

    await pipeline.search({ query: 'zebra' })
    assert.equal(getMemory(db, l2)!.hitCount, 1)

    now += 2 * 60_000
    await pipeline.search({ query: 'zebra' })

    assert.equal(
      getMemory(db, l2)!.hitCount,
      2,
      '2 minutes later is outside the configured 1 minute window',
    )
  } finally {
    db.close()
  }
})

test('project_index rows are excluded from ordinary search unless the kind is requested', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const note = seedMemory(db, index, { l0: 'zebra launch note', vector: AXIS_X })
    const pointer = seedMemory(db, index, {
      l0: 'docs/zebra.md — zebra guide',
      kind: 'project_index',
      vector: AXIS_X,
    })
    const pipeline = makePipeline(db, index, { embedder: embedderFor(AXIS_X) })

    const ordinary = await pipeline.search({ query: 'zebra' })
    assert.deepEqual(ids(ordinary.items), [note], 'the project pointer is not a default result')

    const explicit = await pipeline.search({ query: 'zebra', filter: { kind: 'project_index' } })
    assert.deepEqual(ids(explicit.items), [pointer], 'an explicit kind filter still finds it')
    assert.equal(getMemory(db, pointer)!.hitCount, 1)
  } finally {
    db.close()
  }
})

test('search returns evidence id and a bounded snippet without full evidence', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const id = saveMemory(db, {
      scope: 'global', kind: 'decision', l0: 'Use journald', l1: 'logging decision', basis: 'user',
      l2: `${'prefix '.repeat(40)}original journald quotation${' suffix'.repeat(40)}`,
      provenance: {
        evidenceId: 'EVD-1',
        decisionId: 'DEC-1',
        grounding: 'original journald quotation',
        evidenceHistory: [{ grounding: 'HISTORY-QUOTE-DO-NOT-RETURN', sessionId: 'private-session' }],
      },
    })
    const result = await makePipeline(db, index).search({ query: 'journald' })
    const item = result.items.find((entry) => entry.id === id)!
    assert.equal(item.evidenceId, 'EVD-1')
    assert.equal(item.decisionId, 'DEC-1')
    assert.equal(item.evidenceMatch, 'evidence')
    assert.match(item.evidenceSnippet!, /journald/)
    assert.ok(item.evidenceSnippet!.length <= 180)
    assert.equal((item as any).l2, undefined)
    assert.equal(Object.hasOwn(item, 'provenance'), false)
    assert.doesNotMatch(JSON.stringify(item), /HISTORY-QUOTE-DO-NOT-RETURN|private-session/)

    const summaryMatch = (await makePipeline(db, index).search({ query: 'Use' })).items[0]!
    assert.equal(summaryMatch.evidenceMatch, 'summary')
    assert.equal(Object.hasOwn(summaryMatch, 'provenance'), false)
    assert.doesNotMatch(JSON.stringify(summaryMatch), /original journald quotation|HISTORY-QUOTE-DO-NOT-RETURN/)
  } finally { db.close() }
})

test('pipeline enforces an actor policy after candidate retrieval', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const allowed = seedMemory(db, index, { l0: 'scope token', scope: 'project', projectKey: 'e:/allowed' })
    seedMemory(db, index, { l0: 'scope token', scope: 'project', projectKey: 'e:/other' })
    const policy = {
      actor: 'model' as const, scopes: ['project' as const], writeScopes: ['project' as const], projectKeys: ['e:/allowed'],
      visibilities: ['project', 'shared'], allowDelete: false, allowUpdate: false,
      allowImport: false, allowExport: false, restricted: true,
    }
    const result = await makePipeline(db, index).search({ query: 'token', accessPolicy: policy })
    assert.deepEqual(ids(result.items), [allowed])
  } finally { db.close() }
})
