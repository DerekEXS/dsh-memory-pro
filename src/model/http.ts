/**
 * Minimal JSON-over-HTTP transport shared by the model adapters.
 *
 * The module exists so every provider adapter gets the same timeout, abort and
 * error-shaping behaviour, and so tests can inject a `fetch` replacement. API
 * keys travel in the `Authorization` header only: they are never part of a URL,
 * a message or a logged body, and a provider that echoes one back gets it
 * redacted before the body reaches an error message.
 */

/** Injectable HTTP dependencies, so tests can replace the global `fetch`. */
export interface HttpDeps {
  /** Replacement for the global `fetch`; defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch
}

/** Options for {@link postJson}. */
export interface PostJsonOptions extends HttpDeps {
  /** Extra request headers, merged after the JSON content type. */
  headers?: Record<string, string>
  /** Request deadline in milliseconds; non-positive or non-finite values fall back to 20s. */
  timeoutMs: number
  /** Caller cancellation, combined with the deadline. */
  signal?: AbortSignal
}

/** Failure classes raised by {@link postJson}. */
export type EmbeddingHttpErrorCode = 'http' | 'invalid-json' | 'network' | 'timeout' | 'cancelled'

/** Deadline used when the caller passes a non-positive or non-finite timeout. */
const DEFAULT_TIMEOUT_MS = 20_000

/** Hard cap on a provider error body quoted in an error message. */
const MAX_ERROR_BODY_CHARS = 500

/** Replacement text for a redacted credential. */
const REDACTED = '[redacted]'

/** A request that reached the transport but did not produce usable JSON. */
export class EmbeddingHttpError extends Error {
  /** Failure class, used by the adapters to pick a public error code. */
  readonly code: EmbeddingHttpErrorCode
  /** HTTP status for a non-2xx response. */
  readonly status?: number
  /** Truncated and redacted response body, when there was one. */
  readonly body?: string

  /**
   * @param code Failure class.
   * @param message Human-readable, credential-free description.
   * @param options Status, body and the underlying error.
   */
  constructor(
    code: EmbeddingHttpErrorCode,
    message: string,
    options: { status?: number; body?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'EmbeddingHttpError'
    this.code = code
    if (options.status !== undefined) this.status = options.status
    if (options.body !== undefined) this.body = options.body
  }
}

/**
 * Describe an arbitrary thrown value without assuming it is an `Error`.
 *
 * @param error Thrown value.
 * @returns Its message, or a stringified form.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a thrown value looks like the deadline aborting the request.
 *
 * Node 24 `fetch` rejects with the signal's reason rather than with a fixed
 * error type: a caller abort surfaces that signal's reason verbatim (a plain
 * `Error` with any name, or a `DOMException` of any name), while the deadline
 * surfaces a `TimeoutError` `DOMException`. The caller's signal is therefore
 * inspected before this predicate; by the time it is consulted, a name-shaped
 * abort can only come from the deadline, including the pre-24 `AbortError`
 * shape that this fallback still accepts.
 *
 * @param error Thrown value from `fetch`.
 * @returns True for deadline-shaped failures.
 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

/**
 * Clamp a requested deadline to something `AbortSignal.timeout` accepts.
 *
 * @param timeoutMs Caller-supplied timeout.
 * @returns A positive integer number of milliseconds.
 */
function normalizeTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_TIMEOUT_MS
  return Math.max(1, Math.floor(timeoutMs))
}

/**
 * Cap a string at the error-body limit.
 *
 * @param text Candidate text.
 * @returns At most 500 characters.
 */
function truncate(text: string): string {
  if (text.length <= MAX_ERROR_BODY_CHARS) return text
  return `${text.slice(0, MAX_ERROR_BODY_CHARS - 3)}...`
}

/**
 * Find a header value regardless of its casing.
 *
 * @param headers Header map.
 * @param name Header name to match case-insensitively.
 * @returns The value, or `undefined`.
 */
function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value
  }
  return undefined
}

/**
 * Remove bearer credentials from text a provider sent back.
 *
 * @param text Response body.
 * @param headers Request headers, used to discover the credential.
 * @returns The body with every occurrence of the token replaced.
 */
function redactBearer(text: string, headers: Record<string, string>): string {
  const authorization = findHeader(headers, 'authorization')
  if (authorization === undefined) return text
  const match = /^\s*bearer\s+(.+)$/i.exec(authorization)
  if (match === null) return text
  const token = match[1].trim()
  if (token === '') return text
  return text.split(token).join(REDACTED)
}

/**
 * Map a transport failure to {@link EmbeddingHttpError}.
 *
 * @param error Thrown value.
 * @param url Request URL (never contains the key).
 * @param opts Original options, to tell a caller abort from a deadline.
 * @param timeoutMs Normalized deadline.
 * @returns The error to throw.
 */
function toRequestError(
  error: unknown,
  url: string,
  opts: PostJsonOptions,
  timeoutMs: number,
): EmbeddingHttpError {
  // Ask the caller's signal first. Node 24 fetch rejects with the signal's
  // reason, which for a custom caller reason is not abort-shaped at all, so a
  // name check first would misreport the cancellation as a network failure.
  // A caller abort also wins when both signals fired at once.
  if (opts.signal?.aborted === true) {
    return new EmbeddingHttpError('cancelled', `request to ${url} was cancelled`, { cause: error })
  }
  if (isAbortError(error)) {
    return new EmbeddingHttpError('timeout', `request to ${url} timed out after ${timeoutMs}ms`, {
      cause: error,
    })
  }
  return new EmbeddingHttpError('network', `request to ${url} failed: ${messageOf(error)}`, {
    cause: error,
  })
}

/**
 * POST a JSON body and return the parsed JSON response.
 *
 * The request is bounded by `opts.timeoutMs` and, when supplied, by the
 * caller's signal; both are combined so either one aborts the socket. Non-2xx
 * responses, unreadable bodies and transport failures all throw
 * {@link EmbeddingHttpError} with a credential-free message.
 *
 * @typeParam T Expected response payload; callers validate its shape.
 * @param url Absolute endpoint URL.
 * @param body JSON-serialisable request body.
 * @param opts Headers, deadline, cancellation and optional `fetch` override.
 * @returns The parsed response body.
 */
export async function postJson<T>(
  url: string,
  body: unknown,
  opts: PostJsonOptions,
): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = normalizeTimeout(opts.timeoutMs)
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = opts.signal === undefined ? deadline : AbortSignal.any([deadline, opts.signal])
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...opts.headers }

  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    throw toRequestError(error, url, opts, timeoutMs)
  }

  let raw: string
  try {
    raw = await response.text()
  } catch (error) {
    throw toRequestError(error, url, opts, timeoutMs)
  }

  const quoted = truncate(redactBearer(raw, headers))
  if (!response.ok) {
    throw new EmbeddingHttpError(
      'http',
      `request to ${url} failed with HTTP ${response.status}: ${quoted}`,
      { status: response.status, body: quoted },
    )
  }

  try {
    return JSON.parse(raw) as T
  } catch (error) {
    throw new EmbeddingHttpError('invalid-json', `response from ${url} was not JSON: ${quoted}`, {
      body: quoted,
      cause: error,
    })
  }
}
