import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { EmbeddingError } from '../../src/model/embedding.ts'
import {
  createHybridRetriever,
  type HybridDeps,
  type HybridOptions,
} from '../../src/retrieval/hybrid.ts'
import { fuseRrf, isRelevant, normalizeScores, type RrfList } from '../../src/retrieval/rrf.ts'
import { createBruteForceIndex, type VectorIndex } from '../../src/retrieval/vectors.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'
import { saveMemory } from '../../src/store/memories.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-hybrid-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** Signature the fixture index expects; the trailing segment carries the size. */
const SIGNATURE = 'openai-compatible|test-embedding|8'

const AXIS_X = [1, 0, 0, 0, 0, 0, 0, 0]
const MIXED = [0.6, 0.8, 0, 0, 0, 0, 0, 0]
const AXIS_Y = [0, 1, 0, 0, 0, 0, 0, 0]

/** Never meant to reach diagnostics; guards the "no credentials in reasons" rule. */
const SECRET = 'sk-test-secret-must-not-leak'

/** Fail when two floating point values are not within rounding distance. */
function assertClose(actual: number, expected: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) < 1e-12,
    message ?? `expected ${expected}, received ${actual}`,
  )
}

function makeMemory(db: DatabaseSync, l0: string, l1: string): string {
  return saveMemory(db, { scope: 'global', kind: 'fact', l0, l1 })
}

interface EmbedCall {
  text: string
  inputType: string | undefined
}

/** A deterministic stand-in for the embedding provider; no network is touched. */
function fakeEmbedder(
  vector: number[] = AXIS_X,
  calls: EmbedCall[] = [],
): NonNullable<HybridDeps['embedder']> {
  return {
    async embedOne(text, opts) {
      calls.push({ text, inputType: opts?.inputType })
      return [...vector]
    },
  }
}

interface RetrieverOverrides {
  embedder?: HybridDeps['embedder']
  threshold?: number
  options?: HybridOptions
}

/** Build a retriever over real SQLite with a real brute-force index. */
function makeRetriever(
  db: DatabaseSync,
  vectorIndex: VectorIndex,
  overrides: RetrieverOverrides = {},
): ReturnType<typeof createHybridRetriever> {
  return createHybridRetriever({
    db,
    searchFts,
    vectorIndex,
    embedder: fakeEmbedder(),
    options: { limit: 20 },
    threshold: 0.35,
    ...overrides,
  })
}

interface SeededStore {
  alpha: string
  beta: string
  gamma: string
}

/**
 * Three memories whose FTS and vector rankings partly agree: alpha matches both
 * query tokens, beta only "react", gamma matches nothing in FTS but is a vector
 * candidate scored 0. The vectors form a 1 / 0.6 / 0 cosine ladder.
 */
function seedStore(db: DatabaseSync, index: VectorIndex): SeededStore {
  const alpha = makeMemory(db, 'alpha react notes', 'alpha react details')
  const beta = makeMemory(db, 'beta react notes', 'beta details')
  const gamma = makeMemory(db, 'gamma unrelated', 'gamma details')
  index.upsert(db, alpha, Float32Array.from(AXIS_X))
  index.upsert(db, beta, Float32Array.from(MIXED))
  index.upsert(db, gamma, Float32Array.from(AXIS_Y))
  return { alpha, beta, gamma }
}

test('fuseRrf sums 1/(k+rank) per list and orders by fused score', () => {
  const lists: RrfList[] = [
    {
      source: 'fts',
      items: [
        { id: 'a', score: 0.9 },
        { id: 'b', score: 0.5 },
      ],
    },
    {
      source: 'vector',
      items: [
        { id: 'b', score: 0.8 },
        { id: 'c', score: 0.2 },
      ],
    },
  ]

  const fused = fuseRrf(lists)

  assert.deepEqual(
    fused.map((row) => row.id),
    ['b', 'a', 'c'],
    'the id present in both lists wins; the rest follow the reciprocal ranks',
  )
  assertClose(fused[0].rrf, 1 / 62 + 1 / 61)
  assertClose(fused[1].rrf, 1 / 61)
  assertClose(fused[2].rrf, 1 / 62)

  assert.deepEqual(fused[0].components, [
    { source: 'fts', rank: 2, contribution: 1 / 62 },
    { source: 'vector', rank: 1, contribution: 1 / 61 },
  ])
  assert.deepEqual(fused[1].components, [{ source: 'fts', rank: 1, contribution: 1 / 61 }])
  assert.deepEqual(fused[2].components, [{ source: 'vector', rank: 2, contribution: 1 / 62 }])

  const tight = fuseRrf(lists, 1)
  assertClose(tight[0].rrf, 1 / 2 + 1 / 3)
  assertClose(tight[1].rrf, 1 / 2)
  assertClose(tight[2].rrf, 1 / 3)

  assert.deepEqual(fuseRrf([]), [], 'no lists fuse to no rows')
  assert.deepEqual(fuseRrf([{ source: 'fts', items: [] }]), [], 'an empty list contributes nothing')
})

test('fuseRrf breaks equal fused scores by id ascending', () => {
  const fused = fuseRrf([
    { source: 'fts', items: [{ id: 'zeta', score: 1 }] },
    { source: 'vector', items: [{ id: 'alpha', score: 1 }] },
  ])

  assert.equal(fused.length, 2)
  assert.equal(fused[0].rrf, fused[1].rrf)
  assert.deepEqual(
    fused.map((row) => row.id),
    ['alpha', 'zeta'],
  )
})

test('normalizeScores maps candidates onto [0, 1] with min-max', () => {
  assert.deepEqual(normalizeScores([]), [])
  assert.deepEqual(normalizeScores([{ id: 'only', score: 0.5 }]), [{ id: 'only', score: 1 }])
  assert.deepEqual(
    normalizeScores([{ id: 'only', score: 0 }]).map((row) => row.score),
    [1],
    'a single candidate is the theoretical best by definition',
  )

  const rows = [
    { id: 'a', score: 2 },
    { id: 'b', score: 4 },
    { id: 'c', score: 6 },
  ]
  const normalized = normalizeScores(rows)
  assert.deepEqual(
    normalized.map((row) => row.id),
    ['a', 'b', 'c'],
    'normalization preserves the input order',
  )
  assert.deepEqual(
    normalized.map((row) => row.score),
    [0, 0.5, 1],
  )
  assert.deepEqual(
    normalizeScores([
      { id: 'a', score: -1 },
      { id: 'b', score: 1 },
    ]).map((row) => row.score),
    [0, 1],
    'negative fused scores are not clamped before the range is measured',
  )
  assert.deepEqual(
    rows.map((row) => row.score),
    [2, 4, 6],
    'the input rows are not mutated',
  )
})

test('normalizeScores handles ties, zeros and non-finite values', () => {
  assert.deepEqual(
    normalizeScores([
      { id: 'a', score: 0.7 },
      { id: 'b', score: 0.7 },
    ]).map((row) => row.score),
    [1, 1],
    'an all-equal positive set has no range, so every candidate is best',
  )
  assert.deepEqual(
    normalizeScores([
      { id: 'a', score: 0 },
      { id: 'b', score: 0 },
    ]).map((row) => row.score),
    [0, 0],
    'an all-zero set carries no signal',
  )

  const withNan = normalizeScores([
    { id: 'a', score: Number.NaN },
    { id: 'b', score: 0 },
    { id: 'c', score: 1 },
  ])
  assert.deepEqual(
    withNan.map((row) => row.score),
    [0, 0, 1],
    'a non-finite score is treated as 0 before min-max',
  )

  const withInfinity = normalizeScores([
    { id: 'a', score: Number.POSITIVE_INFINITY },
    { id: 'b', score: 2 },
    { id: 'c', score: 4 },
  ])
  assert.deepEqual(
    withInfinity.map((row) => row.score),
    [0, 0.5, 1],
  )
})

test('isRelevant compares the normalized score against the threshold', () => {
  assert.equal(isRelevant(0.35, 0.35, false), true, 'the threshold is inclusive')
  assert.equal(isRelevant(0.349, 0.35, false), false)
  assert.equal(isRelevant(0.2, 0.35, false), false, 'an all-low-score search matches nothing')
  assert.equal(isRelevant(1, 0.35, true), true)
  assert.equal(isRelevant(0.1, 0.35, true), false, 'a blended rerank score behaves the same way')
})

test('retrieve fuses fts and vector hits and normalizes scores into [0, 1]', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const { alpha, beta } = seedStore(db, index)
    const calls: EmbedCall[] = []
    const retriever = makeRetriever(db, index, { embedder: fakeEmbedder(AXIS_X, calls) })

    const first = await retriever.retrieve('alpha react')

    assert.deepEqual(
      first.items.map((item) => item.id),
      [alpha, beta],
      'alpha is first in both lists; beta follows and gamma loses the threshold',
    )
    assert.deepEqual(calls, [{ text: 'alpha react', inputType: 'query' }])
    assertClose(first.items[0].score, 1)
    assertClose(
      first.items[1].score,
      (2 / 62 - 1 / 63) / (2 / 61 - 1 / 63),
      'beta sits between the best and worst fused scores',
    )
    for (const item of first.items) {
      assert.ok(item.score >= 0 && item.score <= 1, `score ${item.score} must stay in [0, 1]`)
    }
    assertClose(first.items[0].rrf, 2 / 61)
    assert.deepEqual(first.items[0].components, [
      { source: 'fts', rank: 1, contribution: 1 / 61 },
      { source: 'vector', rank: 1, contribution: 1 / 61 },
    ])
    assert.deepEqual(first.diagnostics, {
      ftsCount: 2,
      vectorCount: 3,
      scanned: 3,
      skippedSignature: 0,
      degraded: false,
      reasons: [],
    })

    const second = await retriever.retrieve('alpha react')
    assert.deepEqual(second, first, 'the same input must produce the same result')

    const limited = await retriever.retrieve('alpha react', {}, { limit: 1 })
    assert.deepEqual(
      limited.items.map((item) => item.id),
      [alpha],
      'the limit applies after filtering and sorting',
    )
  } finally {
    db.close()
  }
})

test('retrieve filters results below the relevance threshold', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const { alpha } = seedStore(db, index)

    const strict = makeRetriever(db, index, { threshold: 0.99 })
    assert.deepEqual(
      (await strict.retrieve('alpha react')).items.map((item) => item.id),
      [alpha],
      'only the normalized score 1 survives a near-perfect threshold',
    )

    const impossible = makeRetriever(db, index, { threshold: 1.01 })
    const empty = await impossible.retrieve('alpha react')
    assert.deepEqual(empty.items, [])
    assert.equal(empty.diagnostics.degraded, false)
    assert.equal(empty.diagnostics.ftsCount, 2, 'candidates are still counted when all are filtered')
  } finally {
    db.close()
  }
})

test('retrieve degrades to fts results when the embedding provider fails', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const { alpha, beta } = seedStore(db, index)
    const failing: NonNullable<HybridDeps['embedder']> = {
      async embedOne() {
        throw new EmbeddingError('http', 'embedding request failed: provider returned 500')
      },
    }
    const retriever = makeRetriever(db, index, { embedder: failing, threshold: 0 })

    const result = await retriever.retrieve('alpha react')

    assert.deepEqual(
      result.items.map((item) => item.id),
      [alpha, beta],
      'fts results are still returned when the provider is unavailable',
    )
    assert.deepEqual(
      result.items.map((item) => item.score),
      [1, 0],
      'the fts-only list is normalized on its own',
    )
    assert.equal(result.diagnostics.degraded, true)
    assert.equal(result.diagnostics.ftsCount, 2)
    assert.equal(result.diagnostics.vectorCount, 0)
    assert.equal(result.diagnostics.scanned, 0)
    assert.equal(result.diagnostics.skippedSignature, 0)
    assert.ok(result.diagnostics.reasons.length > 0, 'degradation must be explained')
    assert.match(result.diagnostics.reasons.join(' '), /http/)
    assert.ok(
      !JSON.stringify(result.diagnostics).includes(SECRET),
      'diagnostics must never leak a credential',
    )
  } finally {
    db.close()
  }
})

test('retrieve degrades when the vector search rejects the query vector', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const { alpha, beta } = seedStore(db, index)
    const retriever = makeRetriever(db, index, { embedder: fakeEmbedder([1, 0, 0, 0]), threshold: 0 })

    const result = await retriever.retrieve('alpha react')

    assert.deepEqual(
      result.items.map((item) => item.id),
      [alpha, beta],
      'a rejected query vector must not fail the search',
    )
    assert.equal(result.diagnostics.degraded, true)
    assert.equal(result.diagnostics.vectorCount, 0)
    assert.equal(result.diagnostics.scanned, 0)
    assert.match(result.diagnostics.reasons.join(' '), /dimension|expects/i)
  } finally {
    db.close()
  }
})

test('retrieve reports degraded when no embedder is configured', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const { alpha, beta } = seedStore(db, index)
    const retriever = makeRetriever(db, index, { embedder: null, threshold: 0 })

    const result = await retriever.retrieve('alpha react')

    assert.deepEqual(
      result.items.map((item) => item.id),
      [alpha, beta],
    )
    assert.equal(result.diagnostics.vectorCount, 0)
    assert.equal(result.diagnostics.degraded, true)
    assert.ok(result.diagnostics.reasons.length > 0)
  } finally {
    db.close()
  }
})

test('retrieve with useVector false reads only fts and stays non-degraded', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const { alpha, beta } = seedStore(db, index)
    const calls: EmbedCall[] = []
    const retriever = makeRetriever(db, index, {
      embedder: fakeEmbedder(AXIS_X, calls),
      threshold: 0,
    })

    const result = await retriever.retrieve('alpha react', {}, { useVector: false })

    assert.deepEqual(
      result.items.map((item) => item.id),
      [alpha, beta],
    )
    assert.equal(calls.length, 0, 'the embedder must not be called when the caller opts out')
    assert.equal(result.diagnostics.ftsCount, 2)
    assert.equal(result.diagnostics.vectorCount, 0)
    assert.equal(result.diagnostics.scanned, 0)
    assert.equal(result.diagnostics.degraded, false, 'an explicit opt-out is not a degradation')
    assert.deepEqual(result.diagnostics.reasons, [])
  } finally {
    db.close()
  }
})

test('retrieve applies the status filter to the fts and vector candidate pools', async () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const active = makeMemory(db, 'status probe marker', 'status probe body')
    const archived = makeMemory(db, 'status probe marker', 'status probe body')
    db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(archived)
    index.upsert(db, active, Float32Array.from(AXIS_X))
    index.upsert(db, archived, Float32Array.from(AXIS_X))
    const retriever = makeRetriever(db, index, { threshold: 0 })

    assert.deepEqual(
      (await retriever.retrieve('status probe')).items.map((item) => item.id),
      [active],
      'archived memories are excluded by default',
    )
    assert.deepEqual(
      (await retriever.retrieve('status probe', { status: 'archived' })).items.map(
        (item) => item.id,
      ),
      [archived],
    )

    const all = await retriever.retrieve('status probe', { status: 'all' })
    assert.deepEqual(all.items.map((item) => item.id).sort(), [active, archived].sort())
    assert.equal(all.diagnostics.ftsCount, 2)
    assert.equal(all.diagnostics.vectorCount, 2)
  } finally {
    db.close()
  }
})
