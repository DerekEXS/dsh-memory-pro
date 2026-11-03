import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyDecay, type DecayRow } from '../../src/retrieval/decay.ts'

const DAY_MS = 86_400_000

/** Fixed clock so every age calculation is exact. */
const NOW = 1_800_000_000_000

/** Fail when two floating point values are not within rounding distance. */
function assertClose(actual: number, expected: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) < 1e-12,
    message ?? `expected ${expected}, received ${actual}`,
  )
}

function row(id: string, score: number, importance: number, updatedAt: number): DecayRow {
  return { id, score, importance, updatedAt }
}

test('applyDecay halves the score after each half-life', () => {
  const rows = [
    row('thirty', 1, 0.5, NOW - 30 * DAY_MS),
    row('sixty', 1, 0.5, NOW - 60 * DAY_MS),
    row('fresh', 1, 0.5, NOW),
  ]

  const decayed = applyDecay(rows, NOW, { halfLifeDays: 30, importanceWeight: 0.2 })

  // importanceFactor = (1 - 0.2) + 0.2 * 0.5 = 0.9
  assertClose(decayed[0].score, 0.5 * 0.9, 'one half-life leaves 50% of the recency factor')
  assertClose(decayed[1].score, 0.25 * 0.9, 'two half-lives leave 25%')
  assertClose(decayed[2].score, 0.9, 'a fresh row only loses the importance modulation')
})

test('applyDecay modulates the score by importance in [0, 1]', () => {
  const rows = [
    row('low', 1, 0, NOW),
    row('mid', 1, 0.5, NOW),
    row('high', 1, 1, NOW),
  ]

  const decayed = applyDecay(rows, NOW, { halfLifeDays: 30, importanceWeight: 0.2 })

  // factor = 0.8 + 0.2 * importance
  assertClose(decayed[0].score, 0.8)
  assertClose(decayed[1].score, 0.9)
  assertClose(decayed[2].score, 1)
})

test('applyDecay clamps importance and the importance weight', () => {
  const clampedImportance = applyDecay(
    [row('above', 1, 2, NOW), row('below', 1, -1, NOW)],
    NOW,
    { halfLifeDays: 30, importanceWeight: 1 },
  )
  assertClose(clampedImportance[0].score, 1, 'importance above 1 is clamped down to 1')
  assertClose(clampedImportance[1].score, 0, 'importance below 0 is clamped up to 0')

  const ignored = applyDecay([row('any', 0.6, 1, NOW - 30 * DAY_MS)], NOW, {
    halfLifeDays: 30,
    importanceWeight: 0,
  })
  assertClose(ignored[0].score, 0.3, 'weight 0 leaves only the recency factor')

  const overWeight = applyDecay([row('any', 1, 0.4, NOW)], NOW, {
    halfLifeDays: 30,
    importanceWeight: 7,
  })
  assertClose(overWeight[0].score, 0.4, 'a weight above 1 is clamped to 1')
  const negativeWeight = applyDecay([row('any', 1, 0.4, NOW)], NOW, {
    halfLifeDays: 30,
    importanceWeight: -1,
  })
  assertClose(negativeWeight[0].score, 1, 'a negative weight is clamped to 0')
})

test('applyDecay treats a future updatedAt as age zero', () => {
  const rows = [row('future', 1, 0.5, NOW + 5 * DAY_MS)]

  const decayed = applyDecay(rows, NOW, { halfLifeDays: 30, importanceWeight: 0.2 })

  assertClose(decayed[0].score, 0.9, 'a clock skew must not boost the score above the input')
})

test('applyDecay does not decay when no usable half-life is configured', () => {
  const rows = [row('old', 0.8, 0.5, NOW - 30 * DAY_MS)]

  for (const halfLifeDays of [0, -30, Number.NaN, Number.POSITIVE_INFINITY]) {
    const decayed = applyDecay(rows, NOW, { halfLifeDays, importanceWeight: 0 })
    assertClose(
      decayed[0].score,
      0.8,
      `halfLifeDays ${halfLifeDays} must disable recency decay instead of producing NaN`,
    )
  }
})

test('applyDecay keeps input order and never mutates its input', () => {
  const rows = [
    row('old', 1, 0.2, NOW - 90 * DAY_MS),
    row('new', 1, 0.9, NOW),
    row('mid', 1, 0.5, NOW - 10 * DAY_MS),
  ]
  const snapshot = rows.map((entry) => ({ ...entry }))

  const decayed = applyDecay(rows, NOW, { halfLifeDays: 30, importanceWeight: 0.2 })

  assert.deepEqual(
    decayed.map((entry) => entry.id),
    ['old', 'new', 'mid'],
    'decay must not reorder; sorting belongs to a later stage',
  )
  assert.notStrictEqual(decayed[0], rows[0], 'the result holds fresh row objects')
  assert.deepEqual(rows, snapshot, 'the caller rows must be left untouched')
  assert.ok(decayed[0].score < decayed[1].score, 'the old row scores lower than the fresh one')
})

test('applyDecay leaves a zero score at zero', () => {
  const decayed = applyDecay([row('zero', 0, 1, NOW - 60 * DAY_MS)], NOW, {
    halfLifeDays: 30,
    importanceWeight: 1,
  })

  assert.equal(decayed[0].score, 0)
})
