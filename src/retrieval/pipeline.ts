/**
 * The memory retrieval pipeline (design §9, R8, R10): the one path every search
 * takes, from query to ranked, hit-recorded memories.
 *
 * Order is fixed and each stage owns one decision:
 *
 *     hybrid FTS+vector → RRF → rerank (optional) → decay → MMR → threshold → top-k
 *
 * 1. `createHybridRetriever` fuses the FTS and vector candidate pools by
 *    reciprocal rank and normalizes the fused scores. Scope, project, kind,
 *    tier and status filters are applied inside both pools, so the absolute
 *    signal below is measured on the candidates the caller actually asked for.
 * 2. Reranking is optional and every failure falls back to the normalized
 *    fusion rows (the pipeline also guards the call itself, because a custom
 *    `Reranker` may fail outside the fallback contract).
 * 3. Decay rescales L2 scores by recency and importance — it only changes the
 *    ranking order, never whether a memory is relevant.
 * 4. MMR ranks the *full* candidate set (later stages decide what is cut), so a
 *    relevant but similar candidate is never dropped before the threshold.
 * 5. The relevance threshold compares the **pre-decay** score (the normalized
 *    fusion or rerank-blended score); survivors keep the MMR ranking (or plain
 *    score ordering when no vector was available) and the caller limit (or
 *    `retrieval.topK`) cuts the tail. A genuinely relevant but old memory
 *    therefore survives; only its reported score is decayed and its rank moves.
 *
 * L2 → L3 fallback is gated by an **absolute** signal, not by the normalized
 * fused score (R8): the normalized best candidate is always 1, so a threshold
 * on it can never recognise "nothing matched". A search consults L3 when L2
 * produced no result *or* when neither the FTS pool had any hit nor the best
 * raw vector cosine reached `retrieval.minVectorSimilarity`.
 *
 * L3 is a cold pool with different semantics (R10): cold memories are neither
 * decayed nor judged by the normalized threshold. They are candidates when an
 * absolute signal exists — an FTS hit or a raw cosine at/above
 * `minVectorSimilarity` — then reranked/blended, MMR-ranked and cut by `limit`.
 * If L3 carries no such signal, the search returns **empty items** with
 * `reason: 'no-relevant-signal'`; weak L2 results are never returned and
 * neither hits nor revivals are recorded. When a fallback L3 answer is
 * signalled, its ids are reported in `diagnostics.revivedFromL3`.
 *
 * Every returned memory is recorded as a single `tool` hit inside the
 * configured dedupe window (`tiers.hitDedupWindowMinutes`), including L3
 * revivals.
 *
 * Optional cold mirror (Task 19/M8): when a working LanceDB mirror is wired
 * (`deps.coldIndex`), the L3 vector *candidate ids* come from the mirror. Before
 * fusion the ids are re-checked against SQLite with the **same** scope/project/
 * kind/status/tier predicate as the L3 pool, and their score is the exact cosine
 * of the stored vector — the mirror's own distance is never a relevance gate
 * (R10). A mirror that is empty, stale, unhealthy, mismatched or failing hands
 * the pool back to the hybrid L3 scan and is reported through
 * `diagnostics.cold`; an empty mirror before the first dream is `cold-empty`,
 * not a fallback. L1/L2 never use the mirror, and the SQLite rows are still the
 * only source of text.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { Embedder } from '../model/embedding.ts'
import type { Reranker } from '../model/rerank.ts'
import { loadMemoriesByIds, recordHits } from '../store/hits.ts'
import { searchFts } from '../store/fts.ts'
import type { MemoryRow } from '../store/memories.ts'
import { nowMs } from '../util/time.ts'
import { PROJECT_INDEX_KIND } from '../constants.ts'
import type { ColdIndexHealth, ColdVectorIndex } from './cold-index.ts'
import { applyDecay } from './decay.ts'
import {
  createHybridRetriever,
  type HybridDiagnostics,
  type HybridFilter,
  type HybridItem,
} from './hybrid.ts'
import { applyMmr } from './mmr.ts'
import { rerankWithFallback } from './rerank.ts'
import { fuseRrf, isRelevant, normalizeScores } from './rrf.ts'
import { decodeVector, type VectorIndex } from './vectors.ts'
import { canAccessRow, type ActorPolicy } from '../access-policy.ts'

/** Resolved tuning for one pipeline instance. */
export interface PipelineConfig {
  /** Minimum pre-decay normalized/blended score treated as relevant (L2 only). */
  threshold: number
  /** Default result cap when the caller gives no limit. */
  topK: number
  /** Candidates requested from each pool before decay/MMR cut them down. */
  candidateLimit: number
  /** Recency half-life in days; `0` (or any non-positive value) disables decay. */
  decayHalfLifeDays: number
  /** Importance share of the decay factor, in `[0, 1]`. */
  importanceWeight: number
  /** MMR relevance/diversity trade-off, in `[0, 1]`. */
  mmrLambda: number
  /** Absolute vector cosine that counts as a relevant signal (R8 gate). */
  minVectorSimilarity: number
  /** Rerank share of the blended score, in `[0, 1]`. */
  blendWeight: number
  /**
   * Minutes inside which a repeat hit of the same memory and kind counts once
   * (`tiers.hitDedupWindowMinutes`); `0` disables deduplication.
   */
  hitDedupWindowMinutes?: number
}

/** Everything one pipeline instance reads. */
export interface PipelineDeps {
  /** Open memory database. */
  db: DatabaseSync
  /** Query embedder; `null`/`undefined` degrades to FTS-only retrieval. */
  embedder?: Embedder | null
  /** Vector index, normally `createBruteForceIndex({ signature })`. */
  vectorIndex: VectorIndex
  /**
   * Optional L3 vector mirror (Task 19/M8). When it is a working `lancedb`
   * index, the L3 pool ranks its vector candidates through the mirror and
   * fuses them with the L3 FTS pool; every failure or empty answer falls back
   * to the existing hybrid L3 scan. L1/L2 never use it.
   */
  coldIndex?: ColdVectorIndex
  /**
   * Milliseconds a mirror `health()` probe stays cached across searches. The
   * health call can count table rows, so probing it on every L2-answered search
   * would be wasteful; `0` disables caching (tests use that). Defaults to 5000.
   */
  coldHealthTtlMs?: number
  /**
   * Embedding signature MMR accepts; defaults to {@link VectorIndex.signature}.
   * Stored vectors with another signature are ignored for diversity, because
   * similarities across models are meaningless. `undefined` accepts every row.
   */
  signature?: string
  /** Rerank provider; `null`/`undefined` skips reranking (not a degradation). */
  reranker?: Reranker | null
  /** FTS search, normally `searchFts` itself. */
  searchFts: typeof searchFts
  /** Clock override for tests; defaults to `Date.now`. */
  now?: () => number
}

/** Candidate filters accepted by a search. */
export interface SearchFilter {
  /** Allowed memory scopes; omitted means every scope. */
  scopes?: string[]
  /** Restrict to one project key; `null`/`undefined` means every project. */
  projectKey?: string | null
  /** Restrict to one kind or a list of kinds, filtered inside both pools. */
  kind?: string | string[]
  /** Physical pools to search; omitted means the tier's natural pool. */
  pool?: string | string[]
  /** Status to consider; defaults to active. */
  status?: 'active' | 'archived' | 'all'
  /** Additional allowed project keys for actor ACLs. */
  projectKeys?: string[]
  /** Additional allowed visibilities for actor ACLs. */
  visibilities?: string[]
}

/** One search request. */
export interface SearchInput {
  /** Raw user query. */
  query: string
  /** Scope/project/kind/status narrowing. */
  filter?: SearchFilter
  /** Result cap; defaults to `retrieval.topK`. */
  limit?: number
  /** `false` skips the vector path explicitly (not a degradation). */
  useVector?: boolean
  /** Caller cancellation, forwarded to the providers. */
  signal?: AbortSignal
  /**
   * Restrict the search to one pool, without the L2 → L3 fallback. Used by the
   * `memory_search` tool's `tier` argument; omitted means the default pipeline.
   */
  tier?: 'L2' | 'L3'
  /** Server-derived actor policy; model arguments cannot forge this object. */
  accessPolicy?: ActorPolicy
}

/** One returned memory. */
export interface SearchItem {
  /** Memory id. */
  id: string
  /** One-line summary. */
  l0: string
  /** Structured overview. */
  l1: string
  /** Tier the memory was read from (2 or 3; L1 is never searched). */
  tier: number
  /** Ranking score: decayed for L2, the normalized/blended score for L3. */
  score: number
  /** Evidence identifier from provenance, when present. */
  evidenceId?: string
  /** Stable decision id (the memory id for decision rows). */
  decisionId?: string
  /** Layer that supplied the text match. */
  evidenceMatch?: 'summary' | 'evidence'
  /** Bounded original-evidence excerpt for evidence matches. */
  evidenceSnippet?: string
}

/** How one search behaved. */
export interface SearchDiagnostics {
  /** Pool the answer came from; L3 also when L3 was consulted and had no signal. */
  tier: 'L2' | 'L3'
  /** `true` when any pool degraded (embedding/vector) or rerank fell back. */
  degraded: boolean
  /** Credential-free degradation reasons, plus `no-relevant-signal` when empty. */
  reasons: string[]
  /** `true` when the L2 answer was missing or weak and L3 was searched. */
  l3Fallback: boolean
  /**
   * Absolute relevance signal of the L2 pool, or of the L3 pool when L2 was not
   * searched (explicit `tier: 'L3'`).
   */
  hasRelevantSignal: boolean
  /** Best raw cosine observed by the L2 pool (L3's when L2 was not searched). */
  maxVectorScore: number
  /** `true` when the L3 pool was searched. */
  l3Consulted: boolean
  /** `true` when L3 itself carried an absolute signal (false when not searched). */
  l3HasRelevantSignal: boolean
  /** Best raw cosine observed by the L3 pool; `0` when L3 was not searched. */
  l3MaxVectorScore: number
  /** Returned L3 ids of a signalled fallback; candidates for promotion back to L2. */
  revivedFromL3: string[]
  /**
   * Which cold-mirror path shaped the vector candidates (Task 19/M8):
   * `lancedb` served them, `fallback` was attempted and the hybrid L3 scan took
   * over, `empty` means the mirror is wired but holds no entries yet,
   * `bruteforce` is the dependency-free adapter (not served by retrieval), and
   * `off` means no cold index is configured.
   */
  cold: 'lancedb' | 'bruteforce' | 'fallback' | 'empty' | 'off'
}

/** The answer to one search. */
export interface SearchOutput {
  items: SearchItem[]
  diagnostics: SearchDiagnostics
}

/** One pool's processed result, before the L2/L3 decision. */
interface PoolResult {
  items: SearchItem[]
  ftsCount: number
  maxVectorScore: number
  hasRelevantSignal: boolean
  degraded: boolean
  reasons: string[]
  /** Cold-mirror path of this pool; see {@link SearchDiagnostics.cold}. */
  cold: SearchDiagnostics['cold']
}

/** Default results returned when the caller configures no usable `topK`. */
const DEFAULT_TOP_K = 20

/** Default candidate cap when the caller configures no usable value. */
const DEFAULT_CANDIDATE_LIMIT = 50

/** Default decay half-life when the caller configures no usable value. */
const DEFAULT_HALF_LIFE_DAYS = 30

/** Default importance weight when the caller configures no usable value. */
const DEFAULT_IMPORTANCE_WEIGHT = 0.2

/** Default MMR lambda when the caller configures no usable value. */
const DEFAULT_MMR_LAMBDA = 0.7

/** Default absolute vector-signal floor when the caller configures no value. */
const DEFAULT_MIN_VECTOR_SIMILARITY = 0.2

/** Default rerank blend weight when the caller configures no usable value. */
const DEFAULT_BLEND_WEIGHT = 0.6

/** Default hit dedupe window when the caller configures no usable value. */
const DEFAULT_HIT_DEDUPE_MINUTES = 30

/** Milliseconds in one minute; the configuration unit is minutes. */
const MINUTE_MS = 60_000

/** Diagnostic reason used when L3 was consulted and carried no absolute signal. */
const NO_RELEVANT_SIGNAL = 'no-relevant-signal'

/** Diagnostic reason used when the cold mirror was tried and the hybrid L3 pool took over. */
const COLD_FALLBACK = 'cold-fallback'

/** Evidence-layer projection attached to search results without returning full l2. */
function evidenceFields(row: MemoryRow, query: string): Pick<SearchItem, 'evidenceId' | 'decisionId' | 'evidenceMatch' | 'evidenceSnippet'> {
  const provenance = row.provenance !== null && typeof row.provenance === 'object' && !Array.isArray(row.provenance)
    ? row.provenance as Record<string, unknown> : {}
  const evidenceId = typeof provenance.evidenceId === 'string' ? provenance.evidenceId : undefined
  const evidence = row.l2 ?? (typeof provenance.grounding === 'string' ? provenance.grounding : '')
  const terms = query.trim().toLowerCase().split(/\s+/).filter((term) => term.length > 0)
  const lower = evidence.toLowerCase()
  const term = terms.find((entry) => lower.includes(entry))
  let evidenceSnippet: string | undefined
  if (term !== undefined) {
    const at = Math.max(0, lower.indexOf(term) - 60)
    evidenceSnippet = evidence.slice(at, at + 180).replace(/\s+/g, ' ').trim()
  }
  return {
    ...(evidenceId === undefined ? {} : { evidenceId }),
    ...(row.kind === 'decision' ? { decisionId: typeof provenance.decisionId === 'string' ? provenance.decisionId : row.id } : {}),
    evidenceMatch: term === undefined ? 'summary' : 'evidence',
    ...(evidenceSnippet === undefined ? {} : { evidenceSnippet }),
  }
}

/** Diagnostic reason used when the mirror reports itself stale or mismatched. */
const COLD_STALE = 'cold-stale'

/** Diagnostic reason used when the mirror is unusable (health failure). */
const COLD_UNHEALTHY = 'cold-unhealthy'

/** Diagnostic reason used when the mirror is wired but has no entries yet. */
const COLD_EMPTY = 'cold-empty'

/**
 * Diagnostic reason used when the mirror reports entries but its search returned
 * no ids. That is an anomaly (a populated table can answer), not the normal
 * pre-first-dream empty state.
 */
const COLD_SEARCH_EMPTY = 'cold-search-empty'

/** Candidates requested from the cold mirror before fusion and MMR. */
const COLD_CANDIDATE_LIMIT = 200

/**
 * Diagnostic reason used when the computed answer could not record its hits.
 *
 * The answer is still returned: the hit history is bookkeeping, and losing a
 * search result because the counter write failed would be strictly worse. The
 * reason is fixed and value-free (a database error text never travels).
 */
const HIT_RECORD_FAILED = 'hit-recording-failed'

/** Default mirror health-probe cache lifetime (see `PipelineDeps.coldHealthTtlMs`). */
const DEFAULT_COLD_HEALTH_TTL_MS = 5000

/** One hybrid-shaped pool, used to run the cold mirror through the same stages. */
interface HybridPool {
  items: HybridItem[]
  diagnostics: HybridDiagnostics
}

/** Outcome of one cold-mirror attempt for the L3 pool. */
interface ColdAttempt {
  /** The fused pool, or `null` when the hybrid L3 scan must take over. */
  pool: HybridPool | null
  /** `true` when the attempt failed (as opposed to returning nothing usable). */
  degraded: boolean
  /** Mirror path to report in the diagnostics. */
  cold: SearchDiagnostics['cold']
  /** Extra degradation reason, when the attempt explains itself. */
  reason?: string
  /** Query vector already paid for, reusable by the fallback. */
  vector?: Float32Array
  /** L3 FTS hits already paid for, reusable by the fallback. */
  ftsHits?: { id: string; score: number }[]
}

/** One SQLite row eligible to represent an L3 mirror candidate. */
interface ColdCandidateRow {
  id: string
  vector: Uint8Array | null
  embeddingSignature: string | null
}

/** Cosine-like score range helper: the mirror may return any finite value. */
interface ScoredId {
  id: string
  score: number
}

/**
 * Clamp a configured count to a positive integer.
 *
 * @param value Caller value, possibly missing or invalid.
 * @param fallback Value to use when `value` is not positive.
 * @returns A positive integer.
 */
function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback
  return Math.floor(value)
}

/**
 * Clamp a configured value to a non-negative number.
 *
 * `0` stays `0` here: it is the documented "disabled" value for both the decay
 * half-life and the hit dedupe window.
 *
 * @param value Caller value, possibly missing or invalid.
 * @param fallback Value to use when `value` is not finite or is negative.
 * @returns A finite non-negative number.
 */
function nonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback
  return value
}

/**
 * Clamp a configured unit value onto `[0, 1]`.
 *
 * @param value Caller value, possibly missing or invalid.
 * @param fallback Value to use when `value` is not finite.
 * @returns A finite number in `[0, 1]`.
 */
function clampUnit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Compare two ids so equal scores sort by id ascending.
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
 * Order rows by score descending, ties by id ascending.
 *
 * Used when the pool has no vector to diversify; MMR itself owns the order
 * whenever it runs.
 *
 * @param rows Rows to order; the input is not mutated.
 * @returns A new array in deterministic relevance order.
 */
function sortByScore<T extends { id: string; score: number }>(rows: T[]): T[] {
  return rows
    .slice()
    .sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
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
 * Euclidean norm of one vector.
 *
 * @param vector Vector to measure.
 * @returns Its length; `0` for an all-zero vector.
 */
function normOf(vector: Float32Array): number {
  let sum = 0
  for (let index = 0; index < vector.length; index += 1) sum += vector[index] * vector[index]
  return Math.sqrt(sum)
}

/**
 * Cosine similarity between a query and one stored vector.
 *
 * Used instead of a mirror adapter's own distance/score so the R10 absolute
 * signal is measured on authoritative SQLite vectors.
 *
 * @param query Query vector.
 * @param queryNorm Precomputed norm of the query.
 * @param stored Stored vector, same length as the query.
 * @param storedNorm Precomputed norm of the stored vector.
 * @returns Cosine in `[-1, 1]`, clamped against float32 rounding.
 */
function cosineSimilarity(
  query: Float32Array,
  queryNorm: number,
  stored: Float32Array,
  storedNorm: number,
): number {
  if (queryNorm === 0 || storedNorm === 0) return 0
  let dot = 0
  for (let index = 0; index < query.length; index += 1) dot += query[index] * stored[index]
  const score = dot / (queryNorm * storedNorm)
  if (!Number.isFinite(score)) return 0
  return Math.min(1, Math.max(-1, score))
}

/**
 * Read the vector size out of an embedding signature.
 *
 * @param signature `${protocol}|${model}|${dim}` signature, when known.
 * @returns The declared size, or `undefined` when it cannot be read.
 */
function dimensionFromSignature(signature: string | null): number | undefined {
  if (typeof signature !== 'string') return undefined
  const separator = signature.lastIndexOf('|')
  if (separator < 0) return undefined
  const tail = signature.slice(separator + 1)
  if (!/^\d+$/.test(tail)) return undefined
  const dimension = Number.parseInt(tail, 10)
  return dimension > 0 ? dimension : undefined
}

/**
 * Load the mirror candidate ids that are still eligible for the L3 pool.
 *
 * This is the filter the review found missing: the mirror is only an id cache,
 * so every id it returns must satisfy the **same** scope/project/kind/status/
 * tier predicate the SQLite L3 pool applies. One query keeps the bound small
 * (at most {@link COLD_CANDIDATE_LIMIT} ids) and lets SQLite do the filtering.
 *
 * @param db Open memory database.
 * @param ids Candidate ids returned by the mirror.
 * @param filter L3 pool filter (scopes/projectKey/kind/status).
 * @returns Eligible rows with their stored vector and signature.
 */
function loadColdCandidates(
  db: DatabaseSync,
  ids: string[],
  filter: HybridFilter,
): ColdCandidateRow[] {
  if (ids.length === 0) return []
  const conditions = [`id IN (${ids.map(() => '?').join(', ')})`, 'tier = 3']
  const parameters: Array<string | number> = [...ids]

  if (filter.scopes !== undefined && filter.scopes.length > 0) {
    conditions.push(`scope IN (${filter.scopes.map(() => '?').join(', ')})`)
    parameters.push(...filter.scopes)
  }
  if (filter.projectKey !== undefined && filter.projectKey !== null) {
    conditions.push('project_key = ?')
    parameters.push(filter.projectKey)
  }
  const projectKeys = (filter as HybridFilter & { projectKeys?: string[] }).projectKeys
  if (projectKeys !== undefined && projectKeys.length > 0) {
    conditions.push(`(project_key IS NULL OR project_key IN (${projectKeys.map(() => '?').join(', ')}))`)
    parameters.push(...projectKeys)
  }
  const visibilities = (filter as HybridFilter & { visibilities?: string[] }).visibilities
  if (visibilities !== undefined) {
    if (visibilities.length === 0) return []
    conditions.push(`visibility IN (${visibilities.map(() => '?').join(', ')})`)
    parameters.push(...visibilities)
  }
  const kinds =
    filter.kind === undefined ? undefined : Array.isArray(filter.kind) ? filter.kind : [filter.kind]
  if (kinds !== undefined && kinds.length > 0) {
    conditions.push(`kind IN (${kinds.map(() => '?').join(', ')})`)
    parameters.push(...kinds)
  }
  const excluded =
    filter.excludeKind === undefined
      ? undefined
      : Array.isArray(filter.excludeKind)
        ? filter.excludeKind
        : [filter.excludeKind]
  if (excluded !== undefined && excluded.length > 0) {
    conditions.push(`kind NOT IN (${excluded.map(() => '?').join(', ')})`)
    parameters.push(...excluded)
  }
  const pools = filter.pool === undefined ? undefined : Array.isArray(filter.pool) ? filter.pool : [filter.pool]
  if (pools !== undefined && pools.length > 0) {
    conditions.push(`pool IN (${pools.map(() => '?').join(', ')})`)
    parameters.push(...pools)
  }
  // Archived rows are excluded by default, exactly like the FTS and vector
  // pools; `all` is the only value that disables the status condition.
  const status = filter.status ?? 'active'
  if (status !== 'all') {
    conditions.push('status = ?')
    parameters.push(status)
  }

  const rows = db
    .prepare(
      `SELECT id, vector, embedding_signature FROM memories WHERE ${conditions.join(' AND ')}`,
    )
    .all(...parameters) as Array<Record<string, SQLOutputValue>>
  return rows.map((row) => ({
    id: typeof row.id === 'string' ? row.id : String(row.id ?? ''),
    vector: row.vector instanceof Uint8Array ? row.vector : null,
    embeddingSignature: typeof row.embedding_signature === 'string' ? row.embedding_signature : null,
  }))
}

/**
 * Build the retrieval pipeline for one database and provider set.
 *
 * The pipeline is stateless beyond its resolved tuning: every search reads the
 * database it is handed, so one instance can serve every agent in the plugin.
 * Provider failures never propagate; they surface as `diagnostics.degraded` and
 * the search continues with whatever pool still works.
 *
 * @param deps Database, FTS search, vector index, providers and clock.
 * @param config Resolved retrieval/rerank thresholds and tuning.
 * @returns An object whose `search` runs the complete pipeline.
 */
export function createPipeline(
  deps: PipelineDeps,
  config: PipelineConfig,
): { search(input: SearchInput): Promise<SearchOutput> } {
  const topK = positiveInteger(config.topK, DEFAULT_TOP_K)
  const candidateLimit = positiveInteger(config.candidateLimit, DEFAULT_CANDIDATE_LIMIT)
  const threshold = Number.isFinite(config.threshold) ? config.threshold : 0
  // A configured 0 is "no decay", not "use the default"; only missing,
  // negative or non-finite values fall back to the documented half-life.
  const decayHalfLifeDays = nonNegative(config.decayHalfLifeDays, DEFAULT_HALF_LIFE_DAYS)
  const importanceWeight = clampUnit(config.importanceWeight, DEFAULT_IMPORTANCE_WEIGHT)
  const mmrLambda = clampUnit(config.mmrLambda, DEFAULT_MMR_LAMBDA)
  const minVectorSimilarity = clampUnit(config.minVectorSimilarity, DEFAULT_MIN_VECTOR_SIMILARITY)
  const blendWeight = clampUnit(config.blendWeight, DEFAULT_BLEND_WEIGHT)
  const dedupeWindowMs = Math.floor(
    nonNegative(config.hitDedupWindowMinutes, DEFAULT_HIT_DEDUPE_MINUTES) * MINUTE_MS,
  )
  const reranker = deps.reranker ?? null
  const clock = deps.now ?? nowMs
  const expectedSignature = deps.signature ?? deps.vectorIndex.signature

  // The pipeline owns the relevance decision: hybrid must hand over every
  // candidate (threshold 0) so rerank/decay/MMR run before the configured
  // threshold is applied on the final scale.
  const hybrid = createHybridRetriever({
    db: deps.db,
    searchFts: deps.searchFts,
    vectorIndex: deps.vectorIndex,
    embedder: deps.embedder ?? null,
    threshold: 0,
    options: { ftsLimit: candidateLimit, vectorLimit: candidateLimit },
  })

  // The cold mirror only ever serves L3. A `bruteforce` adapter is the factory's
  // dependency-free fallback; retrieval keeps the existing hybrid L3 vector scan
  // (which is already an exact brute-force scan over SQLite) instead of paying
  // for a redundant in-memory copy. The resolved kind is preferred; the facade's
  // expected kind is only a placeholder until the first health probe resolves it.
  const configuredCold = (): SearchDiagnostics['cold'] => {
    if (deps.coldIndex === undefined) return 'off'
    return deps.coldIndex.kind === 'lancedb' ? 'lancedb' : 'bruteforce'
  }
  const coldHealthTtlMs = nonNegative(deps.coldHealthTtlMs, DEFAULT_COLD_HEALTH_TTL_MS)
  // The dimension this search/vector index speaks. A mirror written for another
  // dimension can never answer this query, regardless of what it claims.
  const pipelineDim = dimensionFromSignature(expectedSignature ?? null)
  let coldHealthCache: { at: number; health: ColdIndexHealth; version: number } | undefined
  let coldHealthFailure: { at: number; error: unknown; version: number } | undefined

  /** Forget a cached mirror probe (after a failed attempt or a sync). */
  function resetColdHealthCache(): void {
    coldHealthCache = undefined
    coldHealthFailure = undefined
  }

  /**
   * Read the mirror health, caching the probe briefly.
   *
   * The LanceDB health call can open and count table rows, so an L2-answered
   * search must not pay for it again. The snapshot is tied to the adapter's
   * write generation: a dream sync changes the mirror immediately, and the next
   * search must observe the new state instead of serving a healthy snapshot that
   * expired only after {@link PipelineDeps.coldHealthTtlMs}. Failures are cached
   * for the same window so a crashed native module is not re-probed on every
   * search; any failed attempt below resets the cache so the next search observes
   * a recovered mirror.
   *
   * @returns The current health snapshot.
   * @throws Whatever the adapter throws; the caller degrades.
   */
  async function coldHealth(): Promise<ColdIndexHealth> {
    const now = clock()
    const version = deps.coldIndex!.version
    if (coldHealthCache !== undefined) {
      if (
        coldHealthCache.version === version &&
        coldHealthTtlMs > 0 &&
        now - coldHealthCache.at < coldHealthTtlMs
      ) {
        return coldHealthCache.health
      }
      coldHealthCache = undefined
    }
    if (coldHealthFailure !== undefined) {
      if (
        coldHealthFailure.version === version &&
        coldHealthTtlMs > 0 &&
        now - coldHealthFailure.at < coldHealthTtlMs
      ) {
        throw coldHealthFailure.error
      }
      coldHealthFailure = undefined
    }
    try {
      const health = await deps.coldIndex!.health()
      coldHealthCache = { at: now, health, version }
      return health
    } catch (error) {
      coldHealthFailure = { at: now, error, version }
      throw error
    }
  }

  /**
   * Rank the L3 pool through the cold mirror and the L3 FTS pool.
   *
   * The mirror is only an **id source**. Before fusion every candidate id is
   * loaded in one SQL query that carries the same scope/project/kind/status/tier
   * predicate as the L3 pool, and the candidate score is recomputed as the exact
   * cosine of the vector stored in SQLite. That keeps three promises:
   *
   * 1. a search filter can never be bypassed by a mirror row from another scope
   *    or project (the mirror may be stale or simply broader than the filter);
   * 2. the R10 absolute signal is measured on the authoritative vectors, not on
   *    LanceDB's unverified `_distance` approximation;
   * 3. an archived/promoted/deleted row never reaches fusion, so it cannot
   *    consume the caller's result quota.
   *
   * Failure is a normal outcome: a missing embedder, a provider error, a stale
   * or unhealthy mirror, a signature/dimension mismatch, an exception or an
   * empty mirror answer all return `pool: null` so the caller falls back to the
   * hybrid L3 scan without losing a match. The attempt reports the exact reason
   * so diagnostics distinguish `cold-empty` (normal before the first dream) from
   * `cold-search-empty` (a mirror that holds entries but returned no ids) and
   * from `cold-fallback`/`cold-stale`/`cold-unhealthy`.
   *
   * @param input Caller search input (query, filters and signal).
   * @param filter L3 pool filter, shared with the hybrid FTS/vector pools.
   * @returns The fused pool, or `null` with the reason when unusable.
   */
  async function retrieveCold(
    input: SearchInput,
    filter: HybridFilter,
  ): Promise<ColdAttempt> {
    const coldIndex = deps.coldIndex
    const embedder = deps.embedder ?? null
    if (coldIndex === undefined) return { pool: null, degraded: false, cold: 'off' }
    if (embedder === null) {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_FALLBACK }
    }

    let health: ColdIndexHealth
    try {
      health = await coldHealth()
    } catch {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_UNHEALTHY }
    }
    if (health.kind !== 'lancedb') {
      // The wired adapter is not the served backend (the dependency-free
      // fallback of an explicit `lancedb` request, for instance): keep the
      // existing hybrid L3 scan and report the resolved kind.
      return {
        pool: null,
        degraded: false,
        cold: health.kind === 'bruteforce' ? 'bruteforce' : 'off',
      }
    }
    if (health.stale) {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_STALE }
    }
    if (!health.ok) {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_UNHEALTHY }
    }
    if (health.entries === 0) {
      // Normal before the first dream: no fallback, no degradation. `health()`
      // verifies the persisted table, so this is a truly empty mirror — a fresh
      // process over a populated one reports its real count instead. The hybrid
      // scan still finds L3 vectors the mirror has not mirrored yet.
      return { pool: null, degraded: false, cold: 'empty', reason: COLD_EMPTY }
    }

    // A mirror written by another model or dimension cannot answer this query.
    const expected = expectedSignature ?? null
    if (health.signature !== null && expected !== null && health.signature !== expected) {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_STALE }
    }
    const healthDim = health.dim ?? dimensionFromSignature(health.signature)

    let vector: Float32Array
    try {
      const values = await embedder.embedOne(input.query, {
        inputType: 'query',
        signal: input.signal,
      })
      if (!Array.isArray(values) || values.length === 0) {
        return { pool: null, degraded: true, cold: 'fallback', reason: COLD_FALLBACK }
      }
      vector = Float32Array.from(values)
    } catch {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_FALLBACK }
    }
    if (pipelineDim !== undefined && vector.length !== pipelineDim) {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_STALE }
    }
    if (healthDim !== null && healthDim !== undefined && vector.length !== healthDim) {
      return { pool: null, degraded: true, cold: 'fallback', reason: COLD_STALE }
    }

    // The L3 FTS pool is needed whether the mirror answers or the fallback takes
    // over, so it is computed once here and handed to the hybrid retriever if
    // the mirror cannot answer. Reusing it halves the L3 search cost and keeps
    // one consistent candidate set across the two paths.
    const ftsHits = deps.searchFts(deps.db, input.query, {
      scopes: filter.scopes,
      projectKey: filter.projectKey,
      kind: filter.kind,
      excludeKind: filter.excludeKind,
      tiers: filter.tiers,
      status: filter.status ?? 'active',
      limit: candidateLimit,
    })

    let hits: ScoredId[]
    try {
      hits = await coldIndex.search(vector, {
        limit: COLD_CANDIDATE_LIMIT,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch {
      // The adapter already recorded its own health; the pipeline only needs to
      // know that this pool cannot answer. Drop the cached health so a repaired
      // mirror is observed on the next search.
      resetColdHealthCache()
      return {
        pool: null,
        degraded: true,
        cold: 'fallback',
        reason: COLD_FALLBACK,
        vector,
        ftsHits,
      }
    }
    if (hits.length === 0) {
      // The mirror reports entries, so an empty answer is an anomaly rather than
      // the normal pre-first-dream state: fall back and say so distinctly.
      return {
        pool: null,
        degraded: true,
        cold: 'fallback',
        reason: COLD_SEARCH_EMPTY,
        vector,
        ftsHits,
      }
    }

    // A mirror written incrementally can hold the same id twice (the LanceDB
    // `add` fallback has no uniqueness); keep one candidate per id.
    const candidateIds = [...new Set(hits.map((hit) => hit.id))]
    const rows = loadColdCandidates(deps.db, candidateIds, filter)
    const queryNorm = normOf(vector)
    const coldHits: ScoredId[] = []
    let skippedSignature = 0
    for (const row of rows) {
      if (expected !== null && row.embeddingSignature !== expected) {
        skippedSignature += 1
        continue
      }
      if (row.vector === null || row.vector.byteLength === 0) {
        skippedSignature += 1
        continue
      }
      let stored: Float32Array
      try {
        stored = decodeVector(
          Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength),
        )
      } catch {
        skippedSignature += 1
        continue
      }
      if (stored.length !== vector.length) {
        skippedSignature += 1
        continue
      }
      const storedNorm = normOf(stored)
      // A zero-norm vector has no direction; it cannot be ranked honestly.
      if (storedNorm === 0) continue
      coldHits.push({ id: row.id, score: cosineSimilarity(vector, queryNorm, stored, storedNorm) })
    }
    coldHits.sort((left, right) => right.score - left.score || compareIds(left.id, right.id))

    const fused = fuseRrf([ftsHits, coldHits])
    const fusedById = new Map(fused.map((row) => [row.id, row]))
    const items: HybridItem[] = normalizeScores(fused.map((row) => ({ id: row.id, score: row.score })))
      .filter((row) => isRelevant(row.score, 0, false))
      .map((row) => ({
        id: row.id,
        score: row.score,
        components: fusedById.get(row.id)?.components ?? [],
      }))
      .sort(
        (left, right) =>
          right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      )
      .slice(0, candidateLimit)

    return {
      pool: {
        items,
        diagnostics: {
          ftsCount: ftsHits.length,
          vectorCount: coldHits.length,
          // The exact cosine of the stored vector, never the adapter score.
          maxVectorScore: coldHits.reduce((best, hit) => Math.max(best, hit.score), 0),
          scanned: hits.length,
          skippedSignature,
          degraded: false,
          reasons: [],
        },
      },
      degraded: false,
      cold: 'lancedb',
    }
  }

  /**
   * Decode the stored embeddings of the candidates that have one.
   *
   * A missing, unreadable or stale-model vector simply leaves the id out of the
   * map; MMR treats such a candidate as similarity 0 (and the stage is skipped
   * entirely when no candidate has a usable vector). The signature check is
   * what keeps MMR from measuring distances between different vector spaces.
   *
   * @param rows Candidates with ids.
   * @param rowsById Loaded memory metadata.
   * @returns Decoded embeddings addressed by memory id.
   */
  function readVectors(
    rows: { id: string }[],
    rowsById: Map<string, MemoryRow>,
  ): Map<string, Float32Array> {
    const vectors = new Map<string, Float32Array>()
    for (const row of rows) {
      const meta = rowsById.get(row.id)
      if (meta === undefined) continue
      if (expectedSignature !== undefined && meta.embeddingSignature !== expectedSignature) {
        continue
      }
      const bytes = meta.vector
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) continue
      try {
        vectors.set(
          row.id,
          decodeVector(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
        )
      } catch {
        // An unreadable blob is treated like a missing vector.
      }
    }
    return vectors
  }

  /**
   * Run one candidate pool through fusion, rerank and MMR, then apply the
   * pool's own relevance rule.
   *
   * L2: decay for ordering, then the pre-decay threshold, then the limit.
   * L3: no decay and no normalized threshold (the caller gates on the absolute
   * signal), only ranking and the limit.
   *
   * @param tier Tier number to search (2 or 3).
   * @param input Caller search input.
   * @param limit Resolved result cap.
   * @returns The pool's items plus the signals the fallback gate needs.
   */
  async function runPool(
    tier: 2 | 3,
    input: SearchInput,
    limit: number,
  ): Promise<PoolResult> {
    const filter: HybridFilter & { projectKeys?: string[]; visibilities?: string[] } = {
      scopes: input.filter?.scopes,
      projectKey: input.filter?.projectKey,
      kind: input.filter?.kind,
      excludeKind: input.filter?.kind === undefined ? PROJECT_INDEX_KIND : undefined,
      pool: input.filter?.pool ?? (tier === 3 ? ['cold', 'active'] : ['active']),
      tiers: [tier],
      status: input.filter?.status,
      ...(input.accessPolicy === undefined ? {} : {
        projectKeys: input.accessPolicy.projectKeys,
        visibilities: input.accessPolicy.visibilities,
      }),
    }
    const opts = { limit: candidateLimit, useVector: input.useVector, signal: input.signal }

    let cold: SearchDiagnostics['cold'] = configuredCold()
    let coldDegraded = false
    const coldReasons: string[] = []
    let retrieval: HybridPool
    if (tier === 3 && deps.coldIndex !== undefined && input.useVector !== false) {
      const attempt = await retrieveCold(input, filter)
      cold = attempt.cold
      if (attempt.pool !== null) {
        retrieval = attempt.pool
      } else {
        coldDegraded = attempt.degraded
        if (attempt.reason !== undefined) coldReasons.push(attempt.reason)
        // The attempt already paid for the query embedding and the L3 FTS
        // results; hand them to the fallback instead of embedding again.
        retrieval = await hybrid.retrieve(input.query, filter, {
          ...opts,
          ...(attempt.vector === undefined ? {} : { queryVector: attempt.vector }),
          ...(attempt.ftsHits === undefined ? {} : { ftsHits: attempt.ftsHits }),
        })
      }
    } else {
      retrieval = await hybrid.retrieve(input.query, filter, opts)
    }

    const reasons = [...retrieval.diagnostics.reasons]
    for (const reason of coldReasons) {
      if (!reasons.includes(reason)) reasons.push(reason)
    }
    let degraded = retrieval.diagnostics.degraded || coldDegraded
    let scored: { id: string; score: number }[] = retrieval.items.map((item) => ({
      id: item.id,
      score: item.score,
    }))

    const rowsById = new Map<string, MemoryRow>()
    for (const row of loadMemoriesByIds(
      deps.db,
      scored.map((entry) => entry.id),
    )) {
      rowsById.set(row.id, row)
    }

    // The pool is filtered **before** rerank/decay/MMR and the caller's limit.
    // A mirror row can be archived, promoted to L2 or deleted after the sync;
    // letting such an id survive until after `slice(0, limit)` would let it
    // consume the result quota and turn a valid active match into an empty
    // answer. The hybrid pools already apply this predicate in SQL, so this is
    // defensive for them and authoritative for the cold path.
    const status = input.filter?.status ?? 'active'
    const scopes = input.filter?.scopes
    const projectKey = input.filter?.projectKey ?? null
    const kinds =
      input.filter?.kind === undefined
        ? undefined
        : Array.isArray(input.filter.kind)
          ? input.filter.kind
          : [input.filter.kind]
    scored = scored.filter((entry) => {
      const meta = rowsById.get(entry.id)
      if (meta === undefined) return false
      if (meta.tier !== tier) return false
      if (status !== 'all' && meta.status !== status) return false
      if (scopes !== undefined && scopes.length > 0 && !scopes.includes(meta.scope)) return false
      if (projectKey !== null && meta.projectKey !== projectKey) return false
      if (kinds !== undefined && kinds.length > 0 && !kinds.includes(meta.kind)) return false
      if (input.filter?.projectKeys !== undefined && meta.projectKey !== null && !input.filter.projectKeys.includes(meta.projectKey)) return false
      if (input.filter?.visibilities !== undefined && !input.filter.visibilities.includes(meta.visibility)) return false
      if (input.accessPolicy !== undefined && !canAccessRow(input.accessPolicy, meta)) return false
      return true
    })

    if (reranker !== null && scored.length > 0) {
      const documents = new Map<string, string>()
      for (const entry of scored) {
        const meta = rowsById.get(entry.id)
        if (meta !== undefined) documents.set(entry.id, meta.l0)
      }
      try {
        const blended = await rerankWithFallback({
          fused: scored,
          query: input.query,
          documents,
          reranker,
          weight: blendWeight,
          signal: input.signal,
        })
        scored = blended.rows
        if (blended.fallback) {
          degraded = true
          if (blended.reason !== undefined) reasons.push(blended.reason)
        }
      } catch (error) {
        // A custom Reranker outside the adapter contract may still throw.
        degraded = true
        reasons.push(`rerank failed: ${messageOf(error)}`)
      }
    }

    // The threshold is defined on this pre-decay scale (normalized fusion or
    // rerank blend); decay below must not turn a relevant memory irrelevant.
    const preDecay = new Map(scored.map((entry) => [entry.id, entry.score]))

    let ranked: { id: string; score: number }[]
    if (tier === 2) {
      const now = clock()
      const decayed = applyDecay(
        scored.map((entry) => {
          const meta = rowsById.get(entry.id)
          return {
            id: entry.id,
            score: entry.score,
            importance: meta?.importance ?? 0.5,
            updatedAt: meta?.updatedAt ?? now,
          }
        }),
        now,
        { halfLifeDays: decayHalfLifeDays, importanceWeight },
      )
      const vectors = readVectors(decayed, rowsById)
      ranked = vectors.size === 0 ? sortByScore(decayed) : applyMmr(decayed, vectors, mmrLambda)
    } else {
      // Cold memories are not decayed: they are judged by the absolute signal
      // in `search`, and their ranking is the normalized/blended match score.
      const vectors = readVectors(scored, rowsById)
      ranked = vectors.size === 0 ? sortByScore(scored) : applyMmr(scored, vectors, mmrLambda)
    }

    const rerankEnabled = reranker !== null
    const relevant =
      tier === 2
        ? ranked.filter((entry) =>
            isRelevant(preDecay.get(entry.id) ?? 0, threshold, rerankEnabled),
          )
        : ranked

    const items: SearchItem[] = []
    // Every scored id survived the pool filter above, so taking the top `limit`
    // cannot be starved by an ineligible row.
    for (const entry of relevant.slice(0, limit)) {
      const meta = rowsById.get(entry.id)
      if (meta === undefined) continue
      items.push({
        id: meta.id,
        l0: meta.l0,
        l1: meta.l1,
        tier: meta.tier,
        score: entry.score,
        ...evidenceFields(meta, input.query),
      })
    }

    return {
      items,
      ftsCount: retrieval.diagnostics.ftsCount,
      maxVectorScore: retrieval.diagnostics.maxVectorScore,
      // The signal is measured on rows that survived the pool filter: a pool
      // whose only candidates vanished from SQLite has no signal to report.
      hasRelevantSignal:
        scored.length > 0 &&
        (retrieval.diagnostics.ftsCount > 0 ||
          retrieval.diagnostics.maxVectorScore >= minVectorSimilarity),
      degraded,
      reasons,
      cold,
    }
  }

  /**
   * Search the memory store.
   *
   * @param input Query, filters, limit and cancellation signal.
   * @returns Ranked items plus degradation and fallback diagnostics.
   */
  async function search(input: SearchInput): Promise<SearchOutput> {
    const limit = positiveInteger(input.limit, topK)
    const pool = input.tier

    const l2 = pool === 'L3' ? undefined : await runPool(2, input, limit)
    const needsL3 =
      pool === 'L3' ||
      (pool !== 'L2' &&
        (l2 === undefined || l2.items.length === 0 || !l2.hasRelevantSignal))
    const l3 = needsL3 ? await runPool(3, input, limit) : undefined

    let degraded = (l2?.degraded ?? false) || (l3?.degraded ?? false)
    const reasons: string[] = []
    for (const result of [l2, l3]) {
      if (result === undefined) continue
      for (const reason of result.reasons) {
        if (!reasons.includes(reason)) reasons.push(reason)
      }
    }

    // The absolute-signal gate is the only relevance judgment L3 receives
    // (R10): without it the search answers nothing rather than returning weak
    // L2 candidates, and no hit or revival is recorded.
    let items: SearchItem[] = []
    let revivedFromL3: string[] = []
    if (l3 !== undefined) {
      if (l3.hasRelevantSignal) {
        items = l3.items
        if (pool !== 'L3') revivedFromL3 = l3.items.map((item) => item.id)
      } else {
        reasons.push(NO_RELEVANT_SIGNAL)
      }
    } else {
      items = l2?.items ?? []
    }

    const hitNow = clock()
    try {
      // One transaction for the whole result page: a hit that cannot be
      // recorded must never cost the caller an answer that was already
      // computed, so the failure degrades the result instead.
      recordHits(deps.db, items, 'tool', { now: hitNow, dedupeWindowMs })
    } catch {
      degraded = true
      if (!reasons.includes(HIT_RECORD_FAILED)) reasons.push(HIT_RECORD_FAILED)
    }

    // `l2 ?? l3`: when L2 was searched its signal is the R8 evidence, even if
    // L3 ended up answering; an explicit L3 search reports L3's own signal.
    const primary = l2 ?? l3

    return {
      items,
      diagnostics: {
        tier: l3 !== undefined ? 'L3' : 'L2',
        degraded,
        reasons,
        l3Fallback: pool !== 'L3' && needsL3,
        hasRelevantSignal: primary?.hasRelevantSignal ?? false,
        maxVectorScore: primary?.maxVectorScore ?? 0,
        l3Consulted: l3 !== undefined,
        l3HasRelevantSignal: l3?.hasRelevantSignal ?? false,
        l3MaxVectorScore: l3?.maxVectorScore ?? 0,
        revivedFromL3,
        cold: l3?.cold ?? configuredCold(),
      },
    }
  }

  return { search }
}
