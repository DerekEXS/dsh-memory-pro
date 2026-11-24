/**
 * Computes the relevance anchor for one candidate against one query.
 *
 * Two signals, OR-ed, because each covers the other's blind spot:
 *
 * - **coverage**: the share of the query's terms that appear in the candidate text.
 *   Model independent and batch independent, so it is a true absolute floor — but it
 *   is a *lexical* signal, so a Chinese question scores ~0 against an English memory
 *   and a paraphrase ("deploy to the build machine" vs "release to the build host")
 *   scores 0 despite meaning the same thing.
 * - **cosine floor**: the raw (un-normalized) cosine between query and candidate
 *   vectors. Catches bilingual and paraphrase matches that coverage misses, at the
 *   cost of depending on the embedding model — which is why the floor is a
 *   deliberately conservative constant rather than a per-signature calibrated value.
 *
 * The old threshold was a min-max normalized score, whose top candidate is always
 * exactly 1.0; it could only cut the tail of a batch, never say "nothing here is
 * relevant". This anchor can.
 */
import { cjkBigram } from '../util/token.ts'

/** Terms too common in a query to indicate relevance on their own. */
const STOPWORDS: ReadonlySet<string> = new Set([
  // english
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of', 'in',
  'on', 'at', 'for', 'with', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this',
  'these', 'those', 'it', 'its', 'as', 'by', 'from', 'not', 'no', 'do', 'does', 'did',
  'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'have',
  'has', 'had', 'i', 'you', 'we', 'they', 'he', 'she', 'me', 'us', 'them', 'my', 'your',
  'our', 'their', 'what', 'which', 'who', 'when', 'where', 'why', 'how', 'there', 'here',
  // chinese bigram particles and question words
  '什么', '怎么', '为什', '么样', '哪些', '哪个', '是否', '可以', '能不', '不能',
  '这个', '那个', '这些', '那些', '现在', '已经', '还是', '或者', '并且', '以及',
  '因为', '所以', '但是', '如果', '就是', '一个', '我们', '你们', '他们', '自己',
])

/**
 * Split a query into comparable terms.
 *
 * Latin words are lowercased and split on non-alphanumerics; CJK runs are cut into
 * bigrams (same tokenization the full-text index uses), so the two sides agree on
 * what a "term" is.
 *
 * @param query Raw query text.
 * @returns Deduplicated non-stopword terms.
 */
export function queryTerms(query: string): string[] {
  const terms = new Set<string>()
  const bigrams = cjkBigram(query)
  for (const raw of bigrams.split(' ')) {
    const term = raw.trim().toLowerCase()
    if (term.length < 2) continue
    if (STOPWORDS.has(term)) continue
    terms.add(term)
  }
  return [...terms]
}

/**
 * Share of the query's terms that appear in the candidate text.
 *
 * The denominator is the number of query terms, never the candidate length, so the
 * value does not depend on how many candidates were retrieved this turn.
 *
 * @param terms Query terms from {@link queryTerms}.
 * @param text Candidate search text.
 * @returns Ratio in `[0, 1]`; `0` when the query has no usable terms.
 */
export function termCoverage(terms: readonly string[], text: string): number {
  if (terms.length === 0) return 0
  const haystack = text.toLowerCase()
  let hits = 0
  for (const term of terms) {
    if (haystack.includes(term)) hits += 1
  }
  return hits / terms.length
}

/**
 * Raw cosine similarity between two vectors.
 *
 * Unlike the retrieval score this is **not** normalized across the candidate set, so
 * its value means the same thing whether one candidate was retrieved or a hundred.
 *
 * @param left First vector.
 * @param right Second vector.
 * @returns Cosine in `[-1, 1]`; `0` when either vector is empty or the lengths differ.
 */
export function rawCosine(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

/** Resolved thresholds of the relevance anchor. */
export interface RelevanceAnchorConfig {
  /** Minimum share of query terms that must appear in the candidate. */
  minCoverage: number
  /** Conservative raw-cosine floor that applies when coverage fails. */
  minCosine: number
}

/** Defaults: a third of the query terms, or a clearly related embedding. */
export const DEFAULT_RELEVANCE_ANCHOR: RelevanceAnchorConfig = {
  minCoverage: 0.34,
  minCosine: 0.45,
}

/**
 * Whether a candidate is relevant enough to act on at all.
 *
 * @param terms Query terms from {@link queryTerms}.
 * @param text Candidate search text.
 * @param vector Raw cosine against the query, or `null` when no embedder ran.
 * @param config Resolved thresholds.
 * @returns `true` when either signal clears its floor.
 */
export function isAbsolutelyRelevant(
  terms: readonly string[],
  text: string,
  vector: number | null,
  config: RelevanceAnchorConfig = DEFAULT_RELEVANCE_ANCHOR,
): boolean {
  if (terms.length === 0) return false
  if (termCoverage(terms, text) >= config.minCoverage) return true
  if (vector !== null && vector >= config.minCosine) return true
  return false
}
