import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ExtractionError,
  createExtractor,
  parseCandidates,
  type ExtractorDeps,
} from '../../src/model/extractor.ts'
import {
  EXTRACTION_SYSTEM_PROMPT,
  buildExtractionSystemPrompt,
  buildExtractionUserText,
} from '../../src/model/prompts.ts'
import { createFakeGenerator } from '../fixtures/fake-llm.ts'

/** Two valid memories plus one entry that exercises every normalisation rule. */
const VALID_JSON = JSON.stringify({
  memories: [
    {
      kind: 'preference',
      l0: 'Prefers pnpm',
      l1: 'Uses pnpm for every workspace command.',
      l2: 'The user said: always use pnpm, never npm.',
      importance: 1.4,
      confidence: -0.2,
      tags: ['pnpm', 'pnpm', 'tooling'],
      grounding: 'always use pnpm',
    },
    {
      kind: 'fact',
      l0: 'Repository uses TypeScript',
      l1: 'Every module is TypeScript compiled by tsc.',
      importance: 0.8,
      confidence: 0.75,
    },
  ],
})

/** Assert that a parse attempt throws one exact {@link ExtractionError} code. */
function expectCode(fn: () => unknown, code: 'invalid-json' | 'invalid-shape'): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ExtractionError, `expected ExtractionError, got ${String(error)}`)
    assert.equal(error.code, code)
    assert.ok(
      error.message.startsWith(`${code}: `),
      `the message starts with its code, got ${error.message}`,
    )
    return true
  })
}

/** One memory object with only the required fields. */
function memory(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'fact', l0: 'A durable fact', l1: 'Some structured detail.', ...overrides }
}

test('parseCandidates normalises a valid response', () => {
  const candidates = parseCandidates(VALID_JSON)

  assert.equal(candidates.length, 2)
  const [preference, fact] = candidates
  assert.equal(preference.kind, 'preference')
  assert.equal(preference.l0, 'Prefers pnpm')
  assert.equal(preference.l1, 'Uses pnpm for every workspace command.')
  assert.equal(preference.l2, 'The user said: always use pnpm, never npm.')
  assert.equal(preference.importance, 1, 'importance clamps to 1')
  assert.equal(preference.confidence, 0, 'confidence clamps to 0')
  assert.deepEqual(preference.tags, ['pnpm', 'tooling'], 'tags are deduplicated')
  assert.equal(preference.grounding, 'always use pnpm')

  assert.equal(fact.kind, 'fact')
  assert.deepEqual(fact.tags, [], 'missing tags become an empty list')
  assert.equal(fact.l2, undefined, 'missing l2 stays absent')
  assert.equal(fact.grounding, undefined, 'missing grounding stays absent')
})

test('parseCandidates separates summary from original evidence and assigns DEC/EVD ids', () => {
  const candidates = parseCandidates(JSON.stringify({
    memories: [memory({
      kind: 'decision',
      l0: 'Use journald',
      l1: 'The user selected journald.',
      evidence: { text: '就按 B 来，用 journald', quote: '用 journald' },
    })],
  }))
  const candidate = candidates[0]
  assert.equal(candidate.l0, 'Use journald')
  assert.deepEqual(candidate.evidence, { text: '就按 B 来，用 journald', quote: '用 journald' })
  assert.equal(candidate.l2, '就按 B 来，用 journald', 'evidence.text is retained as immutable l2')
  assert.equal(candidate.grounding, '用 journald')
  assert.match(candidate.decisionId ?? '', /^DEC-[0-9a-f-]{36}$/u)
  assert.match(candidate.evidenceId ?? '', /^EVD-[0-9a-f-]{36}$/u)
})

test('parseCandidates keeps legacy evidence fields but does not number evidence-less decisions', () => {
  const [legacy, missing] = parseCandidates(JSON.stringify({
    memories: [
      memory({ kind: 'decision', l2: 'Use journald', grounding: 'journald' }),
      memory({ kind: 'decision', l0: 'No evidence' }),
    ],
  }))
  assert.deepEqual(legacy.evidence, { text: 'Use journald', quote: 'journald' })
  assert.ok(legacy.decisionId)
  assert.ok(legacy.evidenceId)
  assert.equal(missing.evidence, undefined)
  assert.equal(missing.decisionId, undefined)
  assert.equal(missing.evidenceId, undefined)
})

test('parseCandidates defaults missing scores to 0.5', () => {
  const candidates = parseCandidates(JSON.stringify({ memories: [memory()] }))

  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].importance, 0.5)
  assert.equal(candidates[0].confidence, 0.5)
})

test('a candidate with keep:false is parsed but marked for dropping', async () => {
  const generator = createFakeGenerator([
    JSON.stringify({ memories: [
      { keep: true, kind: 'fact', l0: 'Keep this', l1: 'd' },
      { keep: false, kind: 'fact', l0: 'Drop this', l1: 'd' },
    ] }),
  ])
  const extractor = createExtractor(baseDeps(generator))
  const out = await extractor.extract({ text: '[user] hi' })
  assert.deepEqual(out.map((c) => c.keep), [true, false])
})

test('a candidate without keep defaults to true', async () => {
  const generator = createFakeGenerator([
    JSON.stringify({ memories: [{ kind: 'fact', l0: 'Legacy', l1: 'd' }] }),
  ])
  const out = await createExtractor(baseDeps(generator)).extract({ text: '[user] hi' })
  assert.equal(out[0].keep, true)
})

test('parseCandidates truncates long fields, tag count and each tag', () => {
  const longTag = 't'.repeat(80)
  const candidates = parseCandidates(
    JSON.stringify({
      memories: [
        memory({
          l0: 'l'.repeat(250),
          l1: 'm'.repeat(900),
          l2: 'n'.repeat(5000),
          tags: [longTag, 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
          grounding: 'g'.repeat(400),
        }),
      ],
    }),
  )

  assert.equal(candidates[0].l0.length, 200)
  assert.equal(candidates[0].l1.length, 800)
  assert.equal(candidates[0].l2?.length, 4000)
  assert.equal(candidates[0].tags.length, 6, 'at most six tags survive')
  assert.equal(candidates[0].tags[0].length, 40, 'each tag is bounded')
  assert.equal(candidates[0].grounding?.length, 200)
})

test('parseCandidates deduplicates candidates by normalised l0', () => {
  const candidates = parseCandidates(
    JSON.stringify({
      memories: [
        memory({ l0: '  Same Summary  ' }),
        memory({ l0: 'same summary', kind: 'event' }),
        memory({ l0: 'Different summary', kind: 'event' }),
      ],
    }),
  )

  assert.equal(candidates.length, 2)
  assert.equal(candidates[0].l0, 'Same Summary')
  assert.equal(candidates[0].kind, 'fact', 'the first occurrence wins')
  assert.equal(candidates[1].l0, 'Different summary')
})

test('parseCandidates caps the result at maxCandidates', () => {
  const raw = JSON.stringify({
    memories: [
      memory({ l0: 'one' }),
      memory({ l0: 'two' }),
      memory({ l0: 'three' }),
      memory({ l0: 'four' }),
    ],
  })

  assert.equal(parseCandidates(raw, 2).length, 2)
  assert.deepEqual(
    parseCandidates(raw, 2).map((candidate) => candidate.l0),
    ['one', 'two'],
  )
  assert.deepEqual(parseCandidates(raw, 0), [])
  assert.deepEqual(parseCandidates('{"memories":[]}'), [], 'an empty list is valid')
})

test('parseCandidates tolerates markdown fences and surrounding prose', () => {
  const raw = [
    'Sure, here are the memories:',
    '```json',
    JSON.stringify({ memories: [memory({ l0: 'Fenced memory' })] }),
    '```',
    'Let me know if you need anything else.',
  ].join('\n')

  const candidates = parseCandidates(raw)
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].l0, 'Fenced memory')
})

test('parseCandidates throws invalid-json for malformed JSON', () => {
  expectCode(() => parseCandidates('{"memories": ['), 'invalid-json')
  expectCode(() => parseCandidates('the model refused to answer'), 'invalid-json')
})

test('parseCandidates throws invalid-shape for a wrong structure', () => {
  expectCode(() => parseCandidates('{"memories": {"kind": "fact"}}'), 'invalid-shape')
  expectCode(() => parseCandidates('{"results": []}'), 'invalid-shape')
  expectCode(() => parseCandidates(JSON.stringify({ memories: [memory({ kind: 'bogus' })] })), 'invalid-shape')
  expectCode(() => parseCandidates(JSON.stringify({ memories: [memory({ l0: '   ' })] })), 'invalid-shape')
  expectCode(() => parseCandidates(JSON.stringify({ memories: [{ kind: 'fact', l0: 'x' }] })), 'invalid-shape')
})

test('buildExtractionSystemPrompt injects the candidate cap', () => {
  assert.match(EXTRACTION_SYSTEM_PROMPT, /\{\{maxCandidates\}\}/)
  const prompt = buildExtractionSystemPrompt(3)
  assert.doesNotMatch(prompt, /\{\{maxCandidates\}\}/)
  assert.match(prompt, /at most 3 memories/i)
  assert.match(prompt, /JSON/)
  assert.match(prompt, /immutable evidence/i)
  assert.match(prompt, /evidence\.text/)
  assert.match(prompt, /evidence\.quote/)
  assert.match(prompt, /Important decisions require both/)
  assert.match(prompt, /DEC-<uuid7>/)
  assert.match(prompt, /EVD-<uuid7>/)
})

test('parseCandidates tolerates trailing prose that contains a closing brace', () => {
  const raw = [
    'Here are the memories:',
    '```json',
    JSON.stringify({
      memories: [memory({ l0: 'brace safe', l1: 'Use { and } literally.' })],
    }),
    '```',
    'This set {a, b} is only an example; a stray } must not break parsing.',
  ].join('\n')

  const candidates = parseCandidates(raw)
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].l0, 'brace safe')
})

test('parseCandidates validates every entry before applying maxCandidates', () => {
  const raw = JSON.stringify({
    memories: [
      memory({ l0: 'one' }),
      memory({ l0: 'two' }),
      memory({ l0: 'three', kind: 'bogus' }),
    ],
  })

  // The malformed entry is past the cap: the whole response is still rejected
  // instead of silently keeping the first two entries.
  expectCode(() => parseCandidates(raw, 2), 'invalid-shape')
})

test('parseCandidates deduplicates tags that collide after truncation', () => {
  const prefix = 't'.repeat(40)
  const candidates = parseCandidates(
    JSON.stringify({ memories: [memory({ tags: [prefix + 'x', prefix + 'y', 'kept'] })] }),
  )

  assert.deepEqual(candidates[0].tags, [prefix, 'kept'])
})

test('parseCandidates never cuts a surrogate pair when truncating', () => {
  const astral = '\u{1F600}'
  const candidates = parseCandidates(
    JSON.stringify({
      memories: [
        memory({
          l0: 'a'.repeat(199) + astral + 'tail',
          grounding: 'b'.repeat(199) + astral,
        }),
      ],
    }),
  )

  assert.equal(candidates[0].l0, 'a'.repeat(199), 'the split code point is dropped')
  assert.equal(candidates[0].grounding, 'b'.repeat(199), 'the split code point is dropped')
})

test('ExtractionError keeps model output out of the message', () => {
  const raw = '{"memories": [ MODEL_MARKER_XYZ ]}'

  assert.throws(
    () => parseCandidates(raw),
    (error: unknown) => {
      assert.ok(error instanceof ExtractionError)
      assert.equal(error.code, 'invalid-json')
      assert.ok(
        !error.message.includes('MODEL_MARK'),
        `the message must not quote the model output, got ${error.message}`,
      )
      assert.match(error.message, /invalid-json/)
      assert.equal(
        typeof error.detail,
        'string',
        'parser diagnostics live in the unlogged detail field',
      )
      return true
    },
  )
})

test('buildExtractionSystemPrompt falls back to the default cap for non-finite values', () => {
  assert.match(buildExtractionSystemPrompt(Number.NaN), /at most 5 memories/i)
  assert.match(buildExtractionSystemPrompt(Number.POSITIVE_INFINITY), /at most 5 memories/i)
})

test('buildExtractionUserText labels turns and reports which ones it kept', () => {
  const turns = [
    { role: 'user' as const, text: 'hello' },
    { role: 'assistant' as const, text: 'hi' },
  ]

  assert.equal(buildExtractionUserText({ turns, maxChars: 1000 }).text, '[user] hello\n\n[assistant] hi')
  assert.equal(
    buildExtractionUserText({
      turns: [{ role: 'user' as const, text: '   ' }, ...turns],
      maxChars: 1000,
    }).text,
    '[user] hello\n\n[assistant] hi',
    'blank turns are dropped',
  )

  const truncated = buildExtractionUserText({ turns, maxChars: 20 })
  assert.ok(truncated.text.length <= 20)
  assert.equal(truncated.text, '[assistant] hi', 'the newest turn is kept')

  // The reported set is what admission compares a quote against: a turn the budget dropped
  // was never shown to the model, so a quote from it cannot have been copied.
  const budgeted = buildExtractionUserText({ turns, maxChars: 14 })
  assert.deepEqual(
    budgeted.turns.map((turn) => turn.role),
    ['assistant'],
    'the dropped user turn is not reported',
  )
  assert.equal(budgeted.text, '[assistant] hi')

  // When not even one turn fits, the tail is kept and the reported turn carries the
  // truncated text — comparing against the full text would accept quotes from the cut part.
  const tail = buildExtractionUserText({ turns, maxChars: 10 })
  assert.equal(tail.turns.length, 1)
  assert.equal(tail.turns[0]?.text, tail.text, 'the reported text is the truncated one')
})

test('buildExtractionUserText keeps message ids for provenance', () => {
  const built = buildExtractionUserText({
    turns: [{ role: 'user', text: '就按 B 来', id: 'm-42' }],
    maxChars: 1000,
  })
  assert.equal(built.turns[0]?.id, 'm-42')
  assert.equal(built.turns[0]?.role, 'user')
})

test('extract returns no candidates when extraction is disabled', async () => {
  const generator = createFakeGenerator([VALID_JSON])
  const extractor = createExtractor({
    generate: generator,
    config: { enabled: false, minNewMessages: 2, maxInputTokens: 6000, maxCandidates: 5 },
  })

  assert.deepEqual(await extractor.extract({ text: '[user] hello' }), [])
  assert.equal(generator.callCount, 0, 'a disabled extractor must not call the model')
})

test('extract returns no candidates for blank text', async () => {
  const generator = createFakeGenerator([VALID_JSON])
  const extractor = createExtractor(baseDeps(generator))

  assert.deepEqual(await extractor.extract({ text: '   \n  ' }), [])
  assert.equal(generator.callCount, 0)
})

test('extract skips the model when the candidate cap is zero', async () => {
  const generator = createFakeGenerator([VALID_JSON])
  const extractor = createExtractor({
    generate: generator,
    config: { enabled: true, minNewMessages: 0, maxInputTokens: 6000, maxCandidates: 0 },
  })

  assert.deepEqual(await extractor.extract({ text: '[user] hello' }), [])
  assert.equal(generator.callCount, 0, 'a zero cap means no candidate may be produced')
})

test('extract calls the generator then parses its JSON', async () => {
  const generator = createFakeGenerator([VALID_JSON])
  const extractor = createExtractor({
    generate: generator,
    config: { enabled: true, minNewMessages: 2, maxInputTokens: 6000, maxCandidates: 5 },
  })

  const candidates = await extractor.extract({
    text: '[user] hello\n\n[assistant] hi',
    sessionId: 'session-1',
    messageIds: ['m1', 'm2'],
  })

  assert.equal(candidates.length, 2)
  assert.equal(generator.callCount, 1)
  assert.match(generator.lastRequest!.system, /memory extractor/i)
  assert.match(generator.lastRequest!.system, /at most 5 memories/i)
  assert.equal(generator.lastRequest!.user, '[user] hello\n\n[assistant] hi')
})

test('extract enforces minNewMessages against supplied message ids', async () => {
  const generator = createFakeGenerator([VALID_JSON])
  const extractor = createExtractor({
    generate: generator,
    config: { enabled: true, minNewMessages: 3, maxInputTokens: 6000, maxCandidates: 5 },
  })

  assert.deepEqual(await extractor.extract({ text: 'short turn', messageIds: ['m1'] }), [])
  assert.equal(generator.callCount, 0, 'too few messages never reaches the model')

  const candidates = await extractor.extract({ text: 'long turn', messageIds: ['m1', 'm2', 'm3'] })
  assert.equal(candidates.length, 2)
  assert.equal(generator.callCount, 1)
})

test('extract propagates an invalid model response as ExtractionError', async () => {
  const generator = createFakeGenerator(['I cannot help with that.', 'Still not JSON.'])
  const extractor = createExtractor(baseDeps(generator))

  await assert.rejects(
    extractor.extract({ text: '[user] hello' }),
    (error: unknown) => error instanceof ExtractionError && error.code === 'invalid-json',
  )
  assert.equal(generator.callCount, 2, 'invalid JSON gets one repair attempt')
})

test('extract bounds the request to maxInputTokens', async () => {
  const generator = createFakeGenerator([
    JSON.stringify({ memories: [memory({ l0: 'bounded' })] }),
  ])
  const extractor = createExtractor({
    generate: generator,
    config: { enabled: true, minNewMessages: 0, maxInputTokens: 10, maxCandidates: 5 },
  })
  // 200 CJK characters are roughly 200 estimated tokens: far over the budget.
  const text = '记'.repeat(200)

  const candidates = await extractor.extract({ text })

  assert.equal(candidates.length, 1)
  assert.ok(generator.lastRequest!.user.length <= 10, 'only a token-sized suffix survives')
  assert.ok(text.endsWith(generator.lastRequest!.user), 'the newest text is kept')
})

test('extract forwards the caller signal to the generator', async () => {
  const controller = new AbortController()
  const generator = createFakeGenerator([
    JSON.stringify({ memories: [memory()] }),
  ])
  const extractor = createExtractor(baseDeps(generator))

  await extractor.extract({ text: '[user] hello' }, { signal: controller.signal })

  assert.equal(generator.lastRequest!.signal, controller.signal)
})

/** Extractor dependencies with the default test configuration. */
function baseDeps(generator: ReturnType<typeof createFakeGenerator>): ExtractorDeps {
  return {
    generate: generator,
    config: { enabled: true, minNewMessages: 2, maxInputTokens: 6000, maxCandidates: 5 },
  }
}
