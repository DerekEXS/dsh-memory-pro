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
 * depend on the order the candidate pools happened to produce.
 */

/** One candidate entering MMR; only id and score are read. */
export interface MmrRow {
  /** Memory id. */
  id: string
  /** Current (decayed) relevance score. */
  score: number
}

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
 * Cosine similarity between two vectors, clamped onto `[0, 1]`.
 *
 * Mismatched dimensions and zero-norm vectors are incomparable and score 0.
 * Negative similarity means "especially diverse", so it is clamped to 0 as
 * well: MMR must not reward an opposite direction more than an orthogonal one.
 *
 * @param left First vector.
 * @param right Second vector.
 * @returns Similarity in `[0, 1]`.
 */
function similarityOf(left: Float32Array, right: Float32Array): number {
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
  const similarity = dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
  if (!Number.isFinite(similarity)) return 0
  return Math.min(1, Math.max(0, similarity))
}

/**
 * Rank candidates with greedy MMR.
 *
 * @param rows Candidates in current relevance order.
 * @param vectors Embeddings addressed by memory id; missing ids are allowed.
 * @param lambda Relevance/diversity trade-off, clamped onto `[0, 1]`.
 * @param limit Optional selection cap; non-positive or non-finite means all.
 * @returns The selected rows as the original objects, in MMR pick order.
 */
export function applyMmr(
  rows: { id: string; score: number }[],
  vectors: Map<string, Float32Array>,
  lambda: number,
  limit?: number,
): { id: string; score: number }[] {
  const tradeoff = clampLambda(lambda)
  const cap =
    limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined
  const remaining = rows.slice()
  const selected: MmrRow[] = []

  while (remaining.length > 0 && (cap === undefined || selected.length < cap)) {
    let bestIndex = -1
    let bestValue = Number.NEGATIVE_INFINITY
    let bestId = ''

    for (let index = 0; index < remaining.length; index += 1) {
      const candidate = remaining[index]
      const relevance = Number.isFinite(candidate.score) ? candidate.score : 0
      const candidateVector = vectors.get(candidate.id)

      let maxSimilarity = 0
      if (selected.length > 0 && candidateVector !== undefined) {
        for (const chosen of selected) {
          const chosenVector = vectors.get(chosen.id)
          if (chosenVector === undefined) continue
          const similarity = similarityOf(candidateVector, chosenVector)
          if (similarity > maxSimilarity) maxSimilarity = similarity
        }
      }

      const value = tradeoff * relevance - (1 - tradeoff) * maxSimilarity
      const wins =
        bestIndex === -1 ||
        value > bestValue ||
        (value === bestValue && candidate.id < bestId)
      if (wins) {
        bestIndex = index
        bestValue = value
        bestId = candidate.id
      }
    }

    selected.push(remaining.splice(bestIndex, 1)[0])
  }

  return selected
}
