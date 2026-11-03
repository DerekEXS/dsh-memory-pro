import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EmbeddingError,
  createEmbedder,
  type EmbeddingConfigLike,
  type EmbeddingErrorCode,
} from '../../src/model/embedding.ts'
import { createFakeEmbedder, createFakeFetch, type FakeFetch } from '../fixtures/fake-providers.ts'

const BASE_CONFIG: EmbeddingConfigLike = {
  enabled: true,
  protocol: 'openai-compatible',
  baseURL: 'https://embedding.test/v1',
  apiKeyRef: 'bailian',
  model: 'fake-model',
  dimensions: 8,
  batchSize: 16,
  timeoutMs: 1000,
}

/** Clone the base config with per-test overrides. */
function config(overrides: Partial<EmbeddingConfigLike> = {}): EmbeddingConfigLike {
  return { ...BASE_CONFIG, ...overrides }
}

/** A vector whose first component carries `marker`, so order is assertable. */
function markedVector(marker: number, dim = 8): number[] {
  return Array.from({ length: dim }, (_value, index) => (index === 0 ? marker : 0.5))
}

/** Build an OpenAI-compatible embeddings response. */
function embeddingsResponse(vectors: number[][], status = 200): Response {
  const data = vectors.map((embedding, index) => ({ object: 'embedding', index, embedding }))
  return new Response(JSON.stringify({ object: 'list', model: 'fake-model', data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Decoded body of one recorded request. */
function requestBody(
  fake: FakeFetch,
  index = 0,
): { model: string; input: string[]; dimensions?: number } {
  return fake.calls[index].body as { model: string; input: string[]; dimensions?: number }
}

/** Headers of one recorded request. */
function requestHeaders(fake: FakeFetch, index = 0): Record<string, string> {
  return (fake.calls[index].init?.headers ?? {}) as Record<string, string>
}

/** Await a rejected embedder call and prove it failed with `code`. */
async function expectEmbeddingError(
  promise: Promise<unknown>,
  code: EmbeddingErrorCode,
): Promise<EmbeddingError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof EmbeddingError, `expected an EmbeddingError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  assert.fail(`expected an EmbeddingError with code "${code}"`)
}

/**
 * A fetch stub that rejects with the signal's reason, the way Node 24 `fetch`
 * does: a caller abort surfaces `signal.reason` verbatim (a plain `Error` with
 * any name included), and the deadline surfaces a `TimeoutError` `DOMException`.
 */
function rejectOnAbort(init: RequestInit | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    if (signal === null || signal === undefined) {
      reject(new Error('the request must carry an abort signal'))
      return
    }
    const abort = (): void => reject(signal.reason)
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

test('embed posts an OpenAI-compatible request and returns one vector per input', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1), markedVector(2)]))
  const embedder = createEmbedder(config({ baseURL: 'https://embedding.test/v1/' }), {
    apiKey: 'sk-test-123',
    fetchImpl: fake,
  })

  const result = await embedder.embed(['alpha', 'beta'])

  assert.equal(fake.callCount, 1)
  assert.equal(fake.calls[0].url, 'https://embedding.test/v1/embeddings')
  assert.equal(fake.calls[0].init?.method, 'POST')
  assert.deepEqual(requestBody(fake), { model: 'fake-model', input: ['alpha', 'beta'], dimensions: 8 })
  assert.equal(requestHeaders(fake).Authorization, 'Bearer sk-test-123')
  assert.match(requestHeaders(fake)['Content-Type'] ?? '', /application\/json/)
  assert.equal(result.vectors.length, 2)
  assert.deepEqual(result.vectors[0], markedVector(1))
  assert.deepEqual(result.vectors[1], markedVector(2))
  assert.equal(result.dim, 8)
  assert.equal(result.model, 'fake-model')
  assert.equal(embedder.signature, 'openai-compatible|fake-model|8')
})

test('embed prefixes query and passage inputs from the configuration', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config({ queryPrefix: 'query: ', passagePrefix: 'passage: ' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  await embedder.embed(['hello'], { inputType: 'query' })
  assert.deepEqual(requestBody(fake, 0).input, ['query: hello'])

  await embedder.embed(['hello'], { inputType: 'document' })
  assert.deepEqual(requestBody(fake, 1).input, ['passage: hello'])

  await embedder.embed(['hello'])
  assert.deepEqual(requestBody(fake, 2).input, ['hello'])
})

test('embed batches serially and keeps the input order', async () => {
  const fake = createFakeFetch((_url, _init, body) => {
    const input = (body as { input: string[] }).input
    return embeddingsResponse(input.map((text) => markedVector(Number(text.slice(1)))))
  })
  const embedder = createEmbedder(config({ batchSize: 2 }), { apiKey: 'sk-test', fetchImpl: fake })

  const result = await embedder.embed(['t1', 't2', 't3', 't4', 't5'])

  assert.equal(fake.callCount, 3)
  assert.deepEqual(
    fake.calls.map((call) => (call.body as { input: string[] }).input),
    [['t1', 't2'], ['t3', 't4'], ['t5']],
  )
  assert.deepEqual(
    result.vectors.map((vector) => vector[0]),
    [1, 2, 3, 4, 5],
  )
})

test('embed maps a non-2xx response to an http error without leaking the key', async () => {
  const fake = createFakeFetch(
    () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 }),
  )
  const embedder = createEmbedder(config(), { apiKey: 'sk-secret-123', fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'http')

  assert.match(error.message, /401/)
  assert.doesNotMatch(error.message, /sk-secret-123/)
  assert.equal(error.status, 401)
})

test('embed redacts a key echoed back by the provider', async () => {
  const fake = createFakeFetch(
    () => new Response('the key sk-secret-123 is not authorized', { status: 403 }),
  )
  const embedder = createEmbedder(config(), { apiKey: 'sk-secret-123', fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'http')

  assert.doesNotMatch(error.message, /sk-secret-123/)
  assert.match(error.message, /\[redacted\]/)
})

test('embed truncates a long error body', async () => {
  const fake = createFakeFetch(() => new Response('y'.repeat(2000), { status: 500 }))
  const embedder = createEmbedder(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'http')

  assert.doesNotMatch(error.message, /y{501}/)
})

test('embed rejects vectors whose length differs from the configured dimensions', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1, 7)]))
  const embedder = createEmbedder(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'dimension-mismatch')

  assert.match(error.message, /7/)
  assert.match(error.message, /8/)
})

test('embed rejects a response whose data length differs from the batch', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha', 'beta']), 'invalid-response')

  assert.match(error.message, /1/)
})

test('embed treats a non-JSON response as an invalid response', async () => {
  const fake = createFakeFetch(() => new Response('<html>gateway</html>', { status: 200 }))
  const embedder = createEmbedder(config(), { apiKey: 'sk-test', fetchImpl: fake })

  await expectEmbeddingError(embedder.embed(['alpha']), 'invalid-response')
})

test('embed wraps a transport failure as an http error', async () => {
  const fake = createFakeFetch(() => {
    throw new TypeError('fetch failed')
  })
  const embedder = createEmbedder(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'http')

  assert.match(error.message, /fetch failed/)
})

test('embed requires an API key and never calls fetch without one', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config(), { fetchImpl: fake })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'not-configured')

  assert.match(error.message, /bailian/)
  assert.equal(fake.callCount, 0)
})

test('embed treats a missing credentials-store entry as not configured', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const refs: string[] = []
  const embedder = createEmbedder(config(), {
    fetchImpl: fake,
    getApiKey: async (ref) => {
      refs.push(ref)
      return undefined
    },
  })

  await expectEmbeddingError(embedder.embed(['alpha']), 'not-configured')

  assert.deepEqual(refs, ['bailian'])
  assert.equal(fake.callCount, 0)
})

test('embed wraps a credential-store failure as not configured', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config(), {
    fetchImpl: fake,
    getApiKey: async () => {
      throw new Error('vault is locked')
    },
  })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'not-configured')

  assert.match(error.message, /vault is locked/)
  assert.match(error.message, /bailian/)
  assert.equal(fake.callCount, 0)
})

test('embed prefers deps.apiKey and falls back to getApiKey', async () => {
  const directFetch = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const refs: string[] = []
  const direct = createEmbedder(config(), {
    fetchImpl: directFetch,
    apiKey: 'sk-direct',
    getApiKey: async (ref) => {
      refs.push(ref)
      return 'sk-from-store'
    },
  })

  await direct.embed(['alpha'])
  assert.equal(requestHeaders(directFetch).Authorization, 'Bearer sk-direct')
  assert.deepEqual([...refs], [])

  const storeFetch = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const fromStore = createEmbedder(config(), {
    fetchImpl: storeFetch,
    getApiKey: async (ref) => {
      refs.push(ref)
      return 'sk-from-store'
    },
  })

  await fromStore.embed(['alpha'])
  assert.equal(requestHeaders(storeFetch).Authorization, 'Bearer sk-from-store')
  assert.deepEqual(refs, ['bailian'])
})

test('embed refuses to run when embedding is disabled', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config({ enabled: false }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'not-configured')

  assert.match(error.message, /disabled/)
  assert.equal(fake.callCount, 0)
})

test('embed refuses an unsupported protocol', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config({ protocol: 'bogus' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'not-configured')

  assert.match(error.message, /bogus/)
  assert.equal(fake.callCount, 0)
})

test('embed reports an empty baseURL instead of requesting a relative URL', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1)]))
  const embedder = createEmbedder(config({ baseURL: '' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'not-configured')

  assert.match(error.message, /baseURL/)
  assert.equal(fake.callCount, 0)
})

test('embed reports a timeout when the request signal aborts', async () => {
  const fake = createFakeFetch((_url, init) => rejectOnAbort(init))
  const embedder = createEmbedder(config({ timeoutMs: 10 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectEmbeddingError(embedder.embed(['alpha']), 'timeout')

  assert.match(error.message, /timed out/)
  assert.equal(fake.calls[0].init?.signal?.aborted, true)
})

test('embed reports cancellation when the caller aborts', async () => {
  const fake = createFakeFetch((_url, init) => rejectOnAbort(init))
  const embedder = createEmbedder(config({ timeoutMs: 5000 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })
  const controller = new AbortController()

  const pending = embedder.embed(['alpha'], { signal: controller.signal })
  controller.abort()

  const error = await expectEmbeddingError(pending, 'cancelled')

  assert.match(error.message, /cancel/)
  assert.equal(fake.calls[0].init?.signal?.aborted, true)
})

test('embed reports cancellation when the caller aborts with a custom reason', async () => {
  const fake = createFakeFetch((_url, init) => rejectOnAbort(init))
  const embedder = createEmbedder(config({ timeoutMs: 5000 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })
  const controller = new AbortController()

  const pending = embedder.embed(['alpha'], { signal: controller.signal })
  controller.abort(new Error('custom stop'))

  const error = await expectEmbeddingError(pending, 'cancelled')

  assert.match(error.message, /cancel/)
  assert.equal(fake.calls[0].init?.signal?.aborted, true)
})

test('embed returns no vectors for no inputs without calling fetch', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([]))
  const embedder = createEmbedder(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const result = await embedder.embed([])

  assert.deepEqual(result.vectors, [])
  assert.equal(result.dim, 8)
  assert.equal(result.model, 'fake-model')
  assert.equal(fake.callCount, 0)
})

test('embed omits dimensions when the configured size is zero', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1, 5)]))
  const embedder = createEmbedder(config({ dimensions: 0 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const result = await embedder.embed(['alpha'])

  assert.equal(requestBody(fake).dimensions, undefined)
  assert.deepEqual(result.vectors[0], markedVector(1, 5))
  assert.equal(result.dim, 5)
})

test('embed rejects inconsistent vector lengths when the size is unset', async () => {
  const fake = createFakeFetch(() => embeddingsResponse([markedVector(1, 5), markedVector(2, 6)]))
  const embedder = createEmbedder(config({ dimensions: 0 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  await expectEmbeddingError(embedder.embed(['alpha', 'beta']), 'dimension-mismatch')
})

test('createFakeEmbedder produces deterministic vectors of the configured size', async () => {
  const first = createFakeEmbedder(8)
  const second = createFakeEmbedder(8)

  assert.equal(first.signature, 'fake|fake-embedder|8')
  assert.equal(first.signature, second.signature)

  const result = await first.embed(['alpha', 'beta'])
  assert.equal(result.vectors.length, 2)
  assert.equal(result.vectors[0].length, 8)
  assert.equal(result.dim, 8)
  assert.equal(result.model, 'fake-embedder')

  const firstAlpha = await first.embedOne('alpha')
  const secondAlpha = await second.embedOne('alpha')
  assert.deepEqual(firstAlpha, secondAlpha)
  assert.deepEqual(result.vectors[0], secondAlpha)
  assert.notDeepEqual(result.vectors[0].slice(0, 3), result.vectors[1].slice(0, 3))
  for (const value of firstAlpha) assert.ok(value >= -1 && value <= 1, `${value} out of range`)

  assert.equal((await createFakeEmbedder(4).embedOne('alpha')).length, 4)
})
