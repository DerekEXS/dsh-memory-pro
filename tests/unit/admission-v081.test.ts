import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admissionRefusal } from '../../src/model/admission.ts'
import type { Candidate } from '../../src/model/extractor.ts'
import type { ExtractionTurn } from '../../src/model/prompts.ts'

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

test('B regression: a question never becomes a preference', () => {
  const messages = [userTurn('新增有线AP也是配置好LAN IP关闭DHCP接入交换机即可？即插即用？')]
  for (const grounding of ['即插即用', '新增有线AP', '配置好LAN IP关闭DHCP']) {
    assert.notEqual(
      admissionRefusal(candidate({ kind: 'preference', grounding }), messages),
      null,
      `question quote ${grounding} must not become a preference`,
    )
  }
})

test('B regression: the same question quote is allowed as a fact', () => {
  const messages = [userTurn('新增有线AP也是配置好LAN IP关闭DHCP接入交换机即可？')]
  assert.equal(
    admissionRefusal(candidate({ kind: 'fact', grounding: '配置好LAN IP关闭DHCP' }), messages),
    null,
  )
})

test('B regression: a question followed by a settlement is allowed', () => {
  const messages = [userTurn('要不要用 journald？行，用 journald，保留 rotation')]
  assert.equal(
    admissionRefusal(candidate({ kind: 'preference', grounding: '用 journald' }), messages),
    null,
  )
})

test('B regression: a multi-sentence span made only of questions is refused', () => {
  const messages = [userTurn('用 journald 行不行？用 journald 会不会更慢？')]
  assert.notEqual(
    admissionRefusal(candidate({ kind: 'preference', grounding: '用 journald' }), messages),
    null,
  )
})
