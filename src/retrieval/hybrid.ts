/**
 * Hybrid FTS + vector retrieval (design §9/§19.1-3).
 *
 * FTS is the always-available path: it needs no provider and always runs. The
 * vector path is optional and additive — when an embedder exists the query is
 * embedded and the brute-force index ranks stored vectors, then both candidate
 * lists are fused by reciprocal rank, normalized onto `[0, 1]` and cut by the
 * relevance threshold.
 *
 * Embedding and vector failures never reach the caller (Review Focus #5): a
 * provider outage, a missing embedder or a query vector the index rejects all
 * degrade the search to its FTS results and explain themselves in
 * `diagnostics`, because a slow or broken provider must not take memory search
 * down with it.
 *
 * L2 → L3 fallback is deliberately not handled here: the caller (pipeline) owns
 * store-level policy, and this module only answers "what matches in these
 * pools".
 */
import type { DatabaseSync } from 'node:sqlite'
import { EmbeddingError } from '../model/embedding.ts'
import { fuseRrf, isRelevant, normalizeScores, type RrfRow } from './rrf.ts'
import type { VectorIndex } from './vectors.ts'

/** Filters that narrow both candidate pools. */
export interface HybridFilter {
  /** Allowed memory scopes; an empty or omitted list means every scope. */
  scopes?: string[]
  /** Restrict to one project key; `null`/`undefined` means every project. */
  projectKey?: string | null
  /** Allowed memory kinds; an empty or omitted list means every kind. */
  kind?: string | string[]
  /** Kinds excluded from both pools (project pointers by default). */
  excludeKind?: string | string[]
  /** Physical pools to search; omitted means every pool at this layer. */
  pool?: string | string[]
  /** Retrieval roles to search; omitted means every role. */
  role?: string | string[]
  /** Allowed memory tiers; an empty or omitted list means every tier. */
  tiers?: number[]
  /** Status to consider; defaults to `'active'`, `'all'` disables the check. */
  status?: 'active' | 'archived' | 'all'
}

/** Tuning knobs for one retriever; every field has a documented default. */
export interface HybridOptions {
  /** FTS candidates considered before fusion; defaults to 50. */
  ftsLimit?: number
  /** Vector candidates considered before fusion; defaults to 50. */
  vectorLimit?: number
  /** Fused results returned by {@link createHybridRetriever}; defaults to 20. */
  limit?: number
  /** RRF ridge constant; defaults to 60. */
  rrfK?: number
}

/** Everything one retrieved answer observed. */
export interface HybridDeps {
  /** Open database both candidate pools are read from. */
  db: DatabaseSync
  /** FTS search, normally `searchFts` itself. */
  searchFts: (
    db: DatabaseSync,
    query: string,
    opts: {
      scopes?: string[]
      projectKey?: string | null
      kind?: string | string[]
      excludeKind?: string | string[]
      pool?: string | string[]
      role?: string | string[]
      tiers?: number[]
      status?: 'active' | 'archived' | 'all'
      limit?: number
    },
  ) => { id: string; score: number }[]
  /** Vector index, normally `createBruteForceIndex({ signature })`. */
  vectorIndex: VectorIndex
  /** Query embedder; `null`/`undefined` degrades to FTS-only search. */
  embedder?: {
    embedOne(
      text: string,
      opts?: { inputType?: 'query' | 'document'; signal?: AbortSignal },
    ): Promise<number[]>
  } | null
  /** Retrieved tuning knobs; omitted fields use their defaults. */
  options?: HybridOptions
  /** Minimum normalized score treated as relevant (config fallbackThreshold). */
  threshold: number
}

/** Everything one retrieval observed, including how it degraded. */
export interface HybridDiagnostics {
  /** FTS candidates considered before fusion. */
  ftsCount: number
  /** Vector candidates considered before fusion; `0` when degraded. */
  vectorCount: number
  /**
   * Best raw cosine similarity the vector path observed, in `[0, 1]`; `0` when
   * the vector path did not run, degraded or scored nothing positive. The
   * pipeline uses this absolute signal (not the normalized fused score) to
   * decide whether an L3 fallback is warranted (R8).
   */
  maxVectorScore: number
  /** Candidate rows the vector search read; `0` when it did not run. */
  scanned: number
  /** Candidate rows skipped because another model embedded them. */
  skippedSignature: number
  /** `true` when the vector path was expected but unavailable or failed. */
  degraded: boolean
  /** Human-readable degradation reasons; never contains credentials. */
  reasons: string[]
}

/** One fused, normalized result. */
export interface HybridItem {
  /** Memory id. */
  id: string
  /** Normalized fused score in `[0, 1]`, the scale thresholds use. */
  score: number
  /**
   * Which input list ranked the candidate and how strongly. `list` is the index
   * in the fused input array: `0` is FTS, `1` is vector.
   */
  components: RrfRow['components']
}

/** FTS candidates requested when the caller configures no value. */
const DEFAULT_FTS_LIMIT = 50

/** Vector candidates requested when the caller configures no value. */
const DEFAULT_VECTOR_LIMIT = 50

/** Results returned when the caller configures no value. */
const DEFAULT_LIMIT = 20

/**
 * Clamp a configured candidate or result count.
 *
 * @param value Caller value, possibly missing or invalid.
 * @param fallback Value to use when `value` is not a positive number.
 * @returns A positive integer.
 */
function normalizeCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback
  return Math.floor(value)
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
 * Check that a vector carries only finite numbers.
 *
 * @param vector Vector to inspect.
 * @returns `true` when every entry is a finite number.
 */
function isFiniteVector(vector: Float32Array): boolean {
  for (let index = 0; index < vector.length; index += 1) {
    if (!Number.isFinite(vector[index])) return false
  }
  return true
}

/**
 * Describe an embedding failure with its public code when it has one.
 *
 * `EmbeddingError` messages are credential-free by contract (the key only ever
 * reaches the `Authorization` header), so the message is safe to surface.
 *
 * @param error Thrown value from the embedder.
 * @returns A reason string for {@link HybridDiagnostics.reasons}.
 */
function describeEmbeddingFailure(error: unknown): string {
  if (error instanceof EmbeddingError) return `embedding ${error.code}: ${error.message}`
  return `embedding failed: ${messageOf(error)}`
}

/** One vector-stage attempt: hits plus how much of it worked. */
interface VectorAttempt {
  hits: { id: string; score: number }[]
  scanned: number
  skippedSignature: number
  degraded: boolean
  reasons: string[]
}

/**
 * A clean, successful attempt with no candidates.
 *
 * @returns A fresh attempt object; never shared, so callers cannot mutate one.
 */
function emptyAttempt(): VectorAttempt {
  return { hits: [], scanned: 0, skippedSignature: 0, degraded: false, reasons: [] }
}

/**
 * Build a hybrid retriever over the dependencies it is given.
 *
 * The returned object is cheap and stateless: every call reads the database it
 * is handed, so one retriever can serve many queries. Provider and vector
 * failures are converted into `diagnostics.degraded` instead of being thrown.
 *
 * @param deps Database, FTS search, vector index, embedder, options and threshold.
 * @returns A retriever whose `retrieve` fuses both pools and normalizes scores.
 */
export function createHybridRetriever(deps: HybridDeps): {
  retrieve(
    query: string,
    filter?: HybridFilter,
    opts?: { limit?: number; useVector?: boolean; signal?: AbortSignal },
  ): Promise<{ items: HybridItem[]; diagnostics: HybridDiagnostics }>
} {
  const options = deps.options ?? {}
  const ftsLimit = normalizeCount(options.ftsLimit, DEFAULT_FTS_LIMIT)
  const vectorLimit = normalizeCount(options.vectorLimit, DEFAULT_VECTOR_LIMIT)

  /**
   * Rank vector candidates for one query. Never throws: a provider outage, a
   * missing embedder and a rejected query vector all return a degraded attempt
   * so the caller keeps the FTS results.
   *
   * @param query Raw user query, embedded with the `query` input type.
   * @param filter Candidate filter handed to the index unchanged.
   * @param signal Caller cancellation, forwarded to the embedder.
   * @param precomputed Query vector already produced by the caller (the L3 cold
   *   path embeds once and reuses it when the mirror falls back). It receives
   *   the same empty/finite validation as a freshly embedded vector.
   * @returns The vector hits and how the attempt went.
   */
  async function searchVectors(
    query: string,
    filter: HybridFilter | undefined,
    signal: AbortSignal | undefined,
    precomputed?: Float32Array,
  ): Promise<VectorAttempt> {
    const embedder = deps.embedder
    if (precomputed === undefined && (embedder === undefined || embedder === null)) {
      return {
        ...emptyAttempt(),
        degraded: true,
        reasons: ['embedding unavailable: no embedder configured'],
      }
    }

    let vector: Float32Array
    if (precomputed !== undefined) {
      if (precomputed.length === 0 || !isFiniteVector(precomputed)) {
        return {
          ...emptyAttempt(),
          degraded: true,
          reasons: ['embedding returned no usable query vector'],
        }
      }
      vector = precomputed
    } else {
      try {
        vector = Float32Array.from(
          await embedder!.embedOne(query, { inputType: 'query', signal }),
        )
      } catch (error) {
        return { ...emptyAttempt(), degraded: true, reasons: [describeEmbeddingFailure(error)] }
      }
    }

    try {
      const result = deps.vectorIndex.search(deps.db, vector, filter, vectorLimit)
      return {
        hits: result.hits,
        scanned: result.scanned,
        skippedSignature: result.skippedSignature,
        degraded: false,
        reasons: [],
      }
    } catch (error) {
      return {
        ...emptyAttempt(),
        degraded: true,
        reasons: [`vector search failed: ${messageOf(error)}`],
      }
    }
  }

  /**
   * Search both pools, fuse by reciprocal rank, normalize and threshold.
   *
   * @param query Raw user query.
   * @param filter Scope/project/tier/status filter for both pools.
   * @param opts Per-call limit, vector opt-out and cancellation signal.
   * @returns Fused items, best first, plus the diagnostics for the call.
   */
  async function retrieve(
    query: string,
    filter: HybridFilter = {},
    opts: {
      limit?: number
      useVector?: boolean
      signal?: AbortSignal
      /** Query vector already embedded by the caller (one embedding per search). */
      queryVector?: Float32Array
      /** FTS hits already computed for the same query and filter. */
      ftsHits?: { id: string; score: number }[]
    } = {},
  ): Promise<{ items: HybridItem[]; diagnostics: HybridDiagnostics }> {
    const limit = normalizeCount(opts.limit ?? options.limit, DEFAULT_LIMIT)

    // Start the embedding round trip first so provider latency overlaps the
    // synchronous FTS query below; the promise never rejects.
    const vectorAttempt =
      opts.useVector === false
        ? undefined
        : searchVectors(query, filter, opts.signal, opts.queryVector)

    const ftsHits =
      opts.ftsHits ??
      deps.searchFts(deps.db, query, {
        scopes: filter.scopes,
        projectKey: filter.projectKey,
        kind: filter.kind,
        excludeKind: filter.excludeKind,
        pool: filter.pool,
        role: filter.role,
        tiers: filter.tiers,
        status: filter.status ?? 'active',
        limit: ftsLimit,
      })
    const vector = vectorAttempt === undefined ? emptyAttempt() : await vectorAttempt

    const fused = fuseRrf([ftsHits, vector.hits], options.rrfK)
    const fusedById = new Map(fused.map((row) => [row.id, row]))
    const items: HybridItem[] = normalizeScores(
      fused.map((row) => ({ id: row.id, score: row.score })),
    )
      .filter((row) => isRelevant(row.score, deps.threshold, false))
      .map((row) => ({
        id: row.id,
        score: row.score,
        components: fusedById.get(row.id)?.components ?? [],
      }))
      // Score descending, then id ascending, so equal normalized scores are
      // deterministic regardless of the order the pools produced.
      .sort(
        (left, right) =>
          right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      )
      .slice(0, limit)

    return {
      items,
      diagnostics: {
        ftsCount: ftsHits.length,
        vectorCount: vector.hits.length,
        maxVectorScore: vector.hits.reduce((best, hit) => Math.max(best, hit.score), 0),
        scanned: vector.scanned,
        skippedSignature: vector.skippedSignature,
        degraded: vector.degraded,
        reasons: vector.reasons,
      },
    }
  }

  return { retrieve }
}
