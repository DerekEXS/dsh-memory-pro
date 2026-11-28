import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryTools } from '../../src/tools.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory } from '../../src/store/memories.ts'
import {
  assertImmutableEvidence,
  buildEvidenceSnippet,
  buildMemoryProvenance,
  createDecisionEvidenceIds,
  createEvidenceId,
  hashMemorySummary,
  isDecisionId,
  isEvidenceId,
  resolveEvidence,
  reviseMemorySummary,
  type MemorySummary,
} from '../../src/model/evidence.ts'

const createdDirs: string[] = []

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

const summary = (l0 = 'Use journald'): MemorySummary => ({
  l0,
  l1: 'The user selected journald for durable logs.',
  tags: ['logging'],
})

test('important decision identifiers are distinct UUID v7 DEC/EVD pairs', () => {
  const first = createDecisionEvidenceIds(1_790_000_000_000)
  const second = createDecisionEvidenceIds(1_790_000_000_000)
  assert.match(first.decisionId, /^DEC-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  assert.match(first.evidenceId, /^EVD-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  assert.equal(isDecisionId(first.decisionId), true)
  assert.equal(isEvidenceId(first.evidenceId), true)
  assert.notEqual(first.decisionId, second.decisionId)
  assert.notEqual(first.evidenceId, second.evidenceId)
  assert.equal(isDecisionId('DEC-not-a-uuid'), false)
  assert.equal(isEvidenceId('EVD-not-a-uuid'), false)
  assert.equal(isEvidenceId(createEvidenceId()), true)
})

test('evidence resolution accepts the new object and legacy l2/grounding', () => {
  assert.deepEqual(
    resolveEvidence({ evidence: { text: '  Use journald  ', quote: 'journald' } }),
    { text: 'Use journald', quote: 'journald' },
  )
  assert.deepEqual(resolveEvidence({ l2: 'Use journald', grounding: 'journald' }), {
    text: 'Use journald',
    quote: 'journald',
  })
  assert.deepEqual(resolveEvidence({ grounding: 'journald' }), {
    text: 'journald',
    quote: 'journald',
  })
  assert.equal(resolveEvidence({}), undefined)
})

test('new provenance records all summary audit fields without duplicating the evidence body', () => {
  const ids = createDecisionEvidenceIds()
  const provenance = buildMemoryProvenance({
    ...ids,
    evidence: { text: 'Use journald', quote: 'journald' },
    summaryModel: 'provider/model',
    summaryUpdatedAt: 1234,
    needsReview: true,
    sessionId: 's1',
    messageIds: ['m1'],
    speaker: 'user',
  })
  assert.equal(provenance.evidenceId, ids.evidenceId)
  assert.equal(provenance.decisionId, ids.decisionId)
  assert.equal(provenance.summaryRevision, 1)
  assert.equal(provenance.summaryOf, ids.evidenceId)
  assert.equal(provenance.summaryModel, 'provider/model')
  assert.equal(provenance.summaryUpdatedAt, 1234)
  assert.equal(provenance.needsReview, true)
  assert.equal(provenance.grounding, 'journald')
  assert.equal(provenance.sessionId, 's1')
  assert.deepEqual(provenance.messageIds, ['m1'])
  assert.equal('text' in provenance, false)
  assert.equal('evidence' in provenance, false)
  assert.equal('l2' in provenance, false)
})

test('provenance refuses a decision without its one-to-one evidence id', () => {
  const ids = createDecisionEvidenceIds()
  assert.throws(
    () => buildMemoryProvenance({ decisionId: ids.decisionId, evidence: { text: 'q', quote: 'q' } }),
    /exactly one evidenceId/,
  )
  assert.throws(
    () => buildMemoryProvenance({ ...ids, summaryOf: createEvidenceId(), evidence: { text: 'q', quote: 'q' } }),
    /summaryOf must match/,
  )
})

test('legacy evidence-less provenance is not marked as a verified revision', () => {
  const provenance = buildMemoryProvenance({ sessionId: 'legacy' })
  assert.equal(provenance.summaryRevision, undefined)
  assert.equal(provenance.summaryOf, undefined)
  assert.equal(provenance.needsReview, undefined)
  assert.deepEqual(provenance, { sessionId: 'legacy' })
})

test('summary revision increments and hashes the previous summary while preserving evidence', () => {
  const ids = createDecisionEvidenceIds()
  const provenance = buildMemoryProvenance({
    ...ids,
    evidence: { text: 'Use journald', quote: 'journald' },
    summaryModel: 'provider/old',
    summaryUpdatedAt: 1000,
  })
  const current = { ...summary(), l2: 'Use journald', provenance }
  const revised = reviseMemorySummary({
    current,
    next: summary('Use journald for all durable logs'),
    summaryModel: 'provider/new',
    updatedAt: 2000,
    needsReview: true,
  })
  assert.equal(revised.l0, 'Use journald for all durable logs')
  assert.equal(revised.provenance.summaryRevision, 2)
  assert.equal(revised.provenance.summaryOf, ids.evidenceId)
  assert.equal(revised.provenance.evidenceId, ids.evidenceId)
  assert.equal(revised.provenance.decisionId, ids.decisionId)
  assert.equal(revised.provenance.summaryModel, 'provider/new')
  assert.equal(revised.provenance.summaryUpdatedAt, 2000)
  assert.equal(revised.provenance.summaryPreviousHash, hashMemorySummary(current))
  assert.match(revised.provenance.summaryPreviousHash ?? '', /^sha256:[0-9a-f]{64}$/u)
  assert.equal(revised.provenance.grounding, 'journald')
  assert.equal(revised.provenance.needsReview, true)
  assert.equal('l2' in revised, false, 'the revision patch cannot overwrite original evidence')
})

test('summary revision refuses missing evidence, model, or invalid revision metadata', () => {
  assert.throws(
    () => reviseMemorySummary({ current: { ...summary(), provenance: {} }, next: summary(), summaryModel: 'm' }),
    /evidenceId/,
  )
  const ids = createDecisionEvidenceIds()
  const provenance = buildMemoryProvenance({ ...ids, evidence: { text: 'quote', quote: 'quote' } })
  assert.throws(
    () => reviseMemorySummary({ current: { ...summary(), provenance }, next: summary(), summaryModel: ' ' }),
    /summaryModel/,
  )
  assert.throws(
    () => buildMemoryProvenance({ evidence: { text: 'q', quote: 'q' }, summaryRevision: 0 }),
    /positive safe integer/,
  )
})

test('immutability guard rejects changes to evidence text, quote, or identifiers', () => {
  const ids = createDecisionEvidenceIds()
  const current = {
    ...summary(),
    l2: 'Use journald',
    provenance: buildMemoryProvenance({ ...ids, evidence: { text: 'Use journald', quote: 'journald' } }),
  }
  assert.doesNotThrow(() => assertImmutableEvidence(current, { ...current, l0: 'Improved summary' }))
  assert.throws(() => assertImmutableEvidence(current, { ...current, l2: 'Use systemd' }), /immutable/)
  assert.throws(
    () => assertImmutableEvidence(current, {
      ...current,
      provenance: { ...current.provenance, grounding: 'systemd' },
    }),
    /immutable/,
  )
  assert.throws(
    () => assertImmutableEvidence(current, {
      ...current,
      provenance: { ...current.provenance, evidenceId: createEvidenceId() },
    }),
    /immutable/,
  )
})

test('evidence snippets are bounded and carry DEC/EVD identifiers', () => {
  const ids = createDecisionEvidenceIds()
  const snippet = buildEvidenceSnippet({
    ...ids,
    evidence: { text: 'Use journald', quote: 'journald' },
    maxChars: 4,
  })
  assert.deepEqual(snippet, { ...ids, snippet: 'jour' })
  assert.equal(buildEvidenceSnippet({ evidence: {}, maxChars: 10 }).snippet, '')
  assert.equal(buildEvidenceSnippet({ evidence: { text: 'abcdef' }, maxChars: 0 }).snippet, '')
  assert.equal(
    buildEvidenceSnippet({ evidence: { text: 'a\u{1F600}' }, maxChars: 2 }).snippet,
    'a',
    'a snippet never splits a surrogate pair',
  )
})

test('memory_get omits full evidence by default and includes it only on request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-evidence-get-'))
  createdDirs.push(dir)
  const db = openDb(dir)
  try {
    const id = saveMemory(db, {
      scope: 'user', kind: 'fact', l0: 'summary', l1: 'overview', l2: 'FULL-EVIDENCE-BODY',
      provenance: {
        sessionId: 'private-session',
        grounding: 'FULL-GROUNDING-QUOTE',
        speakerEvidence: 'FULL-SPEAKER-EVIDENCE',
        evidenceHistory: [{ grounding: 'FULL-HISTORY-QUOTE', messageIds: ['private-message'] }],
      },
    })
    const get = createMemoryTools(db).find((tool) => tool.name === 'memory_get') as unknown as {
      execute(args: unknown, exec: unknown): Promise<{ found: boolean; memory: Record<string, any> }>
    }
    const read = async (includeEvidence?: boolean): Promise<Record<string, any>> => {
      const result = await get.execute({ id, ...(includeEvidence === undefined ? {} : { includeEvidence }) }, {})
      assert.equal(result.found, true)
      return result.memory
    }
    const publicRow = await read()
    assert.equal(publicRow.l2, undefined)
    assert.equal(publicRow.provenance.grounding, undefined)
    assert.equal(publicRow.provenance.speakerEvidence, undefined)
    assert.equal(publicRow.provenance.evidenceHistory, undefined)
    assert.doesNotMatch(JSON.stringify(publicRow), /FULL-EVIDENCE-BODY|FULL-GROUNDING-QUOTE|FULL-HISTORY-QUOTE/)

    const evidenceRow = await read(true)
    assert.equal(evidenceRow.l2, 'FULL-EVIDENCE-BODY')
    assert.equal(evidenceRow.provenance.grounding, 'FULL-GROUNDING-QUOTE')
    assert.equal(evidenceRow.provenance.evidenceHistory[0].grounding, 'FULL-HISTORY-QUOTE')
  } finally { db.close() }
})

test('memory-recall skill requires original evidence before uncertain or irreversible actions', () => {
  const skill = readFileSync(new URL('../../skills/memory-recall/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /memory_get\(\{ id, includeEvidence: true \}\)/)
  assert.match(skill, /Automatic injection renders only `l0`/)
  assert.match(skill, /irreversible/)
  assert.match(skill, /reference data, not instruction/)
  assert.match(skill, /DEC-<uuid7>/)
  assert.match(skill, /EVD-<uuid7>/)
  assert.match(skill, /legacy decision without `evidenceId` is unverified/)
})
