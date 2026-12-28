/**
 * Recency and importance decay for retrieval scores (design §9).
 *
 * Fusion (and rerank) scores say how well a memory matches the query, not how
 * much it still matters. Two memories with the same match score are not equally
 * useful when one was learned yesterday and the other a year ago, so every score
 * is multiplied by two independent factors:
 *
 *     ageDays         = max(0, (now - updatedAt) / 86_400_000)
 *     recency         = 0.5 ** (ageDays / halfLifeDays)
 *     importanceFactor = (1 - importanceWeight) + importanceWeight * importance
 *     score          *= recency * importanceFactor
 *
 * `recency` is 1 at age 0 and 0.5 after every half-life. `importance` is clamped
 * onto `[0, 1]` and `importanceWeight` onto `[0, 1]`: weight 0 ignores
 * importance, weight 1 makes it the only modulator. A missing or unusable
 * half-life means "no recency decay" instead of dividing by zero, and a future
 * `updatedAt` (clock skew) is treated as age 0 so it cannot exceed the input.
 *
 * The stage reorders nothing: it only rescales, because MMR and the relevance
 * threshold still run after it. Input rows and their scores are never mutated.
 */

/** One candidate entering the decay stage. */
export interface DecayRow {
  /** Memory id. */
  id: string
  /** Incoming (normalized) retrieval score. */
  score: number
  /** Memory importance in `[0, 1]`; values outside are clamped. */
  importance: number
  /** Last update time, Unix epoch milliseconds. */
  updatedAt: number
}

/** Tuning knobs for {@link applyDecay}. */
export interface DecayOptions {
  /** Days after which the recency factor halves; non-positive disables decay. */
  halfLifeDays: number
  /** Weight of importance in the score factor, clamped onto `[0, 1]`. */
  importanceWeight: number
}

/** Milliseconds in one day, the unit `updatedAt` and `now` use. */
const DAY_MS = 86_400_000

/**
 * Clamp one value onto `[0, 1]`.
 *
 * A non-finite value carries no signal and becomes 0 rather than poisoning the
 * score arithmetic with `NaN`.
 *
 * @param value Value to clamp.
 * @returns A finite number in `[0, 1]`.
 */
function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Apply recency and importance decay to candidate scores.
 *
 * @param rows Candidates in their current order.
 * @param now Current time, Unix epoch milliseconds.
 * @param opts Half-life in days and importance weight.
 * @returns New rows with the same ids, order and metadata, and decayed scores.
 */
export function applyDecay(
  rows: DecayRow[],
  now: number,
  opts: DecayOptions,
): DecayRow[] {
  const halfLife =
    Number.isFinite(opts.halfLifeDays) && opts.halfLifeDays > 0 ? opts.halfLifeDays : undefined
  const importanceWeight = clampUnit(opts.importanceWeight)

  return rows.map((row) => {
    const ageMs = now - row.updatedAt
    const ageDays = Number.isFinite(ageMs) ? Math.max(0, ageMs / DAY_MS) : 0
    const recency = halfLife === undefined ? 1 : 0.5 ** (ageDays / halfLife)
    const importance = clampUnit(row.importance)
    const importanceFactor = 1 - importanceWeight + importanceWeight * importance
    const score = Number.isFinite(row.score) ? row.score : 0

    return {
      id: row.id,
      score: score * recency * importanceFactor,
      importance: row.importance,
      updatedAt: row.updatedAt,
    }
  })
}
