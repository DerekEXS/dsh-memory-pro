/**
 * Deterministic fake model providers for unit tests: no sockets, no keys.
 *
 * Every helper here is intentionally synchronous and seed-based so tests can
 * assert on exact values and never touch the network.
 */
import type { Embedder, EmbedOptions, EmbedResult } from '../../src/model/embedding.ts'

/** One recorded `fetch` invocation. */
export interface FakeFetchCall {
  /** Absolute request URL. */
  url: string
  /** Request options as passed by the caller. */
  init: RequestInit | undefined
  /** Request body decoded from JSON; the raw string when it is not JSON. */
  body: unknown
}

/** Produce the response for one request. Throw to simulate a transport failure. */
export type FakeFetchHandler = (
  url: string,
  init: RequestInit | undefined,
  body: unknown,
) => Response | Promise<Response>

/**
 * A `fetch` replacement that also records what was sent.
 *
 * The function itself has the global `fetch` shape, so it can be passed straight
 * to `EmbedderDeps.fetchImpl`.
 */
export interface FakeFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>
  /** Every call, in request order. */
  readonly calls: readonly FakeFetchCall[]
  /** Decoded bodies of every call, in request order. */
  readonly bodies: readonly unknown[]
  /** Number of calls made so far. */
  readonly callCount: number
}

/**
 * Decode a request body, tolerating non-JSON payloads.
 *
 * @param raw Raw `init.body` value.
 * @returns The parsed JSON, the raw string, or `undefined`.
 */
function decodeBody(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * Build a recording `fetch` stub.
 *
 * @param handler Responder for each request; may throw to simulate a network error.
 * @returns A `fetch`-shaped function carrying its call log.
 */
export function createFakeFetch(handler: FakeFetchHandler): FakeFetch {
  const calls: FakeFetchCall[] = []

  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const raw = typeof init?.body === 'string' ? init.body : undefined
    const body = decodeBody(raw)
    calls.push({ url, init, body })
    return await handler(url, init, body)
  }

  const recorded = Object.assign(fake, { calls }) as unknown as FakeFetch
  Object.defineProperties(recorded, {
    bodies: { get: () => calls.map((call) => call.body), enumerable: true },
    callCount: { get: () => calls.length, enumerable: true },
  })
  return recorded
}

/** FNV-1a offset basis and prime, over UTF-8 bytes. */
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

/**
 * Hash one text with FNV-1a (32 bit).
 *
 * @param text Input text.
 * @returns An unsigned 32-bit hash.
 */
function hashText(text: string): number {
  const bytes = new TextEncoder().encode(text)
  let hash = FNV_OFFSET_BASIS
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, FNV_PRIME)
  }
  return hash >>> 0
}

/**
 * Seed a deterministic 32-bit PRNG (mulberry32).
 *
 * @param seed Unsigned 32-bit seed.
 * @returns A generator yielding floats in `[0, 1)`.
 */
function createRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000
  }
}

/**
 * Deterministic embedding for one text: hash the text, then draw `dim` values
 * from the seeded PRNG and map them into `[-1, 1]`.
 *
 * @param text Input text.
 * @param dim Number of components.
 * @returns A fresh vector.
 */
function fakeVector(text: string, dim: number): number[] {
  const random = createRandom(hashText(text))
  return Array.from({ length: dim }, () => random() * 2 - 1)
}

/**
 * Build an in-memory embedder with stable, hash-derived vectors.
 *
 * Useful wherever a real provider would need a key and a network: retrieval and
 * ranking tests can depend on the same text always yielding the same vector.
 * Prefixing is the real adapter's job, so `opts.inputType` is deliberately
 * ignored here — the same text yields the same vector as a query or a document.
 *
 * @param dim Vector size for every result.
 * @returns An `Embedder` whose signature is `fake|fake-embedder|<dim>`.
 */
export function createFakeEmbedder(dim: number): Embedder {
  return {
    signature: `fake|fake-embedder|${dim}`,
    async embed(texts: string[], _opts?: EmbedOptions): Promise<EmbedResult> {
      return { vectors: texts.map((text) => fakeVector(text, dim)), model: 'fake-embedder', dim }
    },
    async embedOne(text: string, _opts?: EmbedOptions): Promise<number[]> {
      return fakeVector(text, dim)
    },
  }
}
