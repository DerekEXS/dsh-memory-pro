/**
 * Rerank score blending and degradation (design §9/§19.1-3, Review Focus #5).
 *
 * Hybrid retrieval hands over fused candidates whose scores are already
 * normalized onto `[0, 1]`. The rerank provider re-scores the best `topN` of
 * them; the two signals are combined with `blendWeight`:
 *
 *     score = weight * rerankScore + (1 - weight) * fusedScore
 *
 * `weight = 0` keeps the fusion score, `weight = 1` uses the rerank score. A
 * candidate the provider did not score keeps 80% of its fusion score instead of
 * being dropped, so a partial provider response still ranks every candidate.
 *
 * A disabled, misconfigured, slow or failing provider never takes retrieval
 * down: {@link rerankWithFallback} catches every rerank failure and returns the
 * normalized fusion rows unchanged with `fallback: true`, which is exactly what
 * the pipeline uses when reranking is unavailable.
 */
import { RerankError, type Reranker, type RerankScore } from '../model/rerank.ts'

/** One fused candidate: already normalized onto `[0, 1]`. */
export interface BlendRow {
  /** Memory id. */
  id: string
  /** Normalized fused score in `[0, 1]`. */
  score: number
}

/** The blended rows, or the untouched fused rows on degradation. */
export interface BlendResult {
  /** Blended rows in fused order; identical to `fused` when `fallback` is true. */
  rows: { id: string; score: number }[]
  /** `true` when reranking was skipped or failed and the fusion rows are used. */
  fallback: boolean
  /** Credential-free explanation of a degradation; absent on success. */
  reason?: string
}

/** Fraction of the fused score a candidate keeps when the provider omitted it. */
const MISSING_CANDIDATE_PENALTY = 0.8

/**
 * Clamp one score onto `[0, 1]`.
 *
 * A non-finite score carries no signal and is treated as `0` rather than
 * poisoning the blend with `NaN`.
 *
 * @param value Score to clamp.
 * @returns A finite number in `[0, 1]`.
 */
function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Describe an arbitrary thrown value without assuming it is an `Error`.
 *
 * @param error Thrown value.
 * @returns Its message, or its string form.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Describe a rerank failure for {@link BlendResult.reason}.
 *
 * `RerankError` messages are credential-free by contract (the key only ever
 * reaches the `Authorization` header), so the message is safe to surface.
 *
 * @param error Thrown value from the reranker.
 * @returns A reason string for {@link BlendResult.reason}.
 */
function describeRerankFailure(error: unknown): string {
  if (error instanceof RerankError) return `rerank ${error.code}: ${error.message}`
  return `rerank failed: ${messageOf(error)}`
}

/**
 * Normalize a candidate cap.
 *
 * @param value Caller value, possibly missing or invalid.
 * @returns A positive integer, or `undefined` when no usable value was given.
 */
function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return undefined
  return Math.floor(value)
}

/**
 * Blend fused and rerank scores for the same candidate set.
 *
 * The output follows the `fused` order — sorting is the pipeline's job, because
 * decay and MMR still run after blending. Candidates missing from `reranked`
 * are scored at 80% of their fused score, so an omitted candidate keeps its
 * fusion signal without outranking a candidate the provider scored highly. A
 * duplicated rerank id keeps its highest score. A non-finite fused score is
 * treated as `0`, out-of-range rerank scores are clamped onto `[0, 1]`, and
 * `weight` is clamped onto `[0, 1]` (non-finite means fusion only).
 *
 * @param fused Fused candidates, already normalized onto `[0, 1]`.
 * @param reranked Provider scores addressed by id.
 * @param weight Rerank share in `[0, 1]`; `0` is fusion only, `1` rerank only.
 * @returns Blended rows in fused order; neither input is mutated.
 */
export function blendRerank(
  fused: BlendRow[],
  reranked: { id: string; score: number }[],
  weight: number,
): BlendRow[] {
  const blend = clampUnit(weight)

  const rerankById = new Map<string, number>()
  for (const row of reranked) {
    if (!Number.isFinite(row.score)) continue
    const score = clampUnit(row.score)
    const previous = rerankById.get(row.id)
    if (previous === undefined || score > previous) rerankById.set(row.id, score)
  }

  return fused.map((row) => {
    const fusedScore = Number.isFinite(row.score) ? row.score : 0
    const rerankScore = rerankById.get(row.id)
    const signal = rerankScore === undefined ? fusedScore * MISSING_CANDIDATE_PENALTY : rerankScore
    return { id: row.id, score: blend * signal + (1 - blend) * fusedScore }
  })
}

/** Inputs for {@link rerankWithFallback}. */
export interface RerankWithFallbackDeps {
  /** Fused candidates in descending order, already normalized onto `[0, 1]`. */
  fused: BlendRow[]
  /** User query. */
  query: string
  /** Text to rerank, addressed by candidate id. */
  documents: Map<string, string>
  /** Provider client. */
  reranker: Reranker
  /** Rerank share in `[0, 1]` (config `rerank.blendWeight`). */
  weight: number
  /** Candidates to rerank; defaults to the reranker's configured cap. */
  topN?: number
  /** Caller cancellation, forwarded to the provider. */
  signal?: AbortSignal
}

/**
 * Resolve how many fused candidates a rerank call should consider.
 *
 * An explicit `topN` wins; otherwise the adapter's configured cap (exposed as an
 * extra `topN` property by `createReranker`) is used; a plain custom `Reranker`
 * falls back to every fused candidate. The result never exceeds the list.
 *
 * @param requested Per-call cap, when the caller supplied one.
 * @param reranker Provider client, possibly carrying its configured cap.
 * @param fusedLength Number of fused candidates available.
 * @returns A positive integer no greater than `fusedLength`.
 */
function resolveTopN(
  requested: number | undefined,
  reranker: Reranker,
  fusedLength: number,
): number {
  const configured = positiveInteger((reranker as { topN?: unknown }).topN)
  const explicit = positiveInteger(requested)
  return Math.min(explicit ?? configured ?? fusedLength, fusedLength)
}

/**
 * Rerank the best fused candidates and blend the provider scores in.
 *
 * Only candidates that carry document text are sent — a missing text cannot be
 * reranked, and such a candidate simply keeps the 80% fusion fallback. Any
 * provider failure (configuration, timeout, cancellation, HTTP or malformed
 * response) is caught here and reported as `fallback: true` with the original
 * fused rows, so callers never have to wrap this call in their own `try`.
 *
 * @param deps Fused rows, query, document texts, reranker and blend settings.
 * @returns Blended rows, or the untouched fused rows with `fallback: true`.
 */
export async function rerankWithFallback(
  deps: RerankWithFallbackDeps,
): Promise<BlendResult> {
  const { fused, query, documents, reranker, weight, signal } = deps
  if (fused.length === 0) return { rows: [], fallback: false }

  const topN = resolveTopN(deps.topN, reranker, fused.length)
  const candidateIds: string[] = []
  const candidateTexts: string[] = []
  for (const row of fused.slice(0, topN)) {
    const text = documents.get(row.id)
    if (text === undefined) continue
    candidateIds.push(row.id)
    candidateTexts.push(text)
  }
  if (candidateTexts.length === 0) {
    return {
      rows: fused,
      fallback: true,
      reason: 'rerank skipped: no candidate has document text',
    }
  }

  let scores: RerankScore[]
  try {
    scores = await reranker.rerank(query, candidateTexts, { topN, signal })
  } catch (error) {
    return { rows: fused, fallback: true, reason: describeRerankFailure(error) }
  }

  // Scores address the submitted texts; map them back to memory ids. A custom
  // reranker that reports an index it was never given loses that entry, which
  // then keeps the missing-candidate fallback instead of failing the search.
  const reranked: { id: string; score: number }[] = []
  for (const score of scores) {
    if (!Number.isInteger(score.index) || score.index < 0 || score.index >= candidateIds.length) {
      continue
    }
    reranked.push({ id: candidateIds[score.index], score: score.score })
  }

  return { rows: blendRerank(fused, reranked, weight), fallback: false }
}
