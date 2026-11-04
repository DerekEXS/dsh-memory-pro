import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DedupError,
  decideAdmission,
  decideDedup,
  fallbackDecision,
  parseDedupDecision,
  type CandidateRef,
} from '../../src/model/dedupe.ts'
import { createFakeGenerator } from '../fixtures/fake-llm.ts'

/** Ids the parser may target in these tests. */
const ALLOWED = ['mem-1', 'mem-2']

/** One similar existing memory. */
function similarMemory(id: string, score: number, l0 = 'Existing summary'): CandidateRef {
  return { id, score, l0, l1: `${l0} overview` }
}

/** Capture a thrown {@link DedupError} for assertions. */
function dedupErrorOf(run: () => unknown): DedupError {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof DedupError, `expected a DedupError, got ${String(error)}`)
    return error
  }
  assert.fail('expected a DedupError to be thrown')
}

test('parseDedupDecision accepts a CREATE response with surrounding prose', () => {
  const decision = parseDedupDecision(
    'Here is the verdict:\n{"action":"CREATE","reason":"no match"}\nThanks.',
    ALLOWED,
  )

  assert.deepEqual(decision, { action: 'CREATE', reason: 'no match' })
})

test('parseDedupDecision accepts a MERGE response and normalizes its tags', () => {
  const decision = parseDedupDecision(
    JSON.stringify({
      action: 'MERGE',
      targetId: 'mem-1',
      mergedL0: '  Merged summary  ',
      mergedL1: 'Merged overview',
      tags: [' a ', 'A', 'b', 'c', 'd', 'e', 'f', 'g'],
      reason: 'same preference',
    }),
    ALLOWED,
  )

  assert.equal(decision.action, 'MERGE')
  assert.equal(decision.targetId, 'mem-1')
  assert.equal(decision.mergedL0, 'Merged summary')
  assert.equal(decision.mergedL1, 'Merged overview')
  assert.deepEqual(decision.tags, ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.equal(decision.reason, 'same preference')
})

test('parseDedupDecision accepts a lowercase action', () => {
  const decision = parseDedupDecision('{"action":"skip","targetId":"mem-2"}', ALLOWED)

  assert.equal(decision.action, 'SKIP')
  assert.equal(decision.targetId, 'mem-2')
})

test('parseDedupDecision rejects a response that is not JSON', () => {
  const error = dedupErrorOf(() => parseDedupDecision('{"action":', ALLOWED))

  assert.equal(error.code, 'invalid-json')
  assert.match(error.message, /invalid-json/)
})

test('parseDedupDecision rejects an unknown action', () => {
  const error = dedupErrorOf(() => parseDedupDecision('{"action":"DELETE"}', ALLOWED))

  assert.equal(error.code, 'invalid-shape')
})

test('parseDedupDecision rejects a target outside the allowed ids', () => {
  const error = dedupErrorOf(() =>
    parseDedupDecision('{"action":"SKIP","targetId":"mem-9"}', ALLOWED),
  )

  assert.equal(error.code, 'invalid-shape')
  assert.doesNotMatch(error.message, /mem-9/, 'the message never quotes the response')
})

test('parseDedupDecision requires a target for SKIP and SUPERSEDE', () => {
  for (const action of ['SKIP', 'SUPERSEDE']) {
    const error = dedupErrorOf(() => parseDedupDecision(JSON.stringify({ action }), ALLOWED))
    assert.equal(error.code, 'invalid-shape')
  }
})

test('parseDedupDecision requires merged text for MERGE', () => {
  const base = { action: 'MERGE', targetId: 'mem-1' }
  for (const missing of ['mergedL0', 'mergedL1']) {
    const error = dedupErrorOf(() =>
      parseDedupDecision(JSON.stringify({ ...base, mergedL1: 'ok', mergedL0: 'ok', [missing]: '' }), ALLOWED),
    )
    assert.equal(error.code, 'invalid-shape')
  }
})

test('parseDedupDecision rejects an unknown target even for CREATE', () => {
  const error = dedupErrorOf(() =>
    parseDedupDecision('{"action":"CREATE","targetId":"ghost"}', ALLOWED),
  )

  assert.equal(error.code, 'invalid-shape')
})

test('fallbackDecision creates when there is nothing similar', () => {
  assert.deepEqual(fallbackDecision([], 0.7), {
    action: 'CREATE',
    reason: 'no similar memories',
  })
})

test('fallbackDecision skips when the best score reaches the threshold', () => {
  const decision = fallbackDecision(
    [similarMemory('mem-1', 0.5), similarMemory('mem-2', 0.9)],
    0.7,
  )

  assert.equal(decision.action, 'SKIP')
  assert.equal(decision.targetId, 'mem-2')
})

test('fallbackDecision creates when the best score stays below the threshold', () => {
  const decision = fallbackDecision([similarMemory('mem-1', 0.69)], 0.7)

  assert.equal(decision.action, 'CREATE')
  assert.equal(decision.targetId, undefined)
})

test('fallbackDecision treats an exact threshold score as similar', () => {
  const decision = fallbackDecision([similarMemory('mem-1', 0.7)], 0.7)

  assert.equal(decision.action, 'SKIP')
  assert.equal(decision.targetId, 'mem-1')
})

test('decideAdmission accepts a candidate exactly at the thresholds', () => {
  const admitted = decideAdmission(
    { importance: 0.35, confidence: 0.3, l0: '12345678' },
    { minImportance: 0.35, minConfidence: 0.3, minTextLength: 8 },
  )

  assert.equal(admitted, true)
})

test('decideAdmission rejects low scores and short summaries', () => {
  const config = { minImportance: 0.35, minConfidence: 0.3, minTextLength: 8 }

  assert.equal(decideAdmission({ importance: 0.34, confidence: 0.9, l0: 'long enough' }, config), false)
  assert.equal(decideAdmission({ importance: 0.9, confidence: 0.29, l0: 'long enough' }, config), false)
  assert.equal(decideAdmission({ importance: 0.9, confidence: 0.9, l0: ' 1234567 ' }, config), false)
  assert.equal(decideAdmission({ importance: 0.9, confidence: 0.9, l0: ' 12345678 ' }, config), true)
})

test('decideAdmission rejects a non-finite score', () => {
  const admitted = decideAdmission(
    { importance: Number.NaN, confidence: 0.9, l0: 'long enough' },
    { minImportance: 0.35, minConfidence: 0.3, minTextLength: 8 },
  )

  assert.equal(admitted, false)
})

test('decideDedup asks the model and returns its decision', async () => {
  const generator = createFakeGenerator([
    '{"action":"MERGE","targetId":"mem-1","mergedL0":"Merged","mergedL1":"Merged overview","tags":["pnpm"]}',
  ])

  const decision = await decideDedup({
    generate: generator,
    similar: [similarMemory('mem-1', 0.92, 'Prefers pnpm')],
    candidate: { kind: 'preference', l0: 'Uses pnpm', l1: 'The user uses pnpm.' },
  })

  assert.equal(decision.action, 'MERGE')
  assert.equal(decision.targetId, 'mem-1')
  assert.equal(generator.callCount, 1)
  const request = generator.lastRequest!
  assert.match(request.system, /deduplicat/i)
  assert.match(request.system, /MERGE/)
  assert.match(request.user, /mem-1/)
  assert.match(request.user, /Prefers pnpm/)
  assert.match(request.user, /Uses pnpm/)
})

test('decideDedup skips the model call when nothing is similar', async () => {
  const generator = createFakeGenerator([])

  const decision = await decideDedup({
    generate: generator,
    similar: [],
    candidate: { kind: 'fact', l0: 'New fact', l1: 'A new fact.' },
  })

  assert.deepEqual(decision, { action: 'CREATE', reason: 'no similar memories' })
  assert.equal(generator.callCount, 0)
})

test('decideDedup falls back when the model call fails', async () => {
  const generator = createFakeGenerator([new Error('provider down')])

  const decision = await decideDedup({
    generate: generator,
    similar: [similarMemory('mem-1', 0.91)],
    candidate: { kind: 'fact', l0: 'New fact', l1: 'A new fact.' },
  })

  assert.equal(decision.action, 'SKIP')
  assert.equal(decision.targetId, 'mem-1')
})

test('decideDedup falls back when the response is unusable', async () => {
  const generator = createFakeGenerator(['no json here'])

  const decision = await decideDedup({
    generate: generator,
    similar: [similarMemory('mem-1', 0.4)],
    candidate: { kind: 'fact', l0: 'New fact', l1: 'A new fact.' },
  })

  assert.equal(decision.action, 'CREATE')
  assert.equal(decision.targetId, undefined)
})

test('decideDedup falls back when the model targets an unknown memory', async () => {
  const generator = createFakeGenerator(['{"action":"SKIP","targetId":"ghost"}'])

  const decision = await decideDedup({
    generate: generator,
    similar: [similarMemory('mem-1', 0.95)],
    candidate: { kind: 'fact', l0: 'New fact', l1: 'A new fact.' },
  })

  assert.equal(decision.action, 'SKIP')
  assert.equal(decision.targetId, 'mem-1')
})

test('decideDedup reports a degraded fallback without leaking the model output', async () => {
  const generator = createFakeGenerator([new Error('provider down')])
  const reported: unknown[] = []

  const decision = await decideDedup({
    generate: generator,
    similar: [similarMemory('mem-1', 0.91)],
    candidate: { kind: 'fact', l0: 'New fact', l1: 'A new fact.' },
    onFallback: (error) => {
      reported.push(error)
    },
  })

  assert.equal(decision.action, 'SKIP')
  assert.equal(reported.length, 1, 'the fallback is reported once')
  assert.equal(reported[0], undefined, 'the model output is never forwarded')
})

test('decideDedup does not report the ordinary no-similar shortcut', async () => {
  let reported = 0

  await decideDedup({
    generate: createFakeGenerator([]),
    similar: [],
    candidate: { kind: 'fact', l0: 'New fact', l1: 'A new fact.' },
    onFallback: () => {
      reported += 1
    },
  })

  assert.equal(reported, 0)
})
