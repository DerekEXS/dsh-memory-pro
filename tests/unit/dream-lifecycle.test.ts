import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { runRoleLifecycle, type RoleLifecycleConfig } from '../../src/dream/lifecycle.ts'
import { openDb } from '../../src/store/db.ts'
import { getMemory, saveMemory } from '../../src/store/memories.ts'
import { recordHits } from '../../src/store/hits.ts'
import { pinMemory } from '../../src/tiers.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-lifecycle-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

const DAY = 86_400_000
const NOW = 1_800_000_000_000
const CFG: RoleLifecycleConfig = {
  promoteWindowDays: 30,
  promoteHits: 2,
  coreDecayDays: 30,
  projectDecayDays: 30,
}

function seed(
  db: DatabaseSync,
  input: {
    scope?: string
    projectKey?: string
    role: string
    pinned?: boolean
    pinMode?: string | null
    coreUntil?: number | null
    lastUsedAt: number
  },
): string {
  const id = saveMemory(db, {
    scope: (input.scope ?? (input.projectKey === undefined ? 'user' : 'project')) as 'user',
    kind: 'fact',
    l0: `row ${Math.random()}`,
    l1: 'd',
    ...(input.projectKey === undefined ? {} : { projectKey: input.projectKey }),
  })
  db.prepare(
    'UPDATE memories SET role=?, pinned=?, pin_mode=?, core_until=?, last_used_at=? WHERE id=?',
  ).run(
    input.role,
    input.pinned ? 1 : 0,
    input.pinMode ?? null,
    input.coreUntil ?? null,
    input.lastUsedAt,
    id,
  )
  return id
}

test('broad promotes to project after enough recent real use', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, { role: 'broad', projectKey: 'e:/r', lastUsedAt: NOW - DAY })
    recordHits(db, [{ id }], 'tool', { now: NOW - DAY })
    recordHits(db, [{ id }], 'tool', { now: NOW - DAY + 1 })
    db.prepare('UPDATE memories SET last_used_at=? WHERE id=?').run(NOW - DAY, id)

    runRoleLifecycle(db, NOW, CFG)

    assert.equal(getMemory(db, id)?.role, 'project')
    const audit = db
      .prepare("SELECT detail FROM audit_log WHERE memory_id=? AND action='promote'")
      .get(id)
    assert.ok(audit !== undefined)
    assert.match(String(audit.detail), /promote-hits/)
  } finally {
    db.close()
  }
})

test('an idle decaying core demotes to broad when it has no project key', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, {
      role: 'core',
      pinned: true,
      pinMode: 'decaying',
      lastUsedAt: NOW - 40 * DAY,
    })
    runRoleLifecycle(db, NOW, CFG)
    const row = getMemory(db, id)!
    assert.equal(row.role, 'broad')
    assert.equal(row.pinned, false)
    assert.equal(row.pinMode, null)
  } finally {
    db.close()
  }
})

test('an idle decaying core demotes to project when it has a project key', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, {
      role: 'core',
      projectKey: 'e:/r',
      pinned: true,
      pinMode: 'decaying',
      lastUsedAt: NOW - 40 * DAY,
    })
    runRoleLifecycle(db, NOW, CFG)
    assert.equal(getMemory(db, id)?.role, 'project')
  } finally {
    db.close()
  }
})

test('a permanent core without an explicit expiry never demotes', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, {
      role: 'core',
      pinned: true,
      pinMode: 'permanent',
      coreUntil: null,
      lastUsedAt: NOW - 999 * DAY,
    })
    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [])
    assert.equal(getMemory(db, id)?.role, 'core')
  } finally {
    db.close()
  }
})

test('a permanent core still demotes after an explicit untilDays expiry', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, {
      role: 'core',
      pinned: true,
      pinMode: 'permanent',
      coreUntil: NOW - DAY,
      lastUsedAt: NOW - 1000,
    })
    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [
      { id, from: 'core', to: 'broad', reason: 'core-expired' },
    ])
    const row = getMemory(db, id)!
    assert.equal(row.role, 'broad')
    assert.equal(row.pinned, false, 'a demoted core loses its pin')
    assert.equal(row.pinMode, null)
    assert.equal(row.coreUntil, null)
    const audit = db
      .prepare("SELECT detail FROM audit_log WHERE memory_id=? AND action='demote'")
      .get(id)
    assert.ok(audit !== undefined)
    assert.match(String(audit.detail), /core-expired/)
  } finally {
    db.close()
  }
})

test('pinning an idle decaying memory restarts its decay clock', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'stale pin', l1: 'd' })
    db.prepare('UPDATE memories SET role=?, pinned=?, last_used_at=? WHERE id=?').run(
      'broad',
      0,
      NOW - 90 * DAY,
      id,
    )
    assert.equal(pinMemory(db, id, NOW, { mode: 'decaying' }), true)

    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [], 'pin 前 90 天未用不能立刻降级')
    const row = getMemory(db, id)!
    assert.equal(row.role, 'core')
    assert.equal(row.pinMode, 'decaying')
  } finally {
    db.close()
  }
})

test('an expired core_until demotes even when recently used', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, {
      role: 'core',
      pinned: true,
      pinMode: 'decaying',
      coreUntil: NOW - DAY,
      lastUsedAt: NOW - 1000,
    })
    runRoleLifecycle(db, NOW, CFG)
    assert.equal(getMemory(db, id)?.role, 'broad')
    const audit = db
      .prepare("SELECT detail FROM audit_log WHERE memory_id=? AND action='demote'")
      .get(id)
    assert.ok(audit !== undefined)
    assert.match(String(audit.detail), /core-expired/)
  } finally {
    db.close()
  }
})

test('an idle project demotes to broad', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, { role: 'project', projectKey: 'e:/r', lastUsedAt: NOW - 40 * DAY })
    runRoleLifecycle(db, NOW, CFG)
    assert.equal(getMemory(db, id)?.role, 'broad')
  } finally {
    db.close()
  }
})

test('injection hits alone never promote or refresh idle time', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, { role: 'broad', projectKey: 'e:/r', lastUsedAt: NOW - DAY })
    for (let i = 0; i < 10; i += 1) recordHits(db, [{ id }], 'inject', { now: NOW })
    db.prepare('UPDATE memories SET last_used_at=? WHERE id=?').run(NOW - DAY, id)
    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [], '注入不构成使用')
  } finally {
    db.close()
  }
})

test('a keyless broad row is never promoted, so the injector can still find it', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, { role: 'broad', lastUsedAt: NOW - DAY })
    for (let i = 0; i < 5; i += 1) recordHits(db, [{ id }], 'tool', { now: NOW - DAY + i })
    db.prepare('UPDATE memories SET last_used_at=? WHERE id=?').run(NOW - DAY, id)

    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [], '没有项目键就没有可注入的 project 角色')
    assert.equal(getMemory(db, id)?.role, 'broad')
    const audits = db.prepare('SELECT COUNT(*) AS total FROM audit_log WHERE memory_id=?').get(id)
    assert.equal(Number(audits?.total), 0, 'no audit row is written for a skipped promotion')
  } finally {
    db.close()
  }
})

test('a thread role is left alone even when it is not a digest row', () => {
  const db = openDb(makeTempDir())
  try {
    const id = seed(db, { role: 'thread', projectKey: 'e:/r', lastUsedAt: NOW - DAY })
    for (let i = 0; i < 5; i += 1) recordHits(db, [{ id }], 'tool', { now: NOW - DAY + i })

    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [], 'the lifecycle owns only core/project/broad')
    assert.equal(getMemory(db, id)?.role, 'thread')
  } finally {
    db.close()
  }
})

test('project_index rows are never touched by the lifecycle', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/r',
      l0: 'src/a.ts — module',
      l1: 'Title: module',
    })
    db.prepare(
      "UPDATE memories SET role='broad', pinned=1, pin_mode=NULL, last_used_at=? WHERE id=?",
    ).run(NOW - 999 * DAY, id)
    assert.deepEqual(runRoleLifecycle(db, NOW, CFG), [])
    assert.equal(getMemory(db, id)?.role, 'broad')
  } finally {
    db.close()
  }
})