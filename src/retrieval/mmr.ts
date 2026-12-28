/**
 * Maximal Marginal Relevance reranking (design §9/§19.1-3).
 *
 * Decayed scores rank candidates one by one; MMR then picks a *set* that is
 * both relevant and non-redundant. It runs greedily: every step selects the
 * candidate maximising
 *
 *     lambda * score - (1 - lambda) * maxSimilarity(selected)
 *
 * so `lambda = 1` is plain relevance order, `lambda = 0` is plain diversity, and
 * the default sits in between. Similarity is cosine over the stored embeddings.
 * A candidate without a (usable) vector — or a selected row without one — counts
 * as similarity 0, which is what makes a partially embedded store degrade to
 * "no redundancy penalty" instead of failing or hiding rows.
 *
 * The stage only reorders the row objects it is given; scores are never
 * changed. Equal selection values break by id ascending so the result does not
 * depend on the order the candidate pools happened to produce. Every candidate
 * is returned: cutting the list is the caller's decision, after the relevance
 * threshold has been applied on the un-decayed score.
 *
 * Cost: the naive greedy loop recomputed both norms (and a square root) for
 * every pair at every step, which is O(n^3 * dim). The implementation below
 * L2-normalizes every vector once and materializes the pairwise similarities
 * once, so the selection loop is O(n^2) and the whole pass is O(n^2 * dim) —
 * the same result, without the repeated work.
 */

/** One candidate entering MMR; only id and score are read. */
export interface MmrRow {
  /** Memory id. */
  id: string
  /** Current (decayed) relevance score. */
  score: number
}

/**
 * Largest candidate set that gets a materialized similarity matrix.
 *
 * A matrix is `n * n` 32-bit floats (a 1000-candidate pool is 4 MB). Above this
 * bound the selection falls back to normalized dot products on demand: still
 * O(n^2 * dim) with no repeated norm work, but O(n) memory.
 */
const MAX_MATRIX_CANDIDATES = 1000

/**
 * Clamp the relevance/diversity trade-off onto `[0, 1]`.
 *
 * A non-finite lambda falls back to 0.7, the documented configuration default,
 * because a `NaN` would make every selection value `NaN`.
 *
 * @param value Caller lambda.
 * @returns A finite number in `[0, 1]`.
 */
function clampLambda(value: number): number {
  if (!Number.isFinite(value)) return 0.7
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * L2-normalize one vector once; `null` for an unusable (empty/zero) vector.
 *
 * @param vector Stored embedding.
 * @returns A unit-length copy, or `null` when a cosine would be undefined.
 */
function normalize(vector: Float32Array | undefined): Float32Array | null {
  if (vector === undefined || vector.length === 0) return null
  let norm = 0
  for (let index = 0; index < vector.length; index += 1) {
    norm += vector[index] * vector[index]
  }
  if (!Number.isFinite(norm) || norm === 0) return null
  const denominator = Math.sqrt(norm)
  const unit = new Float32Array(vector.length)
  for (let index = 0; index < vector.length; index += 1) {
    unit[index] = vector[index] / denominator
  }
  return unit
}

/**
 * Clamped cosine between two unit-length vectors; 0 when incomparable.
 *
 * @param left Unit vector, or `null`.
 * @param right Unit vector, or `null`.
 * @returns Similarity in `[0, 1]`.
 */
function dotOf(left: Float32Array | null, right: Float32Array | null): number {
  if (left === null || right === null || left.length !== right.length) return 0
  let dot = 0
  for (let index = 0; index < left.length; index += 1) dot += left[index] * right[index]
  if (!Number.isFinite(dot)) return 0
  return Math.min(1, Math.max(0, dot))
}

/**
 * Rank candidates with greedy MMR.
 *
 * @param rows Candidates in current relevance order.
 * @param vectors Embeddings addressed by memory id; missing ids are allowed.
 * @param lambda Relevance/diversity trade-off, clamped onto `[0, 1]`.
 * @returns The selected rows as the original objects, in MMR pick order; every
 *   input row is returned.
 */
export function applyMmr(
  rows: { id: string; score: number }[],
  vectors: Map<string, Float32Array>,
  lambda: number,
): { id: string; score: number }[] {
  const tradeoff = clampLambda(lambda)
  const count = rows.length
  if (count === 0) return []

  // One pass over the vectors: decode-once norms and unit vectors. A row whose
  // vector is missing or unusable keeps `null`, which scores every pair as 0.
  const unit: Array<Float32Array | null> = new Array(count)
  for (let index = 0; index < count; index += 1) {
    unit[index] = normalize(vectors.get(rows[index].id))
  }

  const matrix = count <= MAX_MATRIX_CANDIDATES ? new Float32Array(count * count) : undefined
  if (matrix !== undefined) {
    for (let left = 0; left < count; left += 1) {
      for (let right = left + 1; right < count; right += 1) {
        const similarity = dotOf(unit[left], unit[right])
        matrix[left * count + right] = similarity
        matrix[right * count + left] = similarity
      }
    }
  }

  /** Similarity between two candidate positions; precomputed when possible. */
  const similarityAt = (left: number, right: number): number =>
    matrix !== undefined ? matrix[left * count + right] : dotOf(unit[left], unit[right])

  const remaining = rows.map((_row, index) => index)
  const scores = rows.map((row) => (Number.isFinite(row.score) ? row.score : 0))
  const selected: number[] = []

  while (remaining.length > 0) {
    let bestPosition = -1
    let bestValue = Number.NEGATIVE_INFINITY
    let bestId = ''

    for (let position = 0; position < remaining.length; position += 1) {
      const candidateIndex = remaining[position]
      const candidate = rows[candidateIndex]

      let maxSimilarity = 0
      for (const chosen of selected) {
        const similarity = similarityAt(candidateIndex, chosen)
        if (similarity > maxSimilarity) maxSimilarity = similarity
      }

      const value = tradeoff * scores[candidateIndex] - (1 - tradeoff) * maxSimilarity
      const wins =
        bestPosition === -1 ||
        value > bestValue ||
        (value === bestValue && candidate.id < bestId)
      if (wins) {
        bestPosition = position
        bestValue = value
        bestId = candidate.id
      }
    }

    // The original row objects are returned untouched, in pick order.
    selected.push(remaining.splice(bestPosition, 1)[0])
  }

  return selected.map((index) => rows[index])
}
