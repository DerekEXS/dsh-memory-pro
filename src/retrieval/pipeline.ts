/**
 * The memory retrieval pipeline (design §9, R8): the one path every search
 * takes, from query to ranked, hit-recorded memories.
 *
 * Order is fixed and each stage owns one decision:
 *
 *     hybrid FTS+vector → RRF → rerank (optional) → decay → MMR → threshold → top-k
 *
 * 1. `createHybridRetriever` fuses the FTS and vector candidate pools by
 *    reciprocal rank and normalizes the fused scores. Provider and vector
 *    failures degrade to FTS there, never throw.
 * 2. Reranking is optional and every failure falls back to the normalized
 *    fusion rows (the pipeline also guards the call itself, because a custom
 *    `Reranker` may fail outside the fallback contract).
 * 3. Decay rescales by recency and importance.
 * 4. MMR selects a relevant but non-redundant subset of the candidate limit
 *    (the final ordering is by decayed score again, so MMR chooses *which*
 *    candidates survive rather than their final order).
 * 5. The relevance threshold cuts the remainder, then score/id ordering and
 *    the caller limit (or `retrieval.topK`) produce the answer.
 *
 * L2 → L3 fallback is gated by an **absolute** signal, not by the normalized
 * fused score (R8): the normalized best candidate is always 1, so a threshold
 * on it can never recognise "nothing matched". A search falls back to L3 when
 * L2 produced no result *or* when neither the FTS pool had any hit nor the best
 * raw vector cosine reached `retrieval.minVectorSimilarity`. L3 hits are
 * reported in `diagnostics.revivedFromL3` so the tier state machine can promote
 * them later.
 *
 * Every returned memory is recorded as a single `tool` hit with the 30 minute
 * dedupe window, including L3 revivals.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Embedder } from '../model/embedding.ts'
import type { Reranker } from '../model/rerank.ts'
import { loadMemoriesByIds, recordHit } from '../store/hits.ts'
import { searchFts } from '../store/fts.ts'
import type { MemoryRow } from '../store/memories.ts'
import { nowMs } from '../util/time.ts'
import { applyDecay } from './decay.ts'
import { createHybridRetriever } from './hybrid.ts'
import { applyMmr } from './mmr.ts'
import { rerankWithFallback } from './rerank.ts'
import { isRelevant, normalizeScores } from './rrf.ts'
import { decodeVector, type VectorIndex } from './vectors.ts'

/** Resolved tuning for one pipeline instance. */
export interface PipelineConfig {
  /** Minimum normalized (decayed/blended) score treated as relevant. */
  threshold: number
  /** Default result cap when the caller gives no limit. */
  topK: number
  /** Candidates requested from each pool before decay/MMR cut them down. */
  candidateLimit: number
  /** Recency half-life in days. */
  decayHalfLifeDays: number
  /** Importance share of the decay factor, in `[0, 1]`. */
  importanceWeight: number
  /** MMR relevance/diversity trade-off, in `[0, 1]`. */
  mmrLambda: number
  /** Absolute vector cosine that counts as a relevant signal (R8 gate). */
  minVectorSimilarity: number
  /** Rerank share of the blended score, in `[0, 1]`. */
  blendWeight: number
}

/** Everything one pipeline instance reads. */
export interface PipelineDeps {
  /** Open memory database. */
  db: DatabaseSync
  /** Query embedder; `null`/`undefined` degrades to FTS-only retrieval. */
  embedder?: Embedder | null
  /** Vector index, normally `createBruteForceIndex({ signature })`. */
  vectorIndex: VectorIndex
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
  /** Restrict to one memory kind. */
  kind?: string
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
  /** Decayed (and possibly reranked) score. */
  score: number
  /** Source pointer, when the memory records one. */
  provenance: unknown
}

/** How one search behaved. */
export interface SearchDiagnostics {
  /** Tier that produced the returned items. */
  tier: 'L2' | 'L3'
  /** `true` when any pool degraded (embedding/vector) or rerank fell back. */
  degraded: boolean
  /** Credential-free degradation reasons. */
  reasons: string[]
  /** `true` when the L2 answer was missing or weak and L3 was searched. */
  l3Fallback: boolean
  /** `true` when L2 (or the explicit pool) carried an absolute relevance signal. */
  hasRelevantSignal: boolean
  /** L3 ids the fallback matched; candidates for promotion back to L2. */
  revivedFromL3: string[]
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

/** Hits of the same memory and kind inside this window are one hit. */
const HIT_DEDUPE_WINDOW_MS = 30 * 60 * 1000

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
 * @param deps Database, FTS search, vector index, embedder, reranker and clock.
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
  const decayHalfLifeDays = positiveInteger(config.decayHalfLifeDays, DEFAULT_HALF_LIFE_DAYS)
  const importanceWeight = clampUnit(config.importanceWeight, DEFAULT_IMPORTANCE_WEIGHT)
  const mmrLambda = clampUnit(config.mmrLambda, DEFAULT_MMR_LAMBDA)
  const minVectorSimilarity = clampUnit(config.minVectorSimilarity, DEFAULT_MIN_VECTOR_SIMILARITY)
  const blendWeight = clampUnit(config.blendWeight, DEFAULT_BLEND_WEIGHT)
  const reranker = deps.reranker ?? null
  const clock = deps.now ?? nowMs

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

  /**
   * Decode the stored embeddings of the candidates that have one.
   *
   * A missing or unreadable vector simply leaves the id out of the map; MMR
   * treats such a candidate as similarity 0 (and the stage is skipped entirely
   * when no candidate has a vector at all).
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
      const bytes = rowsById.get(row.id)?.vector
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
   * Run one candidate pool through fusion, rerank, decay, MMR and threshold.
   *
   * @param tier Tier number to search (2 or 3).
   * @param input Caller search input.
   * @param limit Resolved result cap.
   * @returns The pool's items plus the signals the fallback gate needs.
   */
  async function runPool(tier: number, input: SearchInput, limit: number): Promise<PoolResult> {
    const retrieval = await hybrid.retrieve(
      input.query,
      {
        scopes: input.filter?.scopes,
        projectKey: input.filter?.projectKey,
        tiers: [tier],
        status: input.filter?.status,
      },
      { limit: candidateLimit, useVector: input.useVector, signal: input.signal },
    )

    const reasons = [...retrieval.diagnostics.reasons]
    let degraded = retrieval.diagnostics.degraded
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

    const kind = input.filter?.kind
    if (kind !== undefined) {
      scored = scored.filter((entry) => rowsById.get(entry.id)?.kind === kind)
      // Kind is not a pool filter (FTS/vector know scope/project/tier/status),
      // so the subset was normalized together with candidates that are now
      // gone. Renormalize it so the threshold sees this subset's own scale —
      // a lone survivor is the theoretical best, exactly as in hybrid search.
      scored = normalizeScores(scored)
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
    const diverse = vectors.size === 0 ? decayed : applyMmr(decayed, vectors, mmrLambda, limit)
    const rerankEnabled = reranker !== null

    const items: SearchItem[] = []
    const ranked = diverse
      .filter((entry) => isRelevant(entry.score, threshold, rerankEnabled))
      .sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
      .slice(0, limit)
    for (const entry of ranked) {
      const meta = rowsById.get(entry.id)
      if (meta === undefined) continue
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

    const useL3 = l3 !== undefined && l3.items.length > 0
    const empty: PoolResult = {
      items: [],
      ftsCount: 0,
      maxVectorScore: 0,
      hasRelevantSignal: false,
      degraded: false,
      reasons: [],
    }
    const chosen = useL3 ? l3! : (l2 ?? empty)

    const degraded = (l2?.degraded ?? false) || (l3?.degraded ?? false)
    const reasons: string[] = []
    for (const result of [l2, l3]) {
      if (result === undefined) continue
      for (const reason of result.reasons) {
        if (!reasons.includes(reason)) reasons.push(reason)
      }
    }

    const hitNow = clock()
    for (const item of chosen.items) {
      recordHit(deps.db, item.id, 'tool', {
        now: hitNow,
        dedupeWindowMs: HIT_DEDUPE_WINDOW_MS,
      })
    }

    return {
      items: chosen.items,
      diagnostics: {
        tier: useL3 || l2 === undefined ? 'L3' : 'L2',
        degraded,
        reasons,
        l3Fallback: pool !== 'L3' && needsL3,
        hasRelevantSignal: l2?.hasRelevantSignal ?? l3?.hasRelevantSignal ?? false,
        revivedFromL3:
          pool !== 'L3' && l3 !== undefined ? l3.items.map((item) => item.id) : [],
      },
    }
  }

  return { search }
}
