/**
 * Attribution is the structural half of the fix for an extraction failure that
 * already caused real damage: a question was recorded as a decision and read back as
 * approval. Prompt wording alone did not prevent it, so these tests pin the guard.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  UNCONFIRMED_PREFIX,
  attributeDecisions,
  attributionOf,
  speakerSpans,
} from '../../src/model/attribution.ts'
import type { Candidate } from '../../src/model/extractor.ts'
import { join } from 'node:path'

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    kind: 'decision',
    l0: 'decided to delete the column',
    l1: 'The column was removed.',
    importance: 0.8,
    confidence: 0.8,
    tags: [],
    keep: true,
    ...overrides,
  }
}

test('spans follow the labels the extractor was given', () => {
  const spans = speakerSpans('[user] shall I delete it\n[assistant] yes, deleting now')
  assert.equal(spans.length, 2)
  assert.equal(spans[0]?.role, 'user')
  assert.equal(spans[1]?.role, 'assistant')
})

test('an unlabelled fragment is treated as the user speaking', () => {
  const spans = speakerSpans('just some text')
  assert.deepEqual(spans.map((span) => span.role), ['user'])
})

test('attribution separates a user quote from an assistant quote', () => {
  const spans = speakerSpans('[user] 就这么办\n[assistant] 已按 B 执行')
  assert.equal(attributionOf('就这么办', spans), 'user')
  assert.equal(attributionOf('已按 B 执行', spans), 'assistant')
  assert.equal(attributionOf('', spans), 'unknown')
  assert.equal(attributionOf('nothing like this appears', spans), 'unknown')
})

test('the failure itself: a question in an assistant turn cannot become a decision', () => {
  // The exact shape of the failure. The assistant asked whether to remove a column;
  // the extractor recorded a decision; the next turn read it as approval.
  const turn = '[user] visibility 是什么状态？\n[assistant] 要我现在回滚吗？还是留到下一版？'
  const [row] = attributeDecisions(
    [candidate({ l0: '决定删除半成品的 visibility 字段', grounding: '要我现在回滚吗' })],
    turn,
  )
  assert.equal(row?.kind, 'fact', 'an unanswered question is not a decision')
  assert.equal(row?.l1.startsWith(UNCONFIRMED_PREFIX), true, 'and it is marked as unconfirmed')
})

test('a decision grounded in the user turn survives untouched', () => {
  const turn = '[user] 就这么办，按 B 来\n[assistant] 好的，正在执行'
  const input = candidate({ l0: '采用方案 B', grounding: '就这么办，按 B 来' })
  const [row] = attributeDecisions([input], turn)
  assert.equal(row?.kind, 'decision')
  assert.equal(row?.l1, input.l1, 'nothing is rewritten')
})

test('a decision with no grounding at all is demoted', () => {
  const turn = '[user] 随便聊聊\n[assistant] 嗯'
  const [row] = attributeDecisions([candidate()], turn)
  assert.equal(row?.kind, 'fact')
  assert.equal(row?.l1.startsWith(UNCONFIRMED_PREFIX), true)
})

test('non-decision candidates are never rewritten', () => {
  const turn = '[user] 就按 B 来\n[assistant] ok'
  const fact = candidate({ kind: 'fact', l0: 'a fact', l1: 'body' })
  const [row] = attributeDecisions([fact], turn)
  assert.deepEqual(row, fact)
})
