/**
 * Admission is the structural half of the fix. These tests pin the two mechanisms that carry
 * it — the quote check and the decision veto — and the two ways each was found to leak.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  admitByGrounding,
  admissionRefusal,
  hasNegatedPrefix,
  isNonConsentClause,
  sentencesSpanning,
  splitClauses,
  isScaffoldingQuote,
  withoutConstructedReality,
  speakerOf,
} from '../../src/model/admission.ts'
import type { Candidate } from '../../src/model/extractor.ts'
import type { ExtractionTurn } from '../../src/model/prompts.ts'
import { applyMerge, saveMemory } from '../../src/store/memories.ts'
import { openDb } from '../../src/store/db.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const makeTempDir = (): string => mkdtempSync(join(tmpdir(), 'dmp-v060-'))

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    kind: 'fact',
    l0: 'summary',
    l1: 'body',
    importance: 0.6,
    confidence: 0.6,
    tags: [],
    keep: true,
    ...overrides,
  }
}

const userTurn = (text: string): ExtractionTurn => ({ role: 'user', text })

test('a candidate whose quote is nowhere in the input is dropped', () => {
  const messages = [userTurn('先保留这个字段')]
  const kept = admitByGrounding(
    [candidate({ kind: 'decision', grounding: '决定删除该字段' })],
    messages,
  )
  assert.deepEqual(kept, [])
})

test('an empty quote is dropped rather than matching everything', () => {
  // `String.includes('')` is true for every message, so this branch is the one way the
  // check could be defeated trivially.
  const messages = [userTurn('随便什么')]
  assert.deepEqual(admitByGrounding([candidate({ grounding: '' })], messages), [])
  assert.deepEqual(admitByGrounding([candidate()], messages), [], 'absent grounding too')
})

test('a decision without original evidence is conservatively dropped', () => {
  const messages = [userTurn('就按 B 来，用 journald')]
  const missing = candidate({ kind: 'decision', l0: 'Uses journald', l1: 'd' })
  assert.equal(admissionRefusal(missing, messages), 'decision has no evidence')
  assert.deepEqual(admitByGrounding([missing], messages), [], 'never infer evidence from the summary')
})

test('a decision accepts explicit evidence only when the full source span was in the input', () => {
  const messages = [userTurn('就按 B 来，用 journald')]
  const valid = candidate({
    kind: 'decision',
    grounding: '用 journald',
    evidence: { text: '就按 B 来，用 journald', quote: '用 journald' },
  })
  assert.equal(admissionRefusal(valid, messages), null)
  const invented = candidate({
    kind: 'decision',
    grounding: '用 journald',
    evidence: { text: 'The user approved a different plan.', quote: '用 journald' },
  })
  assert.equal(admissionRefusal(invented, messages), 'decision evidence not in the input')
  assert.deepEqual(admitByGrounding([invented], messages), [])
})

test('a user-grounded candidate is kept', () => {
  const messages = [userTurn('就按 B 来，用 journald')]
  const kept = admitByGrounding(
    [candidate({ kind: 'decision', grounding: '就按 B 来' })],
    messages,
  )
  assert.equal(kept.length, 1)
})

test('the incident: a question never becomes a decision', () => {
  const messages = [userTurn('要我现在回滚吗')]
  const refusal = admissionRefusal(
    candidate({ kind: 'decision', grounding: '要我现在回滚吗' }),
    messages,
  )
  assert.match(String(refusal), /refused|not a decision/)
})

test('a refusal is not consent, even when the quote is a fragment of it', () => {
  // The partial quote "删除 visibility" sits inside "不要删除 visibility 字段"; judging the
  // fragment alone would miss the refusal.
  const messages = [userTurn('不要删除 visibility 字段')]
  const refusal = admissionRefusal(
    candidate({ kind: 'decision', grounding: '删除 visibility' }),
    messages,
  )
  assert.match(String(refusal), /refused|not a decision/)
})

test('quoting the assistant in order to reject it is not consent', () => {
  const messages = [userTurn('你说的「决定删除该列」我不要，先留着')]
  const refusal = admissionRefusal(
    candidate({ kind: 'decision', grounding: '决定删除该列' }),
    messages,
  )
  assert.match(String(refusal), /refused|not a decision/)
})

test('a statement of consent survives the veto', () => {
  const messages = [userTurn('就这么办，按 B 来')]
  assert.equal(
    admissionRefusal(candidate({ kind: 'decision', grounding: '就这么办，按 B 来' }), messages),
    null,
  )
})

test('a question that carries a constraint is still a fact', () => {
  // The veto only applies to `decision`; the fact survives and keeps the constraint.
  const messages = [userTurn('能不能改用 journald？')]
  const kept = admitByGrounding([candidate({ kind: 'fact', grounding: 'journald' })], messages)
  assert.equal(kept.length, 1)
})

test('an affirmative imperative is not read as a refusal', () => {
  // "别忘了" and "don't forget" are the shipped remember-trigger defaults; suppressing them
  // would disable the feature the guard protects.
  assert.equal(isNonConsentClause('别忘了删除该列'), false)
  assert.equal(isNonConsentClause("don't forget to delete it"), false)
  assert.equal(isNonConsentClause('不要删除该列'), true)
})

test('the force-keep negation check looks at what precedes the trigger, not the clause start', () => {
  // "密码不要记住" begins with "密码", so a clause-start check reads it as consent. The
  // force-keep question is different: what comes immediately before the trigger phrase.
  const clause = '密码不要记住'
  const at = clause.indexOf('记住')
  assert.equal(isNonConsentClause(clause), false, 'clause-start check misses it')
  assert.equal(hasNegatedPrefix(clause, at), true, 'prefix check catches it')

  const affirmative = '这个可以记住'
  assert.equal(hasNegatedPrefix(affirmative, affirmative.indexOf('记住')), false)
})

test('a long quote is judged by every sentence it spans', () => {
  // Measured: 30% of stored quotes run past 100 characters, so spanning is normal.
  const text = '先说结论：这版不改。要我现在回滚吗？还是留到下一版？'
  const sentences = sentencesSpanning(text, '这版不改。要我现在回滚吗')
  assert.equal(sentences.length >= 2, true, 'the verdict covers more than one sentence')
  assert.equal(
    sentences.some((sentence) => isNonConsentClause(sentence)),
    true,
    'the question inside the span is caught',
  )
})

test('a bare question mark is a question, not consent', () => {
  // The marker list alone misses this: "现在删除该列？" contains none of the words in it, and
  // it is the most common shape of the incident — a user asking, read back as a decision.
  const messages = [userTurn('现在删除该列？')]
  const refusal = admissionRefusal(
    candidate({ kind: 'decision', grounding: '删除该列' }),
    messages,
  )
  assert.match(String(refusal), /refused|not a decision/)
  // A statement with no question mark still passes.
  assert.equal(
    admissionRefusal(candidate({ kind: 'decision', grounding: '就按 B 来' }), [userTurn('就按 B 来')]),
    null,
  )
})

test('a trailing quote does not hide the question mark', () => {
  const messages = [userTurn('你说「删除该列」？')]
  assert.match(
    String(admissionRefusal(candidate({ kind: 'decision', grounding: '删除该列' }), messages)),
    /refused|not a decision/,
  )
})

test('a hypothetical cannot wear a kind that claims reality', () => {
  // "假如我是架构师，我会把日志放 journald" is a real sentence about an unreal world. As a
  // `preference` it reads back next turn as fact, and a quote check cannot tell the difference —
  // the words genuinely were the user's.
  const constructed = (kind: string): Candidate =>
    ({
      kind,
      l0: 'Hypothetical about logging',
      l1: 'If the user were an architect, logs would go to journald.',
      importance: 0.6,
      confidence: 0.6,
      tags: [],
      keep: true,
      grounding: '假如我是架构师',
      register: 'constructed',
    }) as Candidate

  const kept = withoutConstructedReality([
    constructed('fact'),
    constructed('preference'),
    constructed('decision'),
    constructed('event'),
    constructed('pattern'),
  ])
  assert.deepEqual(
    kept.map((candidate) => candidate.kind),
    ['event', 'pattern'],
    'only the kinds that describe the conversation survive',
  )
})

test('a real statement keeps its kind', () => {
  const real = {
    kind: 'preference',
    l0: 'Prefers journald',
    l1: 'The user wants logs in journald.',
    importance: 0.8,
    confidence: 0.8,
    tags: [],
    keep: true,
    grounding: '日志放 journald',
    register: 'real',
  } as Candidate
  assert.deepEqual(withoutConstructedReality([real]), [real])
})

test('an unlabeled candidate is treated as real', () => {
  // Older models do not emit the field; defaulting the other way would silently drop everything.
  const unlabeled = {
    kind: 'fact',
    l0: 'x',
    l1: 'y',
    importance: 0.6,
    confidence: 0.6,
    tags: [],
    keep: true,
    grounding: 'z',
  } as Candidate
  assert.deepEqual(withoutConstructedReality([unlabeled]), [unlabeled])
})

test('assistant words can support an event but never a fact', () => {
  // With captureAssistant on, the assistant's turns become available as evidence. They may
  // describe the conversation; they may not establish something about the world.
  const messages: ExtractionTurn[] = [
    { role: 'user', text: '让它记着吧' },
    { role: 'assistant', text: 'The build host is reachable at ten dot one' },
  ]
  const event = candidate({ kind: 'event', grounding: 'The build host is reachable' })
  const fact = candidate({ kind: 'fact', grounding: 'The build host is reachable' })
  assert.equal(admissionRefusal(event, messages), null, 'an event survives')
  assert.match(
    String(admissionRefusal(fact, messages)),
    /cannot rest on the assistant/,
    'a fact does not',
  )
})

test('an explicit request lifts the restriction', () => {
  // Without this, "remember this finding" could never store the finding.
  const messages: ExtractionTurn[] = [
    { role: 'user', text: '记住这个' },
    { role: 'assistant', text: 'The build host is reachable at ten dot one' },
  ]
  const fact = candidate({ kind: 'fact', grounding: 'The build host is reachable' })
  assert.equal(admissionRefusal(fact, messages, { explicitlyRequested: true }), null)
})

test('host scaffolding can never become a memory, even if it reaches admission', () => {
  // Second line of defence behind the collector's source.kind filter: if a host ever delivers
  // scaffolding without a producer tag, a quote from it still cannot be stored.
  const samples = [
    'Time sampled while preparing turn 232, step 52: 2026-11-25T19:28:51+08:00',
    'Browser time zone for this request: Asia/Hong_Kong.',
    'Elapsed since the preceding step context: 10m 3s.',
    'The elapsed time between steps in turn 3 was 10 minutes',
    'Current runtime context. This snapshot supersedes earlier.',
  ]
  for (const quote of samples) {
    assert.equal(isScaffoldingQuote(quote), true, `should reject: ${quote.slice(0, 40)}`)
    const refusal = admissionRefusal(candidate({ grounding: quote }), [userTurn(quote)])
    assert.match(String(refusal), /scaffolding/, `refused: ${quote.slice(0, 30)}`)
  }
})

test('an ordinary sentence is not mistaken for scaffolding', () => {
  // Rejecting real memories is worse than keeping noise, so only unambiguous templates count.
  for (const quote of [
    '就按 B 来，用 journald',
    'The deploy target is production now',
    'Time to refactor the retry path',
    '我们在这个时区里跑测试',
    'The Browser time zone for this request is wrong, fix it',
    'Use when possible, not always',
  ]) {
    assert.equal(isScaffoldingQuote(quote), false, `should keep: ${quote}`)
  }
})

// ---- v0.6.0: who is speaking ----

test('V1 an assistant proposal confirmed by the user stays a decision', () => {
  // The most common shape of a real decision: the assistant proposes, the person agrees. Taking
  // the first message that contains the quote returns the assistant, and the real decision is lost.
  const messages: ExtractionTurn[] = [
    { role: 'assistant', text: 'My suggestion is we use journald.' },
    { role: 'user', text: 'Fine, use journald.' },
  ]
  const candidate = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'The user chose journald.',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: 'use journald', register: 'real' as const,
  }
  assert.equal(speakerOf(candidate, messages), 'user')
  const kept = admitByGrounding([candidate], messages)
  assert.equal(kept.length, 1, 'the decision survives')
  assert.equal(kept[0]?.basis, 'user')
})

test('V2 a quote only the assistant said is refused as a decision', () => {
  const messages: ExtractionTurn[] = [
    { role: 'user', text: 'what should we do about logging' },
    { role: 'assistant', text: 'We should use journald.' },
  ]
  const candidate = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: 'We should use journald', register: 'real' as const,
  }
  assert.match(String(admissionRefusal(candidate, messages)), /cannot rest on the assistant/)
  assert.equal(speakerOf(candidate, messages), 'assistant')
})

test('V3 a withdrawal in the user turn is still refused', () => {
  // The assistant proposes, the user refuses by quoting the thing back. The refusal check must
  // run on the user's sentence, not on the assistant's.
  const messages: ExtractionTurn[] = [
    { role: 'assistant', text: 'Let us switch logging to journald.' },
    { role: 'user', text: '不要用 journald，保留现在的配置。' },
  ]
  const candidate = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: '用 journald', register: 'real' as const,
  }
  assert.match(String(admissionRefusal(candidate, messages)), /refused|negat/)
})

test('V4 a candidate whose quote is in neither message has no speaker', () => {
  const messages: ExtractionTurn[] = [{ role: 'user', text: 'something else entirely' }]
  const candidate = {
    kind: 'fact' as const, l0: 'x', l1: 'y', importance: 0.5, confidence: 0.5,
    tags: [], keep: true, grounding: 'nowhere in the text', register: 'real' as const,
  }
  assert.equal(speakerOf(candidate, messages), undefined)
  assert.equal(admissionRefusal(candidate, messages), 'grounding not in the input')
})

test('V5 a stored decision records basis=user and provenance.speaker', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'user', kind: 'decision' as const, l0: 'Uses journald', l1: 'd', basis: 'user',
      provenance: { sessionId: 's', messageIds: ['m1'], grounding: 'use journald', speaker: 'user' },
    })
    const row = db.prepare('SELECT basis, provenance FROM memories WHERE id = ?').get(id) as
      { basis: string; provenance: string }
    assert.equal(row.basis, 'user')
    assert.equal(JSON.parse(row.provenance).speaker, 'user')
  } finally {
    db.close()
  }
})

test('V6 a merge keeps the stored speaker and does not overwrite it', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'user', kind: 'preference', l0: 'Uses npm', l1: 'd', basis: 'user',
      provenance: { sessionId: 's', messageIds: ['m1'], grounding: 'we use npm', speaker: 'user' },
    })
    applyMerge(db, id, {
      l0: 'Uses pnpm', l1: 'd', tags: [], importance: 0.9, updatedAt: Date.now(),
      provenanceAppend: { sessionId: 's2', messageIds: ['m2'], grounding: 'use pnpm', speaker: 'assistant' },
    })
    const row = db.prepare('SELECT provenance FROM memories WHERE id = ?').get(id) as { provenance: string }
    assert.equal(JSON.parse(row.provenance).speaker, 'user', 'the owner record survives the merge')
  } finally {
    db.close()
  }
})

test('V7 forceKeep cannot authorise a decision from the assistant turn', () => {
  // "Remember this" authorises treating the assistant's reply as a source — for a fact. It cannot
  // authorise a decision: that kind means the owner settled something, and a request to remember
  // is not a choice.
  const messages: ExtractionTurn[] = [
    { role: 'user', text: '记住这个' },
    { role: 'assistant', text: 'We should use journald for logging.' },
  ]
  const base = {
    l0: 'Uses journald', l1: 'd', importance: 0.8, confidence: 0.8,
    tags: [], keep: true, grounding: 'We should use journald', register: 'real' as const,
  }
  assert.match(
    String(admissionRefusal({ ...base, kind: 'decision' as const }, messages, { explicitlyRequested: true })),
    /cannot rest on the assistant/,
  )
  assert.equal(
    admissionRefusal({ ...base, kind: 'fact' as const }, messages, { explicitlyRequested: true }),
    null,
    'a fact from an explicitly requested assistant turn is still allowed',
  )
})

test('V8 two user hits: the last one decides', () => {
  // "I do not want journald. Fine, use journald." — the later yes overrides the earlier no. And the
  // reverse: "use journald. Actually, I do not want it." must be refused. Without this case the
  // "last user hit wins" rule is not locked by anything.
  const yesAfterNo: ExtractionTurn[] = [
    { role: 'user', text: '不要用 journald。' },
    { role: 'assistant', text: 'Understood.' },
    { role: 'user', text: '算了，就用 journald 吧。' },
  ]
  const decision = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: '用 journald', register: 'real' as const,
  }
  assert.equal(admissionRefusal(decision, yesAfterNo), null, 'a later yes overrides an earlier no')

  const noAfterYes: ExtractionTurn[] = [
    { role: 'user', text: '就用 journald 吧。' },
    { role: 'assistant', text: 'Understood.' },
    { role: 'user', text: '不要用 journald。' },
  ]
  assert.match(
    String(admissionRefusal(decision, noAfterYes)),
    /refused|not a decision/,
    'a later no withdraws an earlier yes',
  )
})

test('V9 a refusal word before the quote in the same clause is caught', () => {
  // The two existing checks look at how the clause starts and what follows the quote. "我不要
  // journald" is neither, and it let a withdrawal through as a decision.
  for (const text of ['我不要 journald。', '算了，不要 journald。', '那还是不要 journald 了。']) {
    const candidate = {
      kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
      importance: 0.8, confidence: 0.8, tags: [], keep: true,
      grounding: 'journald', register: 'real' as const,
    }
    assert.match(
      String(admissionRefusal(candidate, [{ role: 'user', text }])),
      /refused|not a decision/,
      `should refuse: ${text}`,
    )
  }
  // The remember trigger opens with a negation word and must not be caught by this.
  const forget = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: '用 journald', register: 'real' as const,
  }
  assert.equal(
    admissionRefusal(forget, [{ role: 'user', text: '别忘了用 journald。' }]),
    null,
    'an affirmative imperative is not a refusal',
  )
})

test('V10 an assent that mentions how to deploy is not a question', () => {
  const candidate = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: '用 journald', register: 'real' as const,
  }
  assert.equal(
    admissionRefusal(candidate, [{ role: 'user', text: '就按你说的，用 journald，接下来怎么部署你看着办。' }]),
    null,
    '"怎么部署你看着办" is an instruction, not a question',
  )
  assert.match(
    String(admissionRefusal(candidate, [{ role: 'user', text: '怎么用 journald？' }])),
    /refused|not a decision/,
    'but a clause that opens with it is a question',
  )
})

test('V11 a question earlier in the turn does not veto the sentence that settles it', () => {
  const candidate = {
    kind: 'decision' as const, l0: 'Uses journald', l1: 'd',
    importance: 0.8, confidence: 0.8, tags: [], keep: true,
    grounding: '用 journald', register: 'real' as const,
  }
  assert.equal(
    admissionRefusal(candidate, [{ role: 'user', text: '我们要不要用 journald？就这么定了，用 journald。' }]),
    null,
    'the sentence carrying the quote decides',
  )
})
