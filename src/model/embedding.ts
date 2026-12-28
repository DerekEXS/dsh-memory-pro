/**
 * Configurable embedding adapter (design §13).
 *
 * Every provider is described by configuration alone — protocol, base URL,
 * model, dimensions and optional query/passage prefixes — so switching models
 * never requires a code change. All three supported protocols speak the
 * OpenAI-compatible `POST {baseURL}/embeddings` shape:
 *
 * - `openai-compatible`: any OpenAI-shaped embeddings endpoint.
 * - `dashscope`: Alibaba DashScope's compatible mode
 *   (`https://dashscope.aliyuncs.com/compatible-mode/v1`), same request and
 *   response shape as OpenAI.
 * - `custom`: a user-hosted endpoint that implements the same shape; the user
 *   supplies `baseURL` and `model`.
 *
 * Credentials never reach the URL or an error message: the key is read from the
 * injected resolver (the DSH credential store in production) and only ever
 * placed in the `Authorization` header.
 */
import { EmbeddingHttpError, postJson, type HttpDeps } from './http.ts'

/** Embedding protocols the adapter can speak. */
export type EmbeddingProtocol = 'openai-compatible' | 'dashscope' | 'custom'

/** Public failure classes of the embedding adapter. */
export type EmbeddingErrorCode =
  | 'not-configured'
  | 'http'
  | 'invalid-response'
  | 'timeout'
  | 'cancelled'
  | 'dimension-mismatch'

/**
 * The configuration fields the adapter needs.
 *
 * `PluginConfig['embedding']` satisfies this structurally, so callers pass the
 * resolved plugin config directly.
 */
export interface EmbeddingConfigLike {
  enabled: boolean
  protocol: string
  baseURL: string
  apiKeyRef: string
  model: string
  dimensions: number
  batchSize: number
  timeoutMs: number
  queryPrefix?: string
  passagePrefix?: string
}

/** Injectable dependencies; every field has a production default. */
export interface EmbedderDeps extends HttpDeps {
  /** Resolve an API key from the host credential store by reference. */
  getApiKey?: (ref: string) => Promise<string | undefined>
  /** Pre-resolved API key; wins over {@link EmbedderDeps.getApiKey}. */
  apiKey?: string
}

/** How the texts are used, which decides the configured prefix. */
export interface EmbedOptions {
  inputType?: 'query' | 'document'
  /** Caller cancellation for every request of the call. */
  signal?: AbortSignal
}

/** One embedding batch result. */
export interface EmbedResult {
  /** One vector per input text, in input order. */
  vectors: number[][]
  /** Model that produced the vectors. */
  model: string
  /** Vector size; matches `embedding.dimensions` when it is positive. */
  dim: number
}

/** The embedding client handed to retrieval code. */
export interface Embedder {
  /** `protocol|model|dimensions`; stored next to every vector in the database. */
  readonly signature: string
  /**
   * Embed a list of texts.
   *
   * Texts are chunked by `batchSize` and sent one batch at a time, so a large
   * list never depends on the provider's own batching limits.
   */
  embed(texts: string[], opts?: EmbedOptions): Promise<EmbedResult>
  /** Embed exactly one text. */
  embedOne(text: string, opts?: EmbedOptions): Promise<number[]>
}

/** A configuration or provider failure, classified for degradation decisions. */
export class EmbeddingError extends Error {
  /** Failure class. */
  readonly code: EmbeddingErrorCode
  /** HTTP status, when the failure came from a response. */
  readonly status?: number

  /**
   * @param code Failure class.
   * @param message Human-readable, credential-free description.
   * @param options HTTP status and the underlying error.
   */
  constructor(
    code: EmbeddingErrorCode,
    message: string,
    options: { status?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'EmbeddingError'
    this.code = code
    if (options.status !== undefined) this.status = options.status
  }
}

/** Protocols {@link createEmbedder} can talk to. */
const SUPPORTED_PROTOCOLS: readonly string[] = ['openai-compatible', 'dashscope', 'custom']

/** Batch size used when the configuration carries an unusable value. */
const DEFAULT_BATCH_SIZE = 16

/** Describe an arbitrary thrown value without assuming it is an `Error`. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Narrow a value to a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Normalize the configured vector size.
 *
 * @param dimensions Configured dimensions.
 * @returns A positive integer, or `0` when the provider should pick the size.
 */
function normalizeDimensions(dimensions: number): number {
  if (!Number.isFinite(dimensions) || dimensions < 1) return 0
  return Math.floor(dimensions)
}

/**
 * Normalize the configured batch size.
 *
 * @param batchSize Configured batch size.
 * @returns A positive integer.
 */
function normalizeBatchSize(batchSize: number): number {
  if (!Number.isFinite(batchSize) || batchSize < 1) return DEFAULT_BATCH_SIZE
  return Math.floor(batchSize)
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
function mapHttpError(error: unknown): EmbeddingError {
  if (error instanceof EmbeddingError) return error
  if (error instanceof EmbeddingHttpError) {
    switch (error.code) {
      case 'timeout':
        return new EmbeddingError('timeout', error.message, { cause: error })
      case 'cancelled':
        return new EmbeddingError('cancelled', error.message, { cause: error })
      case 'invalid-json':
        return new EmbeddingError('invalid-response', error.message, { cause: error })
      case 'http':
        return new EmbeddingError('http', error.message, { status: error.status, cause: error })
      case 'network':
        return new EmbeddingError('http', error.message, { cause: error })
    }
  }
  return new EmbeddingError('http', `embedding request failed: ${messageOf(error)}`, {
    cause: error,
  })
}

/**
 * Validate one provider response and return its vectors.
 *
 * @param payload Parsed JSON response.
 * @param expectedCount Number of texts in the batch.
 * @param dimensions Configured vector size; `0` means "accept the provider's".
 * @returns One vector per input, in response order.
 */
function parseEmbeddings(payload: unknown, expectedCount: number, dimensions: number): number[][] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new EmbeddingError('invalid-response', 'embedding response has no "data" array')
  }
  const data = payload.data
  if (data.length !== expectedCount) {
    throw new EmbeddingError(
      'invalid-response',
      `embedding response returned ${data.length} vectors for ${expectedCount} inputs`,
    )
  }

  const vectors: number[][] = []
  for (let index = 0; index < data.length; index++) {
    const entry: unknown = data[index]
    if (!isRecord(entry) || !Array.isArray(entry.embedding)) {
      throw new EmbeddingError(
        'invalid-response',
        `embedding response entry ${index} has no "embedding" array`,
      )
    }
    const embedding = entry.embedding
    if (embedding.length === 0 || !embedding.every((value) => typeof value === 'number')) {
      throw new EmbeddingError(
        'invalid-response',
        `embedding response entry ${index} is not a non-empty numeric array`,
      )
    }
    vectors.push(embedding as number[])
  }

  if (dimensions > 0) {
    for (let index = 0; index < vectors.length; index++) {
      if (vectors[index].length !== dimensions) {
        throw new EmbeddingError(
          'dimension-mismatch',
          `embedding response entry ${index} has ${vectors[index].length} dimensions but embedding.dimensions is ${dimensions}`,
        )
      }
    }
    return vectors
  }

  // Without a configured size the provider decides; entries must still agree
  // with each other or the batch cannot be stored as one matrix.
  if (vectors.length === 0) return vectors
  const size = vectors[0].length
  for (let index = 0; index < vectors.length; index++) {
    if (vectors[index].length !== size) {
      throw new EmbeddingError(
        'dimension-mismatch',
        `embedding response entry ${index} has ${vectors[index].length} dimensions but the first returned ${size}`,
      )
    }
  }
  return vectors
}

/**
 * Build an embedding client for one configuration.
 *
 * The returned object is cheap and stateless; configuration problems surface as
 * `not-configured` {@link EmbeddingError}s from `embed`, never from construction,
 * so a host can create the client unconditionally and degrade at call time.
 * Batches are sent one after another and every batch request gets the full
 * `timeoutMs`, so the call deadline grows with the number of batches.
 *
 * @param config Resolved `embedding` configuration group.
 * @param deps Credential resolver and optional `fetch` override.
 * @returns An embedder whose `signature` is `protocol|model|dimensions`.
 */
export function createEmbedder(config: EmbeddingConfigLike, deps: EmbedderDeps = {}): Embedder {
  const signature = `${config.protocol}|${config.model}|${config.dimensions}`
  const dimensions = normalizeDimensions(config.dimensions)
  const batchSize = normalizeBatchSize(config.batchSize)
  const url = `${config.baseURL.trim().replace(/\/+$/, '')}/embeddings`

  /** Reject configuration that cannot produce a request. */
  function assertConfigured(): void {
    if (!config.enabled) {
      throw new EmbeddingError(
        'not-configured',
        'embedding is disabled; enable embedding.enabled to embed memories',
      )
    }
    if (!SUPPORTED_PROTOCOLS.includes(config.protocol)) {
      throw new EmbeddingError(
        'not-configured',
        `unsupported embedding protocol "${config.protocol}"; expected one of ${SUPPORTED_PROTOCOLS.join(', ')}`,
      )
    }
    if (config.baseURL.trim() === '') {
      throw new EmbeddingError(
        'not-configured',
        'embedding.baseURL is empty; set the provider endpoint (for example a DashScope compatible-mode URL)',
      )
    }
    if (config.model.trim() === '') {
      throw new EmbeddingError('not-configured', 'embedding.model is empty; set the embedding model name')
    }
  }

  /** Resolve the API key, preferring the pre-resolved one. */
  async function resolveApiKey(): Promise<string> {
    if (typeof deps.apiKey === 'string' && deps.apiKey.trim() !== '') return deps.apiKey
    if (deps.getApiKey !== undefined) {
      let stored: string | undefined
      try {
        stored = await deps.getApiKey(config.apiKeyRef)
      } catch (error) {
        throw new EmbeddingError(
          'not-configured',
          `failed to resolve the embedding API key for "${config.apiKeyRef}": ${messageOf(error)}`,
          { cause: error },
        )
      }
      if (typeof stored === 'string' && stored.trim() !== '') return stored
    }
    throw new EmbeddingError(
      'not-configured',
      `no embedding API key found for "${config.apiKeyRef}"; configure the credential or embedding.apiKeyRef`,
    )
  }

  /** Prefix configured for one input type. */
  function prefixFor(inputType: EmbedOptions['inputType']): string {
    if (inputType === 'query') return config.queryPrefix ?? ''
    if (inputType === 'document') return config.passagePrefix ?? ''
    return ''
  }

  /** Split texts into request-sized batches. */
  function toBatches(texts: string[]): string[][] {
    const batches: string[][] = []
    for (let start = 0; start < texts.length; start += batchSize) {
      batches.push(texts.slice(start, start + batchSize))
    }
    return batches
  }

  /** Embed a list of texts batch by batch. */
  async function embed(texts: string[], opts: EmbedOptions = {}): Promise<EmbedResult> {
    assertConfigured()
    const model = config.model
    if (texts.length === 0) return { vectors: [], model, dim: dimensions }

    const key = await resolveApiKey()
    const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
    const prefix = prefixFor(opts.inputType)
    const inputs = texts.map((text) => `${prefix}${text}`)

    const vectors: number[][] = []
    for (const batch of toBatches(inputs)) {
      const body: { model: string; input: string[]; dimensions?: number } = { model, input: batch }
      if (dimensions > 0) body.dimensions = dimensions

      let payload: unknown
      try {
        payload = await postJson<unknown>(url, body, {
          headers,
          timeoutMs: config.timeoutMs,
          signal: opts.signal,
          fetchImpl: deps.fetchImpl,
        })
      } catch (error) {
        throw mapHttpError(error)
      }
      vectors.push(...parseEmbeddings(payload, batch.length, dimensions))
    }

    return { vectors, model, dim: dimensions > 0 ? dimensions : vectors[0].length }
  }

  return {
    signature,
    embed,
    async embedOne(text: string, opts: EmbedOptions = {}): Promise<number[]> {
      const result = await embed([text], opts)
      return result.vectors[0]
    },
  }
}
