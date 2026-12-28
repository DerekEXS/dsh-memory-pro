/**
 * Configurable rerank adapter (design §13).
 *
 * Every rerank provider is described by configuration alone — protocol, base
 * URL, model, candidate cap and deadline — so switching providers never needs a
 * code change. Five protocols are mapped onto their native request and response
 * shapes:
 *
 * - `dashscope`: Alibaba DashScope's native text-rerank service.
 * - `jina`: Jina AI's `/v1/rerank`.
 * - `cohere`: Cohere's `/v2/rerank`.
 * - `tei`: Hugging Face Text Embeddings Inference's `/rerank` (no `model`).
 * - `generic`: any endpoint that speaks the open `{query, documents, top_n}`
 *   request with a `{results:[{index, score}]}` response.
 *
 * Every protocol returns an `index` into the submitted document list plus a
 * relevance score, which the adapter normalizes onto `[0, 1]` — the scale the
 * blend formula and the relevance threshold are defined on. Providers are
 * allowed to return fewer entries than documents (that is what `top_n` is for):
 * candidates without a score are simply absent and the blend penalizes them.
 *
 * Credentials never reach the URL or an error message: the key is read from the
 * injected resolver (the DSH credential store in production) and only ever
 * placed in the `Authorization` header.
 */
import { EmbeddingHttpError, postJson } from './http.ts'

/** Rerank protocols the adapter can speak. */
export type RerankProtocol = 'dashscope' | 'jina' | 'cohere' | 'tei' | 'generic'

/** Public failure classes of the rerank adapter. */
export type RerankErrorCode =
  | 'not-configured'
  | 'http'
  | 'invalid-response'
  | 'timeout'
  | 'cancelled'
  | 'unsupported-protocol'

/**
 * The configuration fields the adapter needs.
 *
 * `PluginConfig['rerank']` satisfies this structurally, so callers pass the
 * resolved plugin config directly.
 */
export interface RerankConfigLike {
  enabled: boolean
  protocol: string
  baseURL: string
  apiKeyRef: string
  model: string
  topN: number
  timeoutMs: number
  blendWeight: number
}

/** Injectable dependencies; every field has a production default. */
export interface RerankerDeps {
  /** Replacement for the global `fetch`; defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch
  /** Resolve an API key from the host credential store by reference. */
  getApiKey?: (ref: string) => Promise<string | undefined>
  /** Pre-resolved API key; wins over {@link RerankerDeps.getApiKey}. */
  apiKey?: string
}

/** One provider relevance score, addressed by input position. */
export interface RerankScore {
  /** Index into the `documents` array the caller submitted. */
  index: number
  /** Relevance score clamped onto `[0, 1]`; higher is more relevant. */
  score: number
}

/** The rerank client handed to retrieval code. */
export interface Reranker {
  /**
   * Rank `documents` against `query`.
   *
   * At most `opts.topN` scores are returned, ordered by score descending and
   * then by index ascending. Identical indexes are collapsed to their highest
   * score. An empty document list returns `[]` without a request.
   */
  rerank(
    query: string,
    documents: string[],
    opts?: { topN?: number; signal?: AbortSignal },
  ): Promise<RerankScore[]>
}

/** A configuration or provider failure, classified for degradation decisions. */
export class RerankError extends Error {
  /** Failure class. */
  readonly code: RerankErrorCode

  /**
   * @param code Failure class.
   * @param message Human-readable, credential-free description.
   * @param options The underlying error, when there is one.
   */
  constructor(code: RerankErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RerankError'
    this.code = code
  }
}

/** Protocols {@link createReranker} can talk to. */
const SUPPORTED_PROTOCOLS: readonly RerankProtocol[] = [
  'dashscope',
  'jina',
  'cohere',
  'tei',
  'generic',
]

/** Candidate cap used when the configuration carries an unusable value. */
const DEFAULT_TOP_N = 20

/** One protocol's request and response mapping. */
interface RerankProtocolSpec {
  /** Path appended to the trimmed base URL. */
  readonly path: string
  /** Whether the request body carries `model` (TEI identifies the model itself). */
  readonly usesModel: boolean
  /** Build the JSON request body. */
  body(model: string, query: string, documents: string[], topN: number): unknown
  /** Extract the raw result entries from a parsed response. */
  results(payload: unknown): unknown[]
}

/** Describe an arbitrary thrown value without assuming it is an `Error`. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Narrow a value to a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Narrow a configured protocol string to a supported protocol.
 *
 * @param value Configured protocol.
 * @returns True when {@link PROTOCOLS} knows the protocol.
 */
function isRerankProtocol(value: string): value is RerankProtocol {
  return (SUPPORTED_PROTOCOLS as readonly string[]).includes(value)
}

/**
 * Normalize a candidate cap.
 *
 * @param value Caller value, possibly missing or invalid.
 * @param fallback Value to use when `value` is unusable.
 * @returns A positive integer.
 */
function normalizeTopN(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback
  return Math.floor(value)
}

/**
 * Read the `results` array of the rerank-style response envelopes.
 *
 * @param payload Parsed JSON response.
 * @returns The raw result entries.
 */
function readResults(payload: unknown): unknown[] {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new RerankError('invalid-response', 'rerank response has no "results" array')
  }
  return payload.results
}

/**
 * Read a TEI response, which is either a bare array or `{results: []}`.
 *
 * @param payload Parsed JSON response.
 * @returns The raw result entries.
 */
function readTeiResults(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  if (isRecord(payload) && Array.isArray(payload.results)) return payload.results
  throw new RerankError(
    'invalid-response',
    'rerank response is neither an array nor an object with a "results" array',
  )
}

/**
 * Build the open `{model, query, documents, top_n}` request body.
 *
 * @param model Configured model name.
 * @param query Query text.
 * @param documents Document texts, in caller order.
 * @param topN Requested candidate cap.
 * @returns The JSON request body.
 */
function openStyleBody(
  model: string,
  query: string,
  documents: string[],
  topN: number,
): unknown {
  return { model, query, documents, top_n: topN }
}

/** Per-protocol request and response mapping table. */
const PROTOCOLS: Record<RerankProtocol, RerankProtocolSpec> = {
  dashscope: {
    path: '/api/v1/services/rerank/text-rerank/text-rerank',
    usesModel: true,
    body: (model, query, documents, topN) => ({
      model,
      input: { query, documents },
      parameters: { return_documents: false, top_n: topN },
    }),
    results: (payload) => {
      if (
        !isRecord(payload) ||
        !isRecord(payload.output) ||
        !Array.isArray(payload.output.results)
      ) {
        throw new RerankError('invalid-response', 'rerank response has no "output.results" array')
      }
      return payload.output.results
    },
  },
  jina: {
    path: '/v1/rerank',
    usesModel: true,
    body: openStyleBody,
    results: readResults,
  },
  cohere: {
    path: '/v2/rerank',
    usesModel: true,
    body: openStyleBody,
    results: readResults,
  },
  tei: {
    path: '/rerank',
    usesModel: false,
    body: (_model, query, documents) => ({ query, texts: documents, truncate: true }),
    results: readTeiResults,
  },
  generic: {
    path: '/rerank',
    usesModel: true,
    body: openStyleBody,
    results: readResults,
  },
}

/**
 * Validate one provider response and return its scores.
 *
 * Entries the caller cannot use (an index outside the submitted list, a
 * non-finite score) reject the whole response as `invalid-response`: a provider
 * that answers with garbage must degrade rather than silently reorder memory.
 * Out-of-range but finite scores are clamped onto `[0, 1]`, duplicate indexes
 * keep their highest score, and the result is capped at `topN` and ordered by
 * score descending, then index ascending.
 *
 * @param entries Raw result entries from the provider mapping.
 * @param documentCount Number of documents sent in the request.
 * @param topN Requested candidate cap.
 * @returns At most `topN` validated scores.
 */
function parseScores(entries: unknown[], documentCount: number, topN: number): RerankScore[] {
  const best = new Map<number, number>()
  for (let position = 0; position < entries.length; position++) {
    const entry: unknown = entries[position]
    if (!isRecord(entry)) {
      throw new RerankError(
        'invalid-response',
        `rerank response entry ${position} is not an object`,
      )
    }
    const index = entry.index
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= documentCount) {
      throw new RerankError(
        'invalid-response',
        `rerank response entry ${position} has an index outside [0, ${documentCount})`,
      )
    }
    const raw = typeof entry.score === 'number' ? entry.score : entry.relevance_score
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new RerankError(
        'invalid-response',
        `rerank response entry ${position} has no finite score`,
      )
    }
    const score = Math.min(1, Math.max(0, raw))
    const previous = best.get(index)
    if (previous === undefined || score > previous) best.set(index, score)
  }

  return [...best.entries()]
    .map(([index, score]) => ({ index, score }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, topN)
}

/**
 * Map a transport failure to the adapter's public error type.
 *
 * Transport failures share the `http` code because both mean "the provider did
 * not answer usable JSON"; timeout and cancellation stay separate so callers can
 * tell a slow provider from a cancelled request.
 *
 * @param error Thrown value from the transport.
 * @returns The error to throw.
 */
function mapHttpError(error: unknown): RerankError {
  if (error instanceof RerankError) return error
  if (error instanceof EmbeddingHttpError) {
    switch (error.code) {
      case 'timeout':
        return new RerankError('timeout', error.message, { cause: error })
      case 'cancelled':
        return new RerankError('cancelled', error.message, { cause: error })
      case 'invalid-json':
        return new RerankError('invalid-response', error.message, { cause: error })
      case 'http':
        return new RerankError('http', error.message, { cause: error })
      case 'network':
        return new RerankError('http', error.message, { cause: error })
    }
  }
  return new RerankError('http', `rerank request failed: ${messageOf(error)}`, { cause: error })
}

/**
 * Build a reranker for one configuration.
 *
 * The returned object is cheap and stateless; configuration problems surface as
 * `not-configured`/`unsupported-protocol` {@link RerankError}s from `rerank`,
 * never from construction, so a host can create the client unconditionally and
 * degrade at call time. The object also exposes its configured `topN` so
 * `rerankWithFallback` can default to the same candidate cap.
 *
 * @param config Resolved `rerank` configuration group.
 * @param deps Credential resolver and optional `fetch` override.
 * @returns A reranker that caps every request at `config.topN` unless overridden.
 */
export function createReranker(config: RerankConfigLike, deps: RerankerDeps = {}): Reranker {
  const baseURL = config.baseURL.trim().replace(/\/+$/, '')
  const configuredTopN = normalizeTopN(config.topN, DEFAULT_TOP_N)

  /** Reject configuration that cannot produce a request. */
  function assertConfigured(): RerankProtocolSpec {
    if (!config.enabled) {
      throw new RerankError(
        'not-configured',
        'rerank is disabled; enable rerank.enabled to rerank results',
      )
    }
    if (!isRerankProtocol(config.protocol)) {
      throw new RerankError(
        'unsupported-protocol',
        `unsupported rerank protocol "${config.protocol}"; expected one of ${SUPPORTED_PROTOCOLS.join(', ')}`,
      )
    }
    if (baseURL === '') {
      throw new RerankError(
        'not-configured',
        'rerank.baseURL is empty; set the provider endpoint',
      )
    }
    const spec = PROTOCOLS[config.protocol]
    if (spec.usesModel && config.model.trim() === '') {
      throw new RerankError(
        'not-configured',
        'rerank.model is empty; set the rerank model name',
      )
    }
    return spec
  }

  /** Resolve the API key, preferring the pre-resolved one. */
  async function resolveApiKey(): Promise<string> {
    if (typeof deps.apiKey === 'string' && deps.apiKey.trim() !== '') return deps.apiKey
    if (deps.getApiKey !== undefined) {
      let stored: string | undefined
      try {
        stored = await deps.getApiKey(config.apiKeyRef)
      } catch (error) {
        throw new RerankError(
          'not-configured',
          `failed to resolve the rerank API key for "${config.apiKeyRef}": ${messageOf(error)}`,
          { cause: error },
        )
      }
      if (typeof stored === 'string' && stored.trim() !== '') return stored
    }
    throw new RerankError(
      'not-configured',
      `no rerank API key found for "${config.apiKeyRef}"; configure the credential or rerank.apiKeyRef`,
    )
  }

  /** Score documents against one query. */
  async function rerank(
    query: string,
    documents: string[],
    opts: { topN?: number; signal?: AbortSignal } = {},
  ): Promise<RerankScore[]> {
    const spec = assertConfigured()
    if (documents.length === 0) return []

    const key = await resolveApiKey()
    const topN = normalizeTopN(opts.topN, configuredTopN)

    let payload: unknown
    try {
      payload = await postJson<unknown>(
        `${baseURL}${spec.path}`,
        spec.body(config.model, query, documents, topN),
        {
          headers: { Authorization: `Bearer ${key}` },
          timeoutMs: config.timeoutMs,
          signal: opts.signal,
          fetchImpl: deps.fetchImpl,
        },
      )
    } catch (error) {
      throw mapHttpError(error)
    }

    return parseScores(spec.results(payload), documents.length, topN)
  }

  // The extra `topN` is an integration detail for `rerankWithFallback`, not part
  // of the `Reranker` contract: it lets the fallback layer reuse the same cap.
  const reranker: Reranker & { readonly topN: number } = { topN: configuredTopN, rerank }
  return reranker
}
