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
 * (`deps.coldIndex.kind === 'lancedb'`), the L3 vector candidates come from the
 * mirror and are fused with the L3 FTS pool by the same RRF; a mirror that
 * fails or answers nothing hands the pool back to the hybrid L3 scan and is
 * reported as `cold-fallback`. L1/L2 never use the mirror, and the SQLite rows
 * are still the only source of text.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Embedder } from '../model/embedding.ts'
import type { Reranker } from '../model/rerank.ts'
import { loadMemoriesByIds, recordHit } from '../store/hits.ts'
import { searchFts } from '../store/fts.ts'
import type { MemoryRow } from '../store/memories.ts'
import { nowMs } from '../util/time.ts'
import type { ColdVectorIndex } from './cold-index.ts'
import { applyDecay } from './decay.ts'
import {
  createHybridRetriever,
  type HybridDiagnostics,
  type HybridItem,
} from './hybrid.ts'
import { applyMmr } from './mmr.ts'
import { rerankWithFallback } from './rerank.ts'
import { fuseRrf, isRelevant, normalizeScores } from './rrf.ts'
import { decodeVector, type VectorIndex } from './vectors.ts'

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
  /** Status to consider; defaults to active. */
  status?: 'active' | 'archived' | 'all'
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
  /** Source pointer, when the memory records one. */
  provenance: unknown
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
   * over, `bruteforce` is the dependency-free mirror (the hybrid path is kept),
   * and `off` means no cold index is configured.
   */
  cold: 'lancedb' | 'bruteforce' | 'fallback' | 'off'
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

/** Candidates requested from the cold mirror before fusion and MMR. */
const COLD_CANDIDATE_LIMIT = 200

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

  // The cold mirror only ever serves L3. `bruteforce` keeps the existing hybrid
  // vector scan (the in-memory index is a fallback, not a second implementation
  // of the L3 pool), so this is the mode diagnostics report when it is unused.
  const configuredCold: SearchDiagnostics['cold'] =
    deps.coldIndex === undefined || deps.coldIndex.kind === 'unavailable'
      ? 'off'
      : deps.coldIndex.kind === 'lancedb'
        ? 'lancedb'
        : 'bruteforce'

  /**
   * Rank the L3 pool through the cold mirror and the L3 FTS pool.
   *
   * The mirror is only an id source: the caller still loads every row from
   * SQLite, so a stale mirror can add a row that no longer exists (dropped on
   * load) but can never invent content. Fusion reuses {@link fuseRrf} with the
   * same `[fts, vector]` order the hybrid retriever uses, which keeps the fused
   * score on the same normalized `[0, 1]` scale the later stages expect.
   *
   * Failure is a normal outcome: a missing embedder, a provider error, a mirror
   * exception, or an empty mirror answer all return `pool: null` so the caller
   * falls back to the hybrid L3 scan without losing a match.
   *
   * @param input Caller search input (query, filters and signal).
   * @returns The fused pool, or `null` with the degradation flag when unusable.
   */
  async function retrieveCold(input: SearchInput): Promise<ColdAttempt> {
    const coldIndex = deps.coldIndex
    const embedder = deps.embedder ?? null
    if (coldIndex === undefined || embedder === null) return { pool: null, degraded: true }

    let values: number[]
    try {
      values = await embedder.embedOne(input.query, { inputType: 'query', signal: input.signal })
    } catch {
      return { pool: null, degraded: true }
    }
    if (!Array.isArray(values) || values.length === 0) return { pool: null, degraded: true }

    let hits: { id: string; score: number }[]
    try {
      hits = await coldIndex.search(Float32Array.from(values), {
        limit: COLD_CANDIDATE_LIMIT,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch {
      // The adapter already recorded its own health; the pipeline only needs to
      // know that this pool cannot answer.
      return { pool: null, degraded: true }
    }
    if (hits.length === 0) return { pool: null, degraded: false }

    const ftsHits = deps.searchFts(deps.db, input.query, {
      scopes: input.filter?.scopes,
      projectKey: input.filter?.projectKey,
      kind: input.filter?.kind,
      tiers: [3],
      status: input.filter?.status ?? 'active',
      limit: candidateLimit,
    })

    // A mirror written incrementally can hold the same id twice (the LanceDB
    // `add` fallback has no uniqueness), so keep the best score per id before
    // RRF: a duplicate would otherwise contribute twice to one rank.
    const bestById = new Map<string, number>()
    for (const hit of hits) {
      if (!Number.isFinite(hit.score)) continue
      const previous = bestById.get(hit.id)
      if (previous === undefined || hit.score > previous) bestById.set(hit.id, hit.score)
    }
    const coldHits = [...bestById.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((left, right) => right.score - left.score || compareIds(left.id, right.id))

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
          maxVectorScore: coldHits.reduce((best, hit) => Math.max(best, hit.score), 0),
          scanned: coldHits.length,
          skippedSignature: 0,
          degraded: false,
          reasons: [],
        },
      },
      degraded: false,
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
    const filter = {
      scopes: input.filter?.scopes,
      projectKey: input.filter?.projectKey,
      kind: input.filter?.kind,
      tiers: [tier],
      status: input.filter?.status,
    }
    const opts = { limit: candidateLimit, useVector: input.useVector, signal: input.signal }

    let cold = configuredCold
    let coldDegraded = false
    let retrieval: HybridPool
    if (tier === 3 && deps.coldIndex !== undefined && deps.coldIndex.kind === 'lancedb' && input.useVector !== false) {
      const attempt = await retrieveCold(input)
      if (attempt.pool !== null) {
        retrieval = attempt.pool
        cold = 'lancedb'
      } else {
        retrieval = await hybrid.retrieve(input.query, filter, opts)
        cold = 'fallback'
        coldDegraded = attempt.degraded
      }
    } else {
      retrieval = await hybrid.retrieve(input.query, filter, opts)
    }

    const reasons = [...retrieval.diagnostics.reasons]
    if (cold === 'fallback' && !reasons.includes(COLD_FALLBACK)) reasons.push(COLD_FALLBACK)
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
    // The mirror also stores archived L3 rows (a forgotten memory is still cold
    // storage), while the hybrid pools are already status-filtered in SQL. This
    // final check keeps that contract on the cold path too, instead of leaking
    // an archived row into a default (active-only) search.
    const status = input.filter?.status ?? 'active'
    for (const entry of relevant.slice(0, limit)) {
      const meta = rowsById.get(entry.id)
      if (meta === undefined) continue
      // A coalescing mirror can hold an id that was promoted to L2 after the
      // sync; the L3 pool must not answer with it. The hybrid pools already
      // filter by tier in SQL, so this is a no-op on the existing path.
      if (meta.tier !== tier) continue
      if (status !== 'all' && meta.status !== status) continue
      items.push({
        id: meta.id,
        l0: meta.l0,
        l1: meta.l1,
        tier: meta.tier,
        score: entry.score,
        provenance: meta.provenance,
      })
    }

    return {
      items,
      ftsCount: retrieval.diagnostics.ftsCount,
      maxVectorScore: retrieval.diagnostics.maxVectorScore,
      hasRelevantSignal:
        retrieval.diagnostics.ftsCount > 0 ||
        retrieval.diagnostics.maxVectorScore >= minVectorSimilarity,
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

    const degraded = (l2?.degraded ?? false) || (l3?.degraded ?? false)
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
    for (const item of items) {
      recordHit(deps.db, item.id, 'tool', { now: hitNow, dedupeWindowMs })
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
        cold: l3?.cold ?? configuredCold,
      },
    }
  }

  return { search }
}
