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
