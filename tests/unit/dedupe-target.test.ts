/**
 * `usableDecision` guards one extraction decision against its target (R14b/I7).
 *
 * A dedupe decision is made before the write transaction opens. The target may
 * have vanished, or it may be a `project_index` pointer that the project
 * refresh owns: rewriting such a row from conversation text would silently
 * replace the project knowledge index, so the decision degrades to CREATE.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { DedupDecision } from '../../src/model/dedupe.ts'
import { usableDecision } from '../../src/index.ts'
import { openDb } from '../../src/store/db.ts'
import { getMemory, saveMemory } from '../../src/store/memories.ts'

const createdDirs: string[] = []

function makeDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-decision-'))
  createdDirs.push(dir)
  return openDb(dir)
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

test('a project_index row is never a merge or supersede target', () => {
  const db = makeDb()
  try {
    const pointer = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: '/work/repo',
      l0: 'README.md — Guide',
      l1: 'Title: Guide',
    })
    const target = getMemory(db, pointer)
    assert.ok(target)

    for (const action of ['MERGE', 'SUPERSEDE'] as const) {
      const decision: DedupDecision = { action, targetId: pointer, reason: 'model decided' }
      const resolved = usableDecision(decision, target)
      assert.equal(resolved.decision.action, 'CREATE', `${action} degrades to a creation`)
      assert.equal(resolved.target, undefined)
      assert.match(String(resolved.decision.reason), /project index/i)
    }
  } finally {
    db.close()
  }
})

test('a normal active target keeps its decision, and a missing one degrades to CREATE', () => {
  const db = makeDb()
  try {
    const fact = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'Fact', l1: 'Body' })
    const target = getMemory(db, fact)
    assert.ok(target)

    const merge: DedupDecision = {
      action: 'MERGE',
      targetId: fact,
      mergedL0: 'Merged',
      mergedL1: 'Merged body',
    }
    const kept = usableDecision(merge, target)
    assert.equal(kept.decision, merge)
    assert.equal(kept.target?.id, fact)

    const supersede: DedupDecision = { action: 'SUPERSEDE', targetId: fact }
    const keptSupersede = usableDecision(supersede, target)
    assert.equal(keptSupersede.decision, supersede)

    const missing = usableDecision(merge, undefined)
    assert.equal(missing.decision.action, 'CREATE')
    assert.equal(missing.target, undefined)

    // A CREATE decision is passed through untouched.
    const create: DedupDecision = { action: 'CREATE' }
    assert.equal(usableDecision(create, target).decision, create)
  } finally {
    db.close()
  }
})
