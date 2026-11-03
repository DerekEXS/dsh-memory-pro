import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  RerankError,
  createReranker,
  type RerankConfigLike,
  type RerankErrorCode,
  type RerankScore,
  type Reranker,
} from '../../src/model/rerank.ts'
import {
  blendRerank,
  rerankWithFallback,
  type BlendRow,
} from '../../src/retrieval/rerank.ts'
import { createFakeFetch, type FakeFetch } from '../fixtures/fake-providers.ts'

const BASE_CONFIG: RerankConfigLike = {
  enabled: true,
  protocol: 'dashscope',
  baseURL: 'https://rerank.test',
  apiKeyRef: 'bailian',
  model: 'rerank-model',
  topN: 20,
  timeoutMs: 1000,
  blendWeight: 0.6,
}

/** Clone the base config with per-test overrides. */
function config(overrides: Partial<RerankConfigLike> = {}): RerankConfigLike {
  return { ...BASE_CONFIG, ...overrides }
}

/** Build a JSON response the way a provider would. */
function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Decoded body of one recorded request. */
function requestBody(fake: FakeFetch, index = 0): unknown {
  return fake.calls[index].body
}

/** Headers of one recorded request. */
function requestHeaders(fake: FakeFetch, index = 0): Record<string, string> {
  return (fake.calls[index].init?.headers ?? {}) as Record<string, string>
}

/** Await a rejected rerank call and prove it failed with `code`. */
async function expectRerankError(
  promise: Promise<unknown>,
  code: RerankErrorCode,
): Promise<RerankError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof RerankError, `expected a RerankError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  assert.fail(`expected a RerankError with code "${code}"`)
}

/**
 * A fetch stub that rejects with the signal's reason, the way Node 24 `fetch`
 * does: a caller abort surfaces `signal.reason` verbatim, and the deadline
 * surfaces a `TimeoutError` `DOMException`.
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

/** One recorded fake-reranker invocation. */
interface FakeRerankerCall {
  query: string
  documents: string[]
  opts?: { topN?: number; signal?: AbortSignal }
}

/**
 * Build a recording fake reranker.
 *
 * `scores` is either a fixed result list or a function of the submitted texts;
 * a function may throw to simulate a provider failure. `topN`, when supplied,
 * is attached to the object the way `createReranker` attaches its resolved
 * configuration, so `rerankWithFallback` can honour it.
 */
function createFakeReranker(
  scores: RerankScore[] | ((documents: string[]) => RerankScore[]),
  topN?: number,
): { reranker: Reranker; calls: FakeRerankerCall[] } {
  const calls: FakeRerankerCall[] = []
  const reranker: Reranker & { topN?: number } = {
    async rerank(query, documents, opts): Promise<RerankScore[]> {
      calls.push({ query, documents: [...documents], opts })
      return typeof scores === 'function' ? scores(documents) : scores
    },
  }
  if (topN !== undefined) reranker.topN = topN
  return { reranker, calls }
}

// ---------------------------------------------------------------------------
// Provider protocols
// ---------------------------------------------------------------------------

test('dashscope posts the native rerank request and parses output.results', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      output: {
        results: [
          { index: 0, relevance_score: 0.93 },
          { index: 1, relevance_score: 0.12 },
        ],
      },
    }),
  )
  const reranker = createReranker(config({ baseURL: 'https://rerank.test/' }), {
    apiKey: 'sk-test-123',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('which one?', ['alpha', 'beta'])

  assert.equal(fake.callCount, 1)
  assert.equal(
    fake.calls[0].url,
    'https://rerank.test/api/v1/services/rerank/text-rerank/text-rerank',
  )
  assert.equal(fake.calls[0].init?.method, 'POST')
  assert.deepEqual(requestBody(fake), {
    model: 'rerank-model',
    input: { query: 'which one?', documents: ['alpha', 'beta'] },
    parameters: { return_documents: false, top_n: 20 },
  })
  assert.equal(requestHeaders(fake).Authorization, 'Bearer sk-test-123')
  assert.deepEqual(scores, [
    { index: 0, score: 0.93 },
    { index: 1, score: 0.12 },
  ])
})

test('jina posts /v1/rerank and sorts the results by score', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      results: [
        { index: 1, relevance_score: 0.8 },
        { index: 0, relevance_score: 0.2 },
      ],
    }),
  )
  const reranker = createReranker(config({ protocol: 'jina', topN: 3 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a', 'b'])

  assert.equal(fake.calls[0].url, 'https://rerank.test/v1/rerank')
  assert.deepEqual(requestBody(fake), {
    model: 'rerank-model',
    query: 'q',
    documents: ['a', 'b'],
    top_n: 3,
  })
  assert.deepEqual(scores, [
    { index: 1, score: 0.8 },
    { index: 0, score: 0.2 },
  ])
})

test('cohere posts /v2/rerank with the jina-style body', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({ results: [{ index: 0, relevance_score: 0.5 }] }),
  )
  const reranker = createReranker(config({ protocol: 'cohere', topN: 1 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a'])

  assert.equal(fake.calls[0].url, 'https://rerank.test/v2/rerank')
  assert.deepEqual(requestBody(fake), {
    model: 'rerank-model',
    query: 'q',
    documents: ['a'],
    top_n: 1,
  })
  assert.deepEqual(scores, [{ index: 0, score: 0.5 }])
})

test('tei posts /rerank without a model and accepts both response envelopes', async () => {
  const fake = createFakeFetch((_url, _init, body) => {
    const texts = (body as { texts: string[] }).texts
    return texts.length === 1
      ? jsonResponse([{ index: 0, score: 0.4 }])
      : jsonResponse({ results: [{ index: 1, score: 0.9 }] })
  })
  const reranker = createReranker(config({ protocol: 'tei', model: '' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const bare = await reranker.rerank('q', ['a'])
  const wrapped = await reranker.rerank('q', ['a', 'b'])

  assert.equal(fake.calls[0].url, 'https://rerank.test/rerank')
  assert.deepEqual(requestBody(fake, 0), { query: 'q', texts: ['a'], truncate: true })
  assert.deepEqual(bare, [{ index: 0, score: 0.4 }])
  assert.deepEqual(wrapped, [{ index: 1, score: 0.9 }])
})

test('generic posts /rerank and reads score or relevance_score', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      results: [
        { index: 1, relevance_score: 0.3 },
        { index: 0, score: 0.7 },
      ],
    }),
  )
  const reranker = createReranker(config({ protocol: 'generic', topN: 2 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a', 'b'])

  assert.equal(fake.calls[0].url, 'https://rerank.test/rerank')
  assert.deepEqual(requestBody(fake), {
    model: 'rerank-model',
    query: 'q',
    documents: ['a', 'b'],
    top_n: 2,
  })
  assert.deepEqual(scores, [
    { index: 0, score: 0.7 },
    { index: 1, score: 0.3 },
  ])
})

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test('rerank truncates to topN and forwards it in the request', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      results: [
        { index: 0, relevance_score: 0.2 },
        { index: 1, relevance_score: 0.9 },
        { index: 2, relevance_score: 0.5 },
      ],
    }),
  )
  const reranker = createReranker(config({ protocol: 'generic', topN: 2 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a', 'b', 'c'])

  assert.equal((requestBody(fake) as { top_n: number }).top_n, 2)
  assert.deepEqual(scores, [
    { index: 1, score: 0.9 },
    { index: 2, score: 0.5 },
  ])
})

test('rerank lets the call override topN', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      results: [
        { index: 0, relevance_score: 0.2 },
        { index: 1, relevance_score: 0.9 },
      ],
    }),
  )
  const reranker = createReranker(config({ protocol: 'jina', topN: 5 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a', 'b'], { topN: 1 })

  assert.equal((requestBody(fake) as { top_n: number }).top_n, 1)
  assert.deepEqual(scores, [{ index: 1, score: 0.9 }])
})

test('rerank keeps the highest score for a duplicated index', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      results: [
        { index: 0, relevance_score: 0.4 },
        { index: 0, relevance_score: 0.9 },
        { index: 0, relevance_score: 0.2 },
        { index: 1, relevance_score: 0.2 },
      ],
    }),
  )
  const reranker = createReranker(config({ protocol: 'generic' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a', 'b'])

  assert.deepEqual(scores, [
    { index: 0, score: 0.9 },
    { index: 1, score: 0.2 },
  ])
})

test('rerank clamps out-of-range scores onto [0, 1]', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({
      results: [
        { index: 0, score: 1.7 },
        { index: 1, score: -0.4 },
      ],
    }),
  )
  const reranker = createReranker(config({ protocol: 'tei' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const scores = await reranker.rerank('q', ['a', 'b'])

  assert.deepEqual(scores, [
    { index: 0, score: 1 },
    { index: 1, score: 0 },
  ])
})

test('rerank rejects an index outside the document list', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({ results: [{ index: 2, relevance_score: 0.5 }] }),
  )
  const reranker = createReranker(config({ protocol: 'generic' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectRerankError(reranker.rerank('q', ['a', 'b']), 'invalid-response')

  assert.match(error.message, /index/)
})

test('rerank rejects a malformed results collection', async () => {
  const fake = createFakeFetch(() => jsonResponse({ results: 'not-an-array' }))
  const reranker = createReranker(config({ protocol: 'generic' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  await expectRerankError(reranker.rerank('q', ['a']), 'invalid-response')
})

test('rerank rejects an entry without a finite score', async () => {
  const fake = createFakeFetch(() =>
    jsonResponse({ results: [{ index: 0, score: null }] }),
  )
  const reranker = createReranker(config({ protocol: 'generic' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'invalid-response')

  assert.match(error.message, /score/)
})

// ---------------------------------------------------------------------------
// Configuration and credentials
// ---------------------------------------------------------------------------

test('rerank returns no scores for no documents without calling fetch', async () => {
  const fake = createFakeFetch(() => jsonResponse({ results: [] }))
  const reranker = createReranker(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const scores = await reranker.rerank('q', [])

  assert.deepEqual(scores, [])
  assert.equal(fake.callCount, 0)
})

test('rerank requires an API key and never calls fetch without one', async () => {
  const fake = createFakeFetch(() => jsonResponse({ results: [] }))
  const reranker = createReranker(config(), { fetchImpl: fake })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'not-configured')

  assert.match(error.message, /bailian/)
  assert.equal(fake.callCount, 0)
})

test('rerank reads the key from the injected resolver', async () => {
  const fake = createFakeFetch(() => jsonResponse({ output: { results: [] } }))
  const refs: string[] = []
  const reranker = createReranker(config(), {
    fetchImpl: fake,
    getApiKey: async (ref) => {
      refs.push(ref)
      return 'sk-from-store'
    },
  })

  await reranker.rerank('q', ['a'])

  assert.deepEqual(refs, ['bailian'])
  assert.equal(requestHeaders(fake).Authorization, 'Bearer sk-from-store')
})

test('rerank treats a missing credentials-store entry as not configured', async () => {
  const fake = createFakeFetch(() => jsonResponse({ results: [] }))
  const reranker = createReranker(config(), {
    fetchImpl: fake,
    getApiKey: async () => undefined,
  })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'not-configured')

  assert.match(error.message, /bailian/)
  assert.equal(fake.callCount, 0)
})

test('rerank refuses an unsupported protocol', async () => {
  const fake = createFakeFetch(() => jsonResponse({ results: [] }))
  const reranker = createReranker(config({ protocol: 'bogus' }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'unsupported-protocol')

  assert.match(error.message, /bogus/)
  assert.equal(fake.callCount, 0)
})

test('rerank refuses to run when reranking is disabled', async () => {
  const fake = createFakeFetch(() => jsonResponse({ results: [] }))
  const reranker = createReranker(config({ enabled: false }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'not-configured')

  assert.match(error.message, /disabled/)
  assert.equal(fake.callCount, 0)
})

test('rerank reports an empty baseURL and an empty model', async () => {
  const emptyBaseURL = createReranker(config({ baseURL: ' ' }), {
    apiKey: 'sk-test',
    fetchImpl: createFakeFetch(() => jsonResponse({ results: [] })),
  })
  const baseError = await expectRerankError(emptyBaseURL.rerank('q', ['a']), 'not-configured')
  assert.match(baseError.message, /baseURL/)

  const emptyModel = createReranker(config({ model: '' }), {
    apiKey: 'sk-test',
    fetchImpl: createFakeFetch(() => jsonResponse({ results: [] })),
  })
  const modelError = await expectRerankError(emptyModel.rerank('q', ['a']), 'not-configured')
  assert.match(modelError.message, /model/)
})

// ---------------------------------------------------------------------------
// Transport failures
// ---------------------------------------------------------------------------

test('rerank maps a non-2xx response to http without leaking the key', async () => {
  const fake = createFakeFetch(
    () => new Response('the key sk-secret-123 is not authorized', { status: 401 }),
  )
  const reranker = createReranker(config(), { apiKey: 'sk-secret-123', fetchImpl: fake })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'http')

  assert.match(error.message, /401/)
  assert.doesNotMatch(error.message, /sk-secret-123/)
  assert.match(error.message, /\[redacted\]/)
})

test('rerank maps a transport failure to an http error', async () => {
  const fake = createFakeFetch(() => {
    throw new TypeError('fetch failed')
  })
  const reranker = createReranker(config(), { apiKey: 'sk-test', fetchImpl: fake })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'http')

  assert.match(error.message, /fetch failed/)
})

test('rerank treats a non-JSON body as an invalid response', async () => {
  const fake = createFakeFetch(() => new Response('<html>gateway</html>', { status: 200 }))
  const reranker = createReranker(config(), { apiKey: 'sk-test', fetchImpl: fake })

  await expectRerankError(reranker.rerank('q', ['a']), 'invalid-response')
})

test('rerank reports a timeout when the request signal aborts', async () => {
  const fake = createFakeFetch((_url, init) => rejectOnAbort(init))
  const reranker = createReranker(config({ timeoutMs: 10 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })

  const error = await expectRerankError(reranker.rerank('q', ['a']), 'timeout')

  assert.match(error.message, /timed out/)
  assert.equal(fake.calls[0].init?.signal?.aborted, true)
})

test('rerank reports cancellation when the caller aborts', async () => {
  const fake = createFakeFetch((_url, init) => rejectOnAbort(init))
  const reranker = createReranker(config({ timeoutMs: 5000 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })
  const controller = new AbortController()

  const pending = reranker.rerank('q', ['a'], { signal: controller.signal })
  controller.abort()

  const error = await expectRerankError(pending, 'cancelled')

  assert.match(error.message, /cancel/)
  assert.equal(fake.calls[0].init?.signal?.aborted, true)
})

// ---------------------------------------------------------------------------
// Blend formula
// ---------------------------------------------------------------------------

test('blendRerank with weight 0 keeps the fused scores in fused order', () => {
  const fused: BlendRow[] = [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.5 },
  ]

  const blended = blendRerank(
    fused,
    [
      { id: 'b', score: 0.9 },
      { id: 'a', score: 0.1 },
    ],
    0,
  )

  assert.deepEqual(blended, [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.5 },
  ])
})

test('blendRerank with weight 1 uses rerank scores and penalizes omitted candidates', () => {
  const blended = blendRerank(
    [
      { id: 'a', score: 1 },
      { id: 'b', score: 0.5 },
      { id: 'c', score: 0.25 },
    ],
    [
      { id: 'a', score: 0.9 },
      { id: 'b', score: 0.1 },
    ],
    1,
  )

  assert.equal(blended[0].score, 0.9)
  assert.equal(blended[1].score, 0.1)
  // A candidate the reranker did not score keeps 80% of its fused score.
  assert.equal(blended[2].score, 0.25 * 0.8)
})

test('blendRerank blends rerank and fused scores at weight 0.6', () => {
  const fused: BlendRow[] = [
    { id: 'alpha', score: 1 },
    { id: 'beta', score: 0.5 },
    { id: 'gamma', score: 0.2 },
  ]
  const reranked = [
    { id: 'beta', score: 0.9 },
    { id: 'alpha', score: 0.2 },
  ]

  const blended = blendRerank(fused, reranked, 0.6)

  // Order follows `fused`; the reranker only supplies scores.
  assert.deepEqual(
    blended.map((row) => row.id),
    ['alpha', 'beta', 'gamma'],
  )
  assert.equal(blended[0].score, 0.6 * 0.2 + 0.4 * 1)
  assert.equal(blended[1].score, 0.6 * 0.9 + 0.4 * 0.5)
  assert.equal(blended[2].score, 0.6 * (0.2 * 0.8) + 0.4 * 0.2)
  // Inputs are never mutated.
  assert.equal(fused[0].score, 1)
  assert.equal(reranked[1].score, 0.2)
})

test('blendRerank clamps out-of-range weights', () => {
  const fused: BlendRow[] = [{ id: 'a', score: 0.5 }]
  const reranked = [{ id: 'a', score: 1 }]

  assert.deepEqual(blendRerank(fused, reranked, -1), blendRerank(fused, reranked, 0))
  assert.deepEqual(blendRerank(fused, reranked, 2), blendRerank(fused, reranked, 1))
  assert.deepEqual(blendRerank(fused, reranked, Number.NaN), blendRerank(fused, reranked, 0))
})

test('blendRerank takes the highest duplicated rerank score', () => {
  const blended = blendRerank(
    [
      { id: 'a', score: 0.5 },
      { id: 'b', score: 0.4 },
    ],
    [
      { id: 'a', score: 0.2 },
      { id: 'a', score: 0.8 },
      { id: 'a', score: 0.5 },
      { id: 'b', score: 1 },
    ],
    1,
  )

  assert.deepEqual(blended, [
    { id: 'a', score: 0.8 },
    { id: 'b', score: 1 },
  ])
})

// ---------------------------------------------------------------------------
// Blending with fallback
// ---------------------------------------------------------------------------

test('rerankWithFallback blends rerank scores without reordering the fused rows', async () => {
  const fused: BlendRow[] = [
    { id: 'alpha', score: 1 },
    { id: 'beta', score: 0.6 },
    { id: 'gamma', score: 0.3 },
  ]
  const documents = new Map([
    ['alpha', 'alpha doc'],
    ['beta', 'beta doc'],
    ['gamma', 'gamma doc'],
  ])
  // The reranker promotes beta above alpha: the blended scores must show it,
  // while the row order stays the fused order for the pipeline to sort later.
  const { reranker, calls } = createFakeReranker([
    { index: 0, score: 0.1 },
    { index: 1, score: 0.95 },
    { index: 2, score: 0.3 },
  ])

  const result = await rerankWithFallback({
    fused,
    query: 'which memory?',
    documents,
    reranker,
    weight: 0.6,
  })

  assert.equal(result.fallback, false)
  assert.equal(result.reason, undefined)
  assert.deepEqual(result.rows, [
    { id: 'alpha', score: 0.6 * 0.1 + 0.4 * 1 },
    { id: 'beta', score: 0.6 * 0.95 + 0.4 * 0.6 },
    { id: 'gamma', score: 0.6 * 0.3 + 0.4 * 0.3 },
  ])
  assert.ok(result.rows[1].score > result.rows[0].score)
  assert.deepEqual(calls[0].documents, ['alpha doc', 'beta doc', 'gamma doc'])
  assert.equal(calls[0].query, 'which memory?')
  assert.equal(calls[0].opts?.topN, 3)
})

test('rerankWithFallback reranks only the first topN fused candidates', async () => {
  const fused: BlendRow[] = [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.8 },
    { id: 'c', score: 0.6 },
    { id: 'd', score: 0.4 },
  ]
  const documents = new Map(fused.map((row) => [row.id, `${row.id} doc`]))
  const { reranker, calls } = createFakeReranker([
    { index: 0, score: 1 },
    { index: 1, score: 0.5 },
  ])
  const controller = new AbortController()

  const result = await rerankWithFallback({
    fused,
    query: 'q',
    documents,
    reranker,
    weight: 1,
    topN: 2,
    signal: controller.signal,
  })

  assert.deepEqual(calls[0].documents, ['a doc', 'b doc'])
  assert.equal(calls[0].opts?.topN, 2)
  assert.equal(calls[0].opts?.signal, controller.signal)
  assert.equal(result.fallback, false)
  assert.deepEqual(result.rows, [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.5 },
    { id: 'c', score: 0.6 * 0.8 },
    { id: 'd', score: 0.4 * 0.8 },
  ])
})

test('rerankWithFallback honours the reranker configuration topN by default', async () => {
  const fake = createFakeFetch((_url, _init, body) => {
    const documents = (body as { documents: string[] }).documents
    return jsonResponse({
      results: documents.map((_document, index) => ({
        index,
        relevance_score: 0.5 + index * 0.1,
      })),
    })
  })
  const reranker = createReranker(config({ protocol: 'generic', topN: 2 }), {
    apiKey: 'sk-test',
    fetchImpl: fake,
  })
  const fused: BlendRow[] = [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.8 },
    { id: 'c', score: 0.6 },
  ]
  const documents = new Map(fused.map((row) => [row.id, `${row.id} doc`]))

  const result = await rerankWithFallback({ fused, query: 'q', documents, reranker, weight: 1 })

  assert.equal(fake.callCount, 1)
  assert.deepEqual((requestBody(fake) as { documents: string[] }).documents, ['a doc', 'b doc'])
  assert.equal(result.fallback, false)
  assert.deepEqual(result.rows, [
    { id: 'a', score: 0.5 },
    { id: 'b', score: 0.6 },
    { id: 'c', score: 0.6 * 0.8 },
  ])
})

test('rerankWithFallback sends only candidates that have document text', async () => {
  const fused: BlendRow[] = [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.8 },
  ]
  const { reranker, calls } = createFakeReranker([{ index: 0, score: 0.5 }])

  const result = await rerankWithFallback({
    fused,
    query: 'q',
    documents: new Map([['a', 'a doc']]),
    reranker,
    weight: 1,
  })

  assert.deepEqual(calls[0].documents, ['a doc'])
  assert.equal(result.fallback, false)
  assert.deepEqual(result.rows, [
    { id: 'a', score: 0.5 },
    { id: 'b', score: 0.8 * 0.8 },
  ])
})

test('rerankWithFallback returns the fused rows when the reranker fails', async () => {
  const fused: BlendRow[] = [
    { id: 'a', score: 1 },
    { id: 'b', score: 0.4 },
  ]
  const { reranker } = createFakeReranker(() => {
    throw new RerankError('timeout', 'request to https://rerank.test timed out after 5000ms')
  })

  const result = await rerankWithFallback({
    fused,
    query: 'q',
    documents: new Map([
      ['a', 'a doc'],
      ['b', 'b doc'],
    ]),
    reranker,
    weight: 0.6,
  })

  assert.equal(result.fallback, true)
  assert.equal(result.rows, fused)
  assert.match(result.reason ?? '', /timeout/)
  assert.doesNotMatch(result.reason ?? '', /sk-/)
})

test('rerankWithFallback degrades on any thrown error', async () => {
  const fused: BlendRow[] = [{ id: 'a', score: 1 }]
  const { reranker } = createFakeReranker(() => {
    throw new Error('provider exploded')
  })

  const result = await rerankWithFallback({
    fused,
    query: 'q',
    documents: new Map([['a', 'a doc']]),
    reranker,
    weight: 0.6,
  })

  assert.equal(result.fallback, true)
  assert.equal(result.rows, fused)
  assert.match(result.reason ?? '', /provider exploded/)
})

test('rerankWithFallback returns no rows for no candidates without calling the reranker', async () => {
  const { reranker, calls } = createFakeReranker([])

  const result = await rerankWithFallback({
    fused: [],
    query: 'q',
    documents: new Map(),
    reranker,
    weight: 0.6,
  })

  assert.deepEqual(result, { rows: [], fallback: false })
  assert.equal(calls.length, 0)
})

test('rerankWithFallback degrades when no candidate has document text', async () => {
  const fused: BlendRow[] = [{ id: 'a', score: 1 }]
  const { reranker, calls } = createFakeReranker([])

  const result = await rerankWithFallback({
    fused,
    query: 'q',
    documents: new Map(),
    reranker,
    weight: 0.6,
  })

  assert.equal(result.fallback, true)
  assert.equal(result.rows, fused)
  assert.match(result.reason ?? '', /text/)
  assert.equal(calls.length, 0)
})
