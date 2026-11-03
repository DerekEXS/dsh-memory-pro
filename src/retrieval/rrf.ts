/**
 * Reciprocal-rank fusion (RRF) and score normalization for hybrid retrieval
 * (design §10/§19.1-3).
 *
 * FTS BM25 scores (about `1e-6` in magnitude) and cosine similarities (`[-1,
 * 1]`) live on different scales, so the two candidate lists are fused by
 * *rank*, never by their raw scores: a document contributes `1/(k + rank)` for
 * every list that contains it. The fused list is then min-max normalized onto
 * `[0, 1]`, which is the scale `fallbackThreshold` and the rerank blend are
 * defined on, so "no relevant memory" means the same thing for every caller.
 */

/** One ranked candidate list handed to {@link fuseRrf}. */
export interface RrfList {
  /** Rank source, e.g. `'fts'` or `'vector'`; recorded in every component. */
  source: string
  /** Candidates ordered best first. Their `score` is ignored: rank is used. */
  items: { id: string; score: number }[]
}

/** One fused candidate. */
export interface RrfRow {
  /** Memory id shared by one or more input lists. */
  id: string
  /** Sum of the reciprocal ranks over every list that contained the id. */
  rrf: number
  /** Per-list evidence, in the order the lists were fused. */
  components: { source: string; rank: number; contribution: number }[]
}

/** `k` applied when the caller passes none; the value from the RRF paper. */
export const DEFAULT_RRF_K = 60

/**
 * Clamp a caller-supplied `k` to a usable value.
 *
 * `k = 0` is legal (rank alone decides); a negative or non-finite value would
 * divide by zero or produce nonsense, so it falls back to the default.
 *
 * @param k Requested constant, possibly missing or invalid.
 * @returns A non-negative integer.
 */
function normalizeK(k: number | undefined): number {
  if (k === undefined || !Number.isFinite(k) || k < 0) return DEFAULT_RRF_K
  return Math.floor(k)
}

/**
 * Compare two ids so a tie sorts by id ascending.
 *
 * Codepoint order is used instead of `localeCompare` so the result does not
 * depend on the host locale.
 *
 * @param left First id.
 * @param right Second id.
 * @returns A negative number, `0` or a positive number.
 */
function compareIds(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * Fuse ranked lists with reciprocal-rank fusion.
 *
 * Each item contributes `1/(k + rank)` where `rank` is its 1-based position in
 * its own list, so a list is never required to report comparable scores. The
 * same id may appear in several lists: its contributions are summed and every
 * rank is recorded as a component. The result is ordered by fused score
 * descending and then by id ascending, which makes ties deterministic.
 *
 * @param lists Ranked candidate lists; an empty list contributes nothing.
 * @param k Ridge constant; defaults to {@link DEFAULT_RRF_K}.
 * @returns One fused row per distinct id, ordered best first.
 */
export function fuseRrf(lists: RrfList[], k: number = DEFAULT_RRF_K): RrfRow[] {
  const constant = normalizeK(k)
  const merged = new Map<string, RrfRow>()

  for (const list of lists) {
    const items = list.items
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      const rank = index + 1
      const contribution = 1 / (constant + rank)
      let row = merged.get(item.id)
      if (row === undefined) {
        row = { id: item.id, rrf: 0, components: [] }
        merged.set(item.id, row)
      }
      row.rrf += contribution
      row.components.push({ source: list.source, rank, contribution })
    }
  }

  return [...merged.values()].sort(
    (left, right) => right.rrf - left.rrf || compareIds(left.id, right.id),
  )
}

/**
 * Min-max normalize candidate scores onto `[0, 1]`.
 *
 * The scale is per result set, which is why a single candidate is defined as
 * `1`: it is simultaneously the best and the worst hit, and the threshold must
 * not reject a memory only because nothing else happened to match.
 *
 * A non-finite input score is treated as `0` before the range is measured, and
 * a flat set carries no signal: all-positive ties become `1`, all-zero or
 * all-negative ties become `0`. Input order and ids are preserved.
 *
 * @param rows Candidate rows.
 * @returns Rows with normalized `score`, in input order.
 */
export function normalizeScores(rows: { id: string; score: number }[]): { id: string; score: number }[] {
  if (rows.length === 0) return []
  if (rows.length === 1) return [{ id: rows[0].id, score: 1 }]

  const values = rows.map((row) => (Number.isFinite(row.score) ? row.score : 0))
  let min = values[0]
  let max = values[0]
  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }

  if (max === min) {
    const flat = max > 0 ? 1 : 0
    return rows.map((row) => ({ id: row.id, score: flat }))
  }

  const span = max - min
  return rows.map((row, index) => ({ id: row.id, score: (values[index] - min) / span }))
}

/**
 * Decide whether a score clears the relevance threshold.
 *
 * The score is always normalized onto `[0, 1]` (design §19.1-3). With rerank
 * enabled, T6 passes the blended fusion/rerank score; without it, the
 * normalized fusion score. Both are on the same scale, so this test is the
 * same either way; `rerankEnabled` documents which score the caller supplied
 * and keeps the call sites self-describing.
 *
 * @param score Normalized score in `[0, 1]`.
 * @param threshold Minimum relevant score in `[0, 1]`; the boundary counts.
 * @param rerankEnabled Whether `score` is a blended (reranked) score.
 * @returns `true` when the score reaches the threshold.
 */
export function isRelevant(score: number, threshold: number, rerankEnabled: boolean): boolean {
  void rerankEnabled
  return score >= threshold
}
