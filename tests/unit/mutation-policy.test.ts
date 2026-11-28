import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { resolveActorPolicy } from '../../src/access-policy.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory, getMemory } from '../../src/store/memories.ts'
import { updateMemoryFields, deleteMemoryWithPolicy } from '../../src/store/update.ts'
import { recordHit } from '../../src/store/hits.ts'

const dirs: string[] = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })
function fixture(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-mutation-'))
  dirs.push(dir)
  return openDb(dir)
}
const actor = { session: { header: { cwd: 'e:/repo' } } }
const policy = () => resolveActorPolicy(actor, {
  readScopes: ['project'], writeScopes: ['project'], allowUpdate: true, allowDelete: true,
})
function seed(db: DatabaseSync, kind: 'fact' | 'decision' | 'project_index' = 'fact') {
  return saveMemory(db, { scope: 'project', kind, l0: 'before', l1: 'overview', l2: 'evidence', projectKey: 'e:/repo', basis: kind === 'decision' ? 'user' : 'manual', provenance: { evidenceId: 'EVD-1', grounding: 'quote', speakerEvidence: 'quote' } })
}

test('model mutation refuses pinned, machine and decision rows', () => {
  const db = fixture()
  try {
    const normal = seed(db)
    db.prepare('UPDATE memories SET pinned = 1, role = ? WHERE id = ?').run('core', normal)
    assert.throws(() => updateMemoryFields(db, normal, { importance: 0.1 }, 1, { policy: policy() }), /pinned/)
    const machine = seed(db, 'project_index')
    assert.throws(() => updateMemoryFields(db, machine, { importance: 0.1 }, 1, { policy: policy() }), /machine-managed/)
    const decision = seed(db, 'decision')
    assert.throws(() => updateMemoryFields(db, decision, { kind: 'fact' }, 1, { policy: policy() }), /decision/)
  } finally { db.close() }
})

test('model cannot promote visibility or move a row outside its project', () => {
  const db = fixture()
  try {
    const id = seed(db)
    assert.throws(() => updateMemoryFields(db, id, { visibility: 'global' }, 1, { policy: policy() }), /access denied/)
    assert.throws(() => updateMemoryFields(db, id, { projectKey: 'E:/other' }, 1, { policy: policy() }), /access denied/)
    assert.equal(getMemory(db, id)?.visibility, 'project')
  } finally { db.close() }
})

test('delete service clears hits and both link directions and audits in one transaction', () => {
  const db = fixture()
  try {
    const id = seed(db)
    const other = saveMemory(db, { scope: 'project', kind: 'fact', l0: 'other', l1: 'other', projectKey: 'e:/repo' })
    recordHit(db, id, 'tool')
    db.prepare('INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)').run(id, other, 'related', 1)
    db.prepare('INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)').run(other, id, 'related', 1)
    const result = deleteMemoryWithPolicy(db, id, 2, { policy: policy() })
    assert.deepEqual(result, { deleted: true, hits: 1, links: 2 })
    assert.equal(getMemory(db, id), undefined)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM memory_hits WHERE memory_id = ?').get(id) as any).n, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM memory_links WHERE from_id = ? OR to_id = ?').get(id, id) as any).n, 0)
    const audit = db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'memory.delete'").get() as any
    assert.equal(audit.actor, 'tool')
    assert.deepEqual(JSON.parse(audit.detail), { hits: 1, links: 2 })
  } finally { db.close() }
})
