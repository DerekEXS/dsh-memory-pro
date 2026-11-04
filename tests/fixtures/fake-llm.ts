/**
 * Deterministic fake JSON generator for extraction tests: no sockets, no keys.
 *
 * The helper records every request so a test can assert on the exact prompt the
 * extractor built, and it can answer with a string, a thrown error, or a
 * callback for request-dependent responses.
 */
import type { LlmJsonGenerator } from '../../src/model/extractor.ts'

/** One recorded `generate` invocation. */
export interface FakeGenerateRequest {
  /** System prompt sent with the request. */
  system: string
  /** User text sent with the request. */
  user: string
  /** Caller cancellation, when one was supplied. */
  signal?: AbortSignal
}

/**
 * One response of a {@link FakeGenerator}.
 *
 * A string is returned verbatim, an `Error` is thrown, and a function is called
 * with the request so a test can echo or inspect it.
 */
export type FakeGeneratorResponse =
  | string
  | Error
  | ((request: FakeGenerateRequest) => string | Promise<string>)

/**
 * A recording generator.
 *
 * Beside the `generate` method it exposes the request log, so assertions cover
 * what the extractor actually sent instead of only its return value.
 */
export interface FakeGenerator extends LlmJsonGenerator {
  /** Every request, in call order. */
  readonly requests: readonly FakeGenerateRequest[]
  /** Number of calls made so far. */
  readonly callCount: number
  /** Most recent request, or `undefined` before the first call. */
  readonly lastRequest: FakeGenerateRequest | undefined
}

/**
 * Build a fake generator over an ordered response list.
 *
 * The n-th call consumes the n-th response; a call past the end of the list
 * throws so a test cannot silently observe fewer calls than it expects.
 *
 * @param responses Responses in call order.
 * @returns A recording generator.
 */
export function createFakeGenerator(responses: readonly FakeGeneratorResponse[]): FakeGenerator {
  const requests: FakeGenerateRequest[] = []

  const generate = async (request: FakeGenerateRequest): Promise<string> => {
    requests.push(request)
    const response = responses[requests.length - 1]
    if (response === undefined) {
      throw new Error(`fake generator has no response for call ${requests.length}`)
    }
    if (response instanceof Error) throw response
    if (typeof response === 'function') return await response(request)
    return response
  }

  const generator = { generate } as FakeGenerator
  Object.defineProperties(generator, {
    requests: { get: () => requests, enumerable: true },
    callCount: { get: () => requests.length, enumerable: true },
    lastRequest: { get: () => requests[requests.length - 1], enumerable: true },
  })
  return generator
}
