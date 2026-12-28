/**
 * The kind-policy table decides which consolidation operations each kind allows.
 *
 * The distinction it encodes: a kind that records what happened cannot be rewritten in place,
 * because that destroys the record of what was believed at the time. A kind that records what
 * is true now can, because the change itself is the information.
 *
 * The incident propagated through exactly the operation this forbids — a fabricated `decision`
 * whose text was merged into and kept the old row's authority.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canMergeInto, kindPolicyOf } from '../../src/model/kind-policy.ts'
import { usableDecision } from '../../src/index.ts'
import type { DedupDecision } from '../../src/model/dedupe.ts'
import { applyMerge, type MemoryRow } from '../../src/store/memories.ts'
import { saveMemory } from '../../src/store/memories.ts'
import { openDb } from '../../src/store/db.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const makeTempDir = (): string => mkdtempSync(join(tmpdir(), 'dmp-kind-'))

function row(overrides: Partial<MemoryRow> = {}): MemoryRow {
  return {
    id: 'mem-1',
    kind: 'fact',
    scope: 'user',
    projectKey: null,
    status: 'active',
    ...overrides,
  } as MemoryRow
}

test('a decision and an event are append-only; a fact is not', () => {
  assert.equal(kindPolicyOf('decision').mergeable, false)
  assert.equal(kindPolicyOf('event').mergeable, false)
  assert.equal(kindPolicyOf('fact').mergeable, true)
  assert.equal(kindPolicyOf('preference').mergeable, true)
  assert.equal(kindPolicyOf('lesson').mergeable, true)
  assert.equal(kindPolicyOf('pattern').mergeable, true)
})

test('an unknown kind keeps the old behaviour', () => {
  // A document written by an older build may carry a kind this table has never seen; treating
  // it as mergeable matches what the system did before the table existed.
  assert.equal(canMergeInto('something-from-2024'), true)
})

test('a MERGE into a decision is downgraded to CREATE', () => {
  const decision: DedupDecision = { action: 'MERGE', targetId: 'mem-1', mergedL0: 'x', mergedL1: 'y' }
  const resolved = usableDecision(decision, row({ kind: 'decision' }))
  assert.equal(resolved.decision.action, 'CREATE')
  assert.equal(resolved.target, undefined, 'the old row is left alone')
  assert.match(String(resolved.decision.reason), /rewrite it/)
})

test('a MERGE into an event is downgraded too', () => {
  const decision: DedupDecision = { action: 'MERGE', targetId: 'mem-1', mergedL0: 'x', mergedL1: 'y' }
  assert.equal(usableDecision(decision, row({ kind: 'event' })).decision.action, 'CREATE')
})

test('a MERGE into a mutable kind is left alone', () => {
  const decision: DedupDecision = { action: 'MERGE', targetId: 'mem-1', mergedL0: 'x', mergedL1: 'y' }
  const resolved = usableDecision(decision, row({ kind: 'fact' }))
  assert.equal(resolved.decision.action, 'MERGE')
  assert.equal(resolved.target?.id, 'mem-1')
})

test('SUPERSEDE stays allowed on a decision', () => {
  // A reversal is itself an event. Supersede appends the replacement and marks the old row as
  // replaced, so the chain stays readable — only MERGE is forbidden here.
  const decision: DedupDecision = { action: 'SUPERSEDE', targetId: 'mem-1' }
  const resolved = usableDecision(decision, row({ kind: 'decision' }))
  assert.equal(resolved.decision.action, 'SUPERSEDE')
  assert.equal(resolved.target?.id, 'mem-1')
})

test('applyMerge refuses to rewrite a decision or an event', () => {
  // The extraction flush downgrades its own merges, but the dreaming engine reaches the same rows
  // by another path. One guard at the single function that rewrites text covers both — and the
  // second call site is the one that would eventually be forgotten.
  const db = openDb(makeTempDir())
  try {
    const decisionId = saveMemory(db, {
      scope: 'user',
      kind: 'decision',
      l0: 'Adopt plan B',
      l1: 'The team settled on plan B.',
    })
    assert.throws(
      () => applyMerge(db, decisionId, { l0: 'Adopt plan C', l1: 'Rewritten.', tags: [], importance: 0.5, updatedAt: Date.now() }),
      /merging would rewrite it/,
    )
    const row = db.prepare('SELECT l0 FROM memories WHERE id = ?').get(decisionId) as { l0: string }
    assert.equal(row.l0, 'Adopt plan B', 'the text is untouched')

    // A mutable kind still merges.
    const factId = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Deploy target is staging',
      l1: 'detail',
    })
    assert.equal(
      applyMerge(db, factId, { l0: 'Deploy target is production', l1: 'updated', tags: [], importance: 0.5, updatedAt: Date.now() }),
      true,
    )
  } finally {
    db.close()
  }
})
