import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyMmr } from '../../src/retrieval/mmr.ts'

function vec(x: number, y: number): Float32Array {
  return Float32Array.from([x, y])
}

/**
 * A near-duplicate pair (`a`/`b` share the same direction) plus an orthogonal,
 * less relevant row (`c`): exactly the redundancy MMR must remove.
 */
function makeRows(): { id: string; score: number }[] {
  return [
    { id: 'a', score: 0.9 },
    { id: 'b', score: 0.85 },
    { id: 'c', score: 0.5 },
  ]
}

function makeVectors(): Map<string, Float32Array> {
  return new Map<string, Float32Array>([
    ['a', vec(1, 0)],
    ['b', vec(1, 0)],
    ['c', vec(0, 1)],
  ])
}

/** Close enough for float32 cosine arithmetic. */
function assertClose(actual: number, expected: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    message ?? `expected ${expected}, received ${actual}`,
  )
}

test('applyMmr demotes a near-duplicate of an already selected row', () => {
  const rows = makeRows()

  const ranked = applyMmr(rows, makeVectors(), 0.7)

  assert.deepEqual(
    ranked.map((row) => row.id),
    ['a', 'c', 'b'],
    'a wins first; c beats the redundant b because b duplicates a',
  )
  // Selection values with lambda 0.7: a 0.63, b 0.595 - 0.3 = 0.295, c 0.35 - 0 = 0.35.
  assertClose(0.7 * 0.85 - 0.3 * 1, 0.295)
})

test('applyMmr with lambda 1 is pure relevance ranking', () => {
  const ranked = applyMmr(makeRows(), makeVectors(), 1)

  assert.deepEqual(
    ranked.map((row) => row.id),
    ['a', 'b', 'c'],
    'redundancy is ignored when lambda is 1',
  )
})

test('applyMmr with lambda 0 is pure diversity', () => {
  const ranked = applyMmr(makeRows(), makeVectors(), 0)

  assert.deepEqual(
    ranked.map((row) => row.id),
    ['a', 'c', 'b'],
    'the first pick is the id-ascending tie; each later pick maximises distance from the selected set',
  )
})

test('applyMmr treats a candidate without a vector as maximally distant', () => {
  const rows = [
    { id: 'a', score: 0.9 },
    { id: 'b', score: 0.85 },
    { id: 'c', score: 0.5 },
  ]
  // Only `a` has a vector: the missing ones carry similarity 0, so no penalty.
  const vectors = new Map<string, Float32Array>([['a', vec(1, 0)]])

  const ranked = applyMmr(rows, vectors, 0.7)

  assert.deepEqual(
    ranked.map((row) => row.id),
    ['a', 'b', 'c'],
    'a missing vector must neither crash nor be penalised',
  )
})

test('applyMmr ignores vectors with mismatched dimensions', () => {
  const rows = [
    { id: 'a', score: 0.9 },
    { id: 'b', score: 0.8 },
  ]
  const vectors = new Map<string, Float32Array>([
    ['a', Float32Array.from([1, 0, 0])],
    ['b', Float32Array.from([0, 1])],
  ])

  const ranked = applyMmr(rows, vectors, 0)

  assert.deepEqual(
    ranked.map((row) => row.id),
    ['a', 'b'],
    'an incomparable vector behaves like a missing one',
  )
})

test('applyMmr keeps the original row objects and stable id ordering', () => {
  const rows = [
    { id: 'zeta', score: 0.5 },
    { id: 'alpha', score: 0.5 },
    { id: 'beta', score: 0.5 },
  ]
  const vectors = new Map<string, Float32Array>([
    ['zeta', vec(1, 0)],
    ['alpha', vec(1, 0)],
    ['beta', vec(0, 1)],
  ])

  const ranked = applyMmr(rows, vectors, 1)

  assert.equal(ranked[0], rows[1], 'the same row object is returned, only reordered')
  assert.deepEqual(
    ranked.map((row) => row.id),
    ['alpha', 'beta', 'zeta'],
    'equal relevance breaks by id ascending',
  )
  assert.deepEqual(
    rows.map((row) => row.id),
    ['zeta', 'alpha', 'beta'],
    'the input order is not mutated',
  )
  assert.deepEqual(
    rows.map((row) => row.score),
    [0.5, 0.5, 0.5],
    'scores are never changed by MMR',
  )
})

test('applyMmr clamps lambda and returns every candidate', () => {
  assert.deepEqual(
    applyMmr(makeRows(), makeVectors(), 5).map((row) => row.id),
    ['a', 'b', 'c'],
    'lambda above 1 behaves like 1',
  )
  assert.deepEqual(
    applyMmr(makeRows(), makeVectors(), -2).map((row) => row.id),
    ['a', 'c', 'b'],
    'lambda below 0 behaves like 0',
  )
  assert.deepEqual(
    applyMmr(makeRows(), makeVectors(), 0.7).map((row) => row.id),
    ['a', 'c', 'b'],
    'the caller cuts the ranking, MMR never drops a candidate on its own',
  )
  assert.deepEqual(applyMmr([], new Map(), 0.7), [], 'no rows select nothing')
})

/**
 * Independent reference implementation: the literal greedy loop that
 * recomputes both norms for every pair at every step. The optimized
 * implementation must return the same order, including the tie-breaks.
 */
function referenceMmr(
  rows: { id: string; score: number }[],
  vectors: Map<string, Float32Array>,
  lambda: number,
): string[] {
  const similarity = (left: Float32Array, right: Float32Array): number => {
    if (left.length === 0 || left.length !== right.length) return 0
    let dot = 0
    let leftNorm = 0
    let rightNorm = 0
    for (let index = 0; index < left.length; index += 1) {
      dot += left[index] * right[index]
      leftNorm += left[index] * left[index]
      rightNorm += right[index] * right[index]
    }
    if (leftNorm === 0 || rightNorm === 0) return 0
    const value = dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
  }
  const remaining = rows.slice()
  const selected: { id: string; score: number }[] = []
  while (remaining.length > 0) {
    let bestIndex = -1
    let bestValue = Number.NEGATIVE_INFINITY
    let bestId = ''
    for (let index = 0; index < remaining.length; index += 1) {
      const candidate = remaining[index]
      const candidateVector = vectors.get(candidate.id)
      let maxSimilarity = 0
      if (selected.length > 0 && candidateVector !== undefined) {
        for (const chosen of selected) {
          const chosenVector = vectors.get(chosen.id)
          if (chosenVector === undefined) continue
          maxSimilarity = Math.max(maxSimilarity, similarity(candidateVector, chosenVector))
        }
      }
      const value = lambda * candidate.score - (1 - lambda) * maxSimilarity
      if (bestIndex === -1 || value > bestValue || (value === bestValue && candidate.id < bestId)) {
        bestIndex = index
        bestValue = value
        bestId = candidate.id
      }
    }
    selected.push(remaining.splice(bestIndex, 1)[0])
  }
  return selected.map((row) => row.id)
}

/** Deterministic pseudo-random generator, so a failure is reproducible. */
function lcg(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    return state / 0x1_0000_0000
  }
}

test('applyMmr keeps the exact greedy order of the reference implementation', () => {
  const random = lcg(42)
  const rows: { id: string; score: number }[] = []
  const vectors = new Map<string, Float32Array>()
  for (let index = 0; index < 60; index += 1) {
    const id = `row-${String(index).padStart(2, '0')}`
    rows.push({ id, score: random() })
    vectors.set(id, Float32Array.from({ length: 12 }, () => random() * 2 - 1))
  }
  for (const lambda of [0, 0.3, 0.7, 1]) {
    assert.deepEqual(
      applyMmr(rows, vectors, lambda).map((row) => row.id),
      referenceMmr(rows, vectors, lambda),
      `lambda ${lambda} preserves the reference order and tie-breaks`,
    )
  }
})

test('applyMmr ranks a 200-candidate pool in one pass (precomputed similarities)', () => {
  const random = lcg(7)
  const rows: { id: string; score: number }[] = []
  const vectors = new Map<string, Float32Array>()
  for (let index = 0; index < 200; index += 1) {
    const id = `candidate-${String(index).padStart(3, '0')}`
    rows.push({ id, score: random() })
    vectors.set(id, Float32Array.from({ length: 256 }, () => random() * 2 - 1))
  }

  const started = performance.now()
  const ranked = applyMmr(rows, vectors, 0.7)
  const elapsed = performance.now() - started

  assert.equal(ranked.length, 200, 'every candidate is returned')
  // The old O(n^3) loop did ~1.3M pair-cosine evaluations at this size; the
  // precomputed pass does ~20k. The generous bound only fails a regression of
  // that order, not a slow CI machine.
  assert.ok(elapsed < 1_000, `200 candidates took ${elapsed.toFixed(0)}ms`)
})
