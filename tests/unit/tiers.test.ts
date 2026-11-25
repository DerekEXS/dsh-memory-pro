import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/store/db.ts'
import { recordHit } from '../../src/store/hits.ts'
import { exportJson, importJson } from '../../src/export.ts'
import { getMemory, saveMemory } from '../../src/store/memories.ts'
import { refreshThreadDigest } from '../../src/thread.ts'
import { updateMemoryFields } from '../../src/store/update.ts'
import {
  applyRevivals,
  applyTierChanges,
  evaluateTiers,
  pinMemory,
  restoreMemory,
  unpinMemory,
  type TierConfig,
} from '../../src/tiers.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-tiers-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** Fixed clock so every day offset is exact. */
const NOW = 1_800_000_000_000
const DAY = 86_400_000

const CFG: TierConfig = {
  l1IdleDays: 7,
  l2IdleDays: 30,
  promoteHits: 3,
  promoteWindowDays: 30,
  l3ReviveWindowDays: 30,
  forgetAfterDays: 90,
}

function withDb(run: (db: DatabaseSync) => void): void {
  const db = openDb(makeTempDir())
  try {
    run(db)
  } finally {
    db.close()
  }
}

function makeMemory(db: DatabaseSync, l0: string): string {
  return saveMemory(db, { scope: 'global', kind: 'fact', l0, l1: `${l0} details` })
}

/** Set the row's tier and activity timestamps directly, as history would. */
function place(
  db: DatabaseSync,
  id: string,
  fields: { tier: number; updatedAt?: number; lastHitAt?: number | null; pinned?: number },
): void {
  db.prepare(
    `UPDATE memories
        SET tier = ?,
            pool = CASE WHEN ? = 3 THEN 'cold' ELSE 'active' END,
            cold_since = CASE WHEN ? = 3 THEN COALESCE(cold_since, 0) ELSE NULL END,
            pinned = ?, updated_at = COALESCE(?, updated_at),
            last_hit_at = ?
      WHERE id = ?`,
  ).run(
    fields.tier,
    fields.tier,
    fields.tier,
    fields.pinned ?? 0,
    fields.updatedAt ?? null,
    fields.lastHitAt === undefined ? null : fields.lastHitAt,
    id,
  )
}

/** Insert a hit row without touching the memory row's activity columns. */
function rawHit(db: DatabaseSync, id: string, at: number, kind = 'tool'): void {
  db.prepare('INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)').run(id, at, kind)
}

function auditRows(db: DatabaseSync, id: string): { actor: string; action: string; detail: string | null }[] {
  return db
    .prepare('SELECT actor, action, detail FROM audit_log WHERE memory_id = ? ORDER BY id')
    .all(id)
    .map((row) => ({
      actor: String(row.actor),
      action: String(row.action),
      detail: row.detail === null ? null : String(row.detail),
    }))
}

test('evaluateTiers demotes an idle L1 memory to L2', () => {
  withDb((db) => {
    const id = makeMemory(db, 'idle l1')
    place(db, id, { tier: 1, updatedAt: NOW - 8 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 1, to: 2, reason: 'l1-idle' },
    ])
  })
})

test('evaluateTiers keeps an L1 memory inside the idle window', () => {
  withDb((db) => {
    const id = makeMemory(db, 'fresh l1')
    place(db, id, { tier: 1, updatedAt: NOW - 6 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [])
  })
})

test('evaluateTiers uses last_hit_at as last activity when it is set', () => {
  withDb((db) => {
    // An old content update does not demote a memory that was hit yesterday.
    const hit = makeMemory(db, 'recently hit l1')
    place(db, hit, { tier: 1, updatedAt: NOW - 60 * DAY, lastHitAt: NOW - DAY })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [])

    // A fresh content update does not rescue a memory whose last hit is old.
    const stale = makeMemory(db, 'stale l1')
    place(db, stale, { tier: 1, updatedAt: NOW - DAY, lastHitAt: NOW - 10 * DAY })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id: stale, from: 1, to: 2, reason: 'l1-idle' },
    ])
  })
})

test('injection hits cannot promote an L2 row', () => {
  withDb((db) => {
    const l2 = makeMemory(db, 'inject-only l2')
    place(db, l2, { tier: 2, updatedAt: NOW - 60 * DAY })
    recordHit(db, l2, 'inject', { now: NOW })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id: l2, from: 2, to: 3, reason: 'l2-idle' },
    ])
  })
})

test('injection hits cannot keep an L1 row alive', () => {
  withDb((db) => {
    const l1 = makeMemory(db, 'inject-only l1')
    place(db, l1, { tier: 1, updatedAt: NOW - 60 * DAY })
    recordHit(db, l1, 'inject', { now: NOW })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id: l1, from: 1, to: 2, reason: 'l1-idle' },
    ])
  })
})

test('evaluateTiers demotes an idle L2 memory to L3', () => {
  withDb((db) => {
    const id = makeMemory(db, 'idle l2')
    place(db, id, { tier: 2, updatedAt: NOW - 31 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 2, to: 3, reason: 'l2-idle' },
    ])
  })
})

test('evaluateTiers promotes an L2 memory with enough hits inside the window', () => {
  withDb((db) => {
    const id = makeMemory(db, 'popular l2')
    place(db, id, { tier: 2, updatedAt: NOW - 60 * DAY })
    recordHit(db, id, 'tool', { now: NOW - 20 * DAY })
    recordHit(db, id, 'inject', { now: NOW - 10 * DAY })
    recordHit(db, id, 'manual', { now: NOW - DAY })
    recordHit(db, id, 'manual', { now: NOW })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 2, to: 1, reason: 'promote' },
    ])
  })
})

test('evaluateTiers does not promote an L2 memory below the hit threshold', () => {
  withDb((db) => {
    const id = makeMemory(db, 'quiet l2')
    place(db, id, { tier: 2, updatedAt: NOW - 60 * DAY })
    recordHit(db, id, 'tool', { now: NOW - 20 * DAY })
    recordHit(db, id, 'tool', { now: NOW - DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [])
  })
})

test('evaluateTiers ignores hits older than the promote window', () => {
  withDb((db) => {
    const id = makeMemory(db, 'old hits l2')
    place(db, id, { tier: 2, updatedAt: NOW - DAY })
    rawHit(db, id, NOW - 31 * DAY)
    rawHit(db, id, NOW - 40 * DAY)
    rawHit(db, id, NOW - 50 * DAY)

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [])
  })
})

test('evaluateTiers revives an L3 memory hit inside the revive window', () => {
  withDb((db) => {
    const id = makeMemory(db, 'revived l3')
    place(db, id, { tier: 3, updatedAt: NOW - 60 * DAY })
    recordHit(db, id, 'tool', { now: NOW - 5 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 3, to: 2, reason: 'revive' },
    ])
  })
})

test('evaluateTiers does not revive an L3 hit older than the revive window', () => {
  withDb((db) => {
    const id = makeMemory(db, 'stale l3')
    place(db, id, { tier: 3, updatedAt: NOW - 60 * DAY })
    recordHit(db, id, 'tool', { now: NOW - 31 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [])
  })
})

test('evaluateTiers forgets an L3 memory idle past forgetAfterDays', () => {
  withDb((db) => {
    const id = makeMemory(db, 'forgotten l3')
    place(db, id, { tier: 3, updatedAt: NOW - 91 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 3, to: 3, reason: 'forget' },
    ])
  })
})

// Boundary convention (documented in tiers.ts): every day window includes its
// lower edge, so a memory whose last activity is exactly `N` days old is still
// inside the window, exactly like a hit exactly `N` days old still counts.
test('the L1 idle window includes its lower edge', () => {
  withDb((db) => {
    const id = makeMemory(db, 'boundary l1')
    place(db, id, { tier: 1, updatedAt: NOW - 7 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [], 'exactly l1IdleDays old is still inside')

    place(db, id, { tier: 1, updatedAt: NOW - 7 * DAY - 1 })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 1, to: 2, reason: 'l1-idle' },
    ])
  })
})

test('the L2 idle window includes its lower edge', () => {
  withDb((db) => {
    const id = makeMemory(db, 'boundary l2')
    place(db, id, { tier: 2, updatedAt: NOW - 30 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [], 'exactly l2IdleDays old is still inside')

    place(db, id, { tier: 2, updatedAt: NOW - 30 * DAY - 1 })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 2, to: 3, reason: 'l2-idle' },
    ])
  })
})

test('the forget window includes its lower edge', () => {
  withDb((db) => {
    const id = makeMemory(db, 'boundary l3')
    place(db, id, { tier: 3, updatedAt: NOW - 90 * DAY })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [], 'exactly forgetAfterDays old is still inside')

    place(db, id, { tier: 3, updatedAt: NOW - 90 * DAY - 1 })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 3, to: 3, reason: 'forget' },
    ])
  })
})

test('hit windows include hits exactly at their lower edge', () => {
  withDb((db) => {
    const promoted = makeMemory(db, 'boundary promote')
    place(db, promoted, { tier: 2, updatedAt: NOW })
    rawHit(db, promoted, NOW - 30 * DAY)
    rawHit(db, promoted, NOW - 30 * DAY)
    rawHit(db, promoted, NOW - 30 * DAY)

    const revived = makeMemory(db, 'boundary revive')
    place(db, revived, { tier: 3, updatedAt: NOW - 60 * DAY })
    rawHit(db, revived, NOW - 30 * DAY)

    const changes = evaluateTiers(db, NOW, CFG)
    const byId = new Map(changes.map((change) => [change.id, change]))
    assert.deepEqual(byId.get(promoted), { id: promoted, from: 2, to: 1, reason: 'promote' })
    assert.deepEqual(byId.get(revived), { id: revived, from: 3, to: 2, reason: 'revive' })
    assert.equal(changes.length, 2)
  })
})

test('evaluateTiers skips pinned memories entirely', () => {
  withDb((db) => {
    const pinnedL1 = makeMemory(db, 'pinned l1')
    place(db, pinnedL1, { tier: 1, updatedAt: NOW - 60 * DAY, pinned: 1 })
    const pinnedL3 = makeMemory(db, 'pinned l3')
    place(db, pinnedL3, { tier: 3, updatedAt: NOW - 200 * DAY, pinned: 1 })

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [])
  })
})

test('applyTierChanges moves tiers, archives forgotten rows and appends audit rows', () => {
  withDb((db) => {
    const promoted = makeMemory(db, 'promote me')
    place(db, promoted, { tier: 2, updatedAt: NOW })
    const demoted = makeMemory(db, 'demote me')
    place(db, demoted, { tier: 1, updatedAt: NOW })
    const forgotten = makeMemory(db, 'forget me')
    place(db, forgotten, { tier: 3, updatedAt: NOW })

    applyTierChanges(
      db,
      [
        { id: promoted, from: 2, to: 1, reason: 'promote' },
        { id: demoted, from: 1, to: 2, reason: 'l1-idle' },
        { id: forgotten, from: 3, to: 3, reason: 'forget' },
      ],
      NOW,
    )

    assert.equal(getMemory(db, promoted)!.tier, 1)
    assert.equal(getMemory(db, demoted)!.tier, 2)
    const archived = getMemory(db, forgotten)!
    assert.equal(archived.tier, 3)
    assert.equal(archived.status, 'archived')

    assert.deepEqual(
      auditRows(db, promoted).map((row) => [row.actor, row.action]),
      [['tiers', 'promote']],
    )
    assert.deepEqual(
      auditRows(db, demoted).map((row) => [row.actor, row.action]),
      [['tiers', 'l1-idle']],
    )
    assert.deepEqual(
      auditRows(db, forgotten).map((row) => [row.actor, row.action]),
      [['tiers', 'forget']],
    )
    assert.deepEqual(JSON.parse(auditRows(db, forgotten)[0].detail!), { from: 3, to: 3 })
  })
})

test('applyTierChanges runs inside the caller transaction instead of opening one', () => {
  withDb((db) => {
    const id = makeMemory(db, 'batch target')
    place(db, id, { tier: 1, updatedAt: NOW })

    db.exec('BEGIN IMMEDIATE')
    try {
      // A nested BEGIN IMMEDIATE would throw; this call must only write rows.
      applyTierChanges(db, [{ id, from: 1, to: 2, reason: 'l1-idle' }], NOW)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    assert.equal(getMemory(db, id)!.tier, 2)
    assert.equal(auditRows(db, id).length, 1)
  })
})

test('applyTierChanges leaves a pinned row untouched and writes no audit', () => {
  withDb((db) => {
    const id = makeMemory(db, 'pinned target')
    place(db, id, { tier: 1, updatedAt: NOW, pinned: 1 })

    applyTierChanges(db, [{ id, from: 1, to: 2, reason: 'l1-idle' }], NOW)

    assert.equal(getMemory(db, id)!.tier, 1)
    assert.deepEqual(auditRows(db, id), [])
  })
})

test('applyRevivals promotes L3 memories and is idempotent', () => {
  withDb((db) => {
    const first = makeMemory(db, 'revive first')
    place(db, first, { tier: 3, updatedAt: NOW - 40 * DAY })
    const second = makeMemory(db, 'revive second')
    place(db, second, { tier: 3, updatedAt: NOW - 40 * DAY })
    const l2 = makeMemory(db, 'already l2')
    place(db, l2, { tier: 2, updatedAt: NOW })

    const changes = applyRevivals(db, [first, second, l2, first], NOW)

    assert.deepEqual(
      changes,
      [
        { id: first, from: 3, to: 2, reason: 'revive' },
        { id: second, from: 3, to: 2, reason: 'revive' },
      ],
      'only L3 rows change, each once',
    )
    assert.equal(getMemory(db, first)!.tier, 2)
    assert.equal(getMemory(db, second)!.tier, 2)
    assert.deepEqual(
      auditRows(db, first).map((row) => [row.actor, row.action]),
      [['tiers', 'revive']],
    )
    assert.deepEqual(applyRevivals(db, [first, second], NOW), [], 'a second revival is a no-op')
  })
})

test('pinMemory restores an archived memory to active', () => {
  withDb((db) => {
    const id = makeMemory(db, 'archived pin')
    place(db, id, { tier: 3, updatedAt: NOW - 100 * DAY })
    db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(id)

    assert.equal(pinMemory(db, id, NOW), true)

    const pinned = getMemory(db, id)!
    assert.equal(pinned.status, 'active', 'pinning an archived memory unarchives it')
    assert.equal(pinned.pinned, true)
    assert.equal(pinned.tier, 1)
    const audit = auditRows(db, id)
    assert.deepEqual(
      audit.map((row) => [row.actor, row.action]),
      [['manual', 'pin']],
    )
    assert.deepEqual(JSON.parse(audit[0].detail!), {
      from: 3,
      to: 1,
      mode: 'decaying',
      unarchived: true,
    })
  })
})

test('applyRevivals runs its batch in one transaction and rolls the whole batch back', () => {
  withDb((db) => {
    const first = makeMemory(db, 'atomic revive first')
    place(db, first, { tier: 3, updatedAt: NOW - 40 * DAY })
    const second = makeMemory(db, 'atomic revive second')
    place(db, second, { tier: 3, updatedAt: NOW - 40 * DAY })

    // Force the audit insert of the second memory to fail so the batch must
    // roll back; without its own transaction the first update would persist.
    db.exec(
      `CREATE TRIGGER fail_revive_audit BEFORE INSERT ON audit_log
         WHEN NEW.memory_id = '${second}'
       BEGIN SELECT RAISE(ABORT, 'audit boom'); END`,
    )

    assert.throws(() => applyRevivals(db, [first, second], NOW), /audit boom/)
    assert.equal(getMemory(db, first)!.tier, 3, 'the first update rolled back with the batch')
    assert.equal(getMemory(db, second)!.tier, 3)
    assert.deepEqual(auditRows(db, first), [])

    db.exec('DROP TRIGGER fail_revive_audit')
    assert.equal(applyRevivals(db, [first, second], NOW).length, 2, 'the connection stays usable')
  })
})

test('pinMemory forces tier 1, records audit and unpinMemory releases it', () => {
  withDb((db) => {
    const id = makeMemory(db, 'pin me')
    place(db, id, { tier: 3, updatedAt: NOW - 100 * DAY })

    assert.equal(pinMemory(db, id, NOW), true)
    const pinned = getMemory(db, id)!
    assert.equal(pinned.pinned, true)
    assert.equal(pinned.tier, 1)
    assert.deepEqual(
      auditRows(db, id).map((row) => [row.actor, row.action]),
      [['manual', 'pin']],
    )
    const pinAudit = auditRows(db, id)[0]!
    assert.deepEqual(JSON.parse(pinAudit.detail!), { from: 3, to: 1, mode: 'decaying' })

    assert.equal(unpinMemory(db, id, NOW), true)
    const released = getMemory(db, id)!
    assert.equal(released.pinned, false)
    assert.equal(released.tier, 1, 'unpin keeps the manual tier until the next evaluation')
    const audits = auditRows(db, id)
    assert.deepEqual(
      audits.map((row) => [row.actor, row.action]),
      [
        ['manual', 'pin'],
        ['manual', 'unpin'],
      ],
    )
    assert.deepEqual(JSON.parse(audits[1]!.detail!), { from: 1, to: 1 })

    assert.equal(pinMemory(db, 'missing-id', NOW), false)
    assert.equal(unpinMemory(db, 'missing-id', NOW), false)
  })
})

test('pinning restarts the decay clock from the pin time', () => {
  withDb((db) => {
    const id = makeMemory(db, 'stale pin')
    place(db, id, { tier: 2, updatedAt: NOW - 90 * DAY })
    db.prepare('UPDATE memories SET last_used_at = ? WHERE id = ?').run(NOW - 90 * DAY, id)

    assert.equal(pinMemory(db, id, NOW, { mode: 'decaying' }), true)

    const pinned = getMemory(db, id)!
    assert.equal(pinned.role, 'core')
    assert.equal(pinned.pinMode, 'decaying')
    assert.equal(pinned.lastUsedAt, NOW, 'pin 是手动真实使用，闲置窗口从 pin 起算')
  })
})

test('hits recorded before an l1-idle demotion do not re-promote the memory', () => {
  withDb((db) => {
    const id = makeMemory(db, 'demotion cooldown')
    place(db, id, { tier: 2, updatedAt: NOW - 60 * DAY })
    rawHit(db, id, NOW - 10 * DAY)
    rawHit(db, id, NOW - 9 * DAY)
    rawHit(db, id, NOW - 8 * DAY)
    db.prepare(
      "INSERT INTO audit_log (at, actor, action, memory_id, detail) VALUES (?, 'tiers', 'l1-idle', ?, NULL)",
    ).run(NOW - 5 * DAY, id)

    assert.deepEqual(evaluateTiers(db, NOW, CFG), [], 'old hits belong to the previous L1 stint')

    recordHit(db, id, 'tool', { now: NOW - DAY })
    recordHit(db, id, 'tool', { now: NOW - DAY + 1 })
    recordHit(db, id, 'tool', { now: NOW - DAY + 2 })
    assert.deepEqual(evaluateTiers(db, NOW, CFG), [
      { id, from: 2, to: 1, reason: 'promote' },
    ])
  })
})

test('pinning makes a cold memory injectable and unpinning restores its role', () => {
  const db = openDb(makeTempDir())
  try {
    const cold = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'Cold fact', l1: 'd' })
    db.prepare("UPDATE memories SET tier=3, pool='cold', cold_since=1, role='broad' WHERE id=?").run(cold)

    assert.equal(pinMemory(db, cold, 1_700_000_000_000, { mode: 'decaying' }), true)
    const pinned = getMemory(db, cold)!
    assert.equal(pinned.role, 'core')
    assert.equal(pinned.pool, 'active', '冷池必须被拉回')
    assert.equal(pinned.coldSince, null)
    assert.equal(pinned.pinMode, 'decaying')
    assert.equal(pinned.tier, 1, 'tier 仍是注入文本的一部分')

    assert.equal(unpinMemory(db, cold, 1_700_000_001_000), true)
    const free = getMemory(db, cold)!
    assert.equal(free.pinned, false)
    assert.equal(free.role, 'broad', '无 project_key 的行不能回到 project')
  } finally { db.close() }
})

test('unpinning a project memory restores the project role', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'project', kind: 'decision', projectKey: 'e:/repo', l0: 'D', l1: 'd' })
    // Project rows cannot be pinned any more, so seed the pre-existing state
    // this branch has to handle instead of relying on a pin that now refuses.
    db.prepare("UPDATE memories SET pinned = 1, role = 'core', pin_mode = 'decaying' WHERE id = ?").run(id)
    assert.equal(unpinMemory(db, id, 1_700_000_001_000), true)
    const row = getMemory(db, id)!
    assert.equal(row.pinned, false)
    assert.equal(row.role, 'project')
  } finally { db.close() }
})

test('a permanent pin stores its mode and explicit expiry, and unpin clears both', () => {
  withDb((db) => {
    const id = makeMemory(db, 'permanent pin')
    const at = 1_700_000_000_000

    assert.equal(pinMemory(db, id, at, { mode: 'permanent', untilDays: 7 }), true)
    const pinned = getMemory(db, id)!
    assert.equal(pinned.pinMode, 'permanent')
    assert.equal(pinned.coreUntil, at + 7 * DAY)
    const pinAudit = auditRows(db, id)[0]!
    const detail = JSON.parse(pinAudit.detail!) as { mode: string; coreUntil: number }
    assert.equal(detail.mode, 'permanent')
    assert.equal(detail.coreUntil, at + 7 * DAY)

    assert.equal(unpinMemory(db, id, at + 1), true)
    const released = getMemory(db, id)!
    assert.equal(released.pinMode, null)
    assert.equal(released.coreUntil, null)
  })
})

test('pinMemory refuses project, project-index and thread-digest rows', () => {
  withDb((db) => {
    const project = saveMemory(db, {
      scope: 'project', kind: 'decision', projectKey: 'e:/repo', l0: 'P', l1: 'p',
    })
    assert.equal(pinMemory(db, project, NOW), false)
    const index = saveMemory(db, {
      scope: 'project', kind: 'project_index', projectKey: 'e:/repo', l0: 'I', l1: 'i',
    })
    assert.equal(pinMemory(db, index, NOW), false)
    const digest = saveMemory(db, {
      scope: 'global', kind: 'thread_digest', l0: 'T', l1: 't',
    })
    assert.equal(pinMemory(db, digest, NOW), false)
    assert.equal(getMemory(db, project)?.pinned, false)
    assert.equal(getMemory(db, index)?.pinned, false)
    assert.equal(getMemory(db, digest)?.pinned, false)
  })
})

test('unpinMemory refuses a project index row and writes nothing', () => {
  withDb((db) => {
    const id = saveMemory(db, {
      scope: 'project', kind: 'project_index', projectKey: 'e:/repo', l0: 'I', l1: 'i',
    })
    db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(id)

    assert.equal(unpinMemory(db, id, NOW), false)
    const row = getMemory(db, id)!
    assert.equal(row.pinned, true, '索引行的 pinned 是梦境豁免，不能被 unpin 清掉')
    assert.deepEqual(auditRows(db, id), [], 'refusal writes no audit row')
  })
})

test('restoreMemory unarchives a project row without pinning it', () => {
  withDb((db) => {
    const id = saveMemory(db, {
      scope: 'project', kind: 'decision', projectKey: 'e:/repo', l0: 'Archived project', l1: 'p',
    })
    place(db, id, { tier: 3, updatedAt: NOW - 100 * DAY })
    // A forgotten project row: archived out of the cold pool, role already
    // downgraded by the lifecycle pass.
    db.prepare(
      `UPDATE memories
          SET status = 'archived', pool = 'cold', cold_since = ?, role = 'broad'
        WHERE id = ?`,
    ).run(NOW - 120 * DAY, id)

    assert.equal(restoreMemory(db, id, NOW), true)

    const row = getMemory(db, id)!
    assert.equal(row.status, 'active', '归档的项目记忆可以被恢复')
    assert.equal(row.pool, 'active')
    assert.equal(row.coldSince, null)
    assert.equal(row.role, 'project', '项目行的角色按 project_key 恢复')
    // v0.4.0: a restored row must leave the cold tier, or it lands in (active,3), which
    // no search predicate matches. Keeping an L1 tier is still honoured.
    assert.equal(row.tier, 2, 'restore moves a cold tier back to 2')
    assert.equal(row.pinned, false, 'restore 不是 pin')
    assert.equal(row.pinMode, null)
    assert.equal(row.coreUntil, null)
    assert.deepEqual(
      auditRows(db, id).map((item) => [item.actor, item.action]),
      [['manual', 'restore']],
    )
    assert.deepEqual(JSON.parse(auditRows(db, id)[0]!.detail!), { status: 'archived' })

    assert.equal(restoreMemory(db, id, NOW), false, 'an active row is not restored twice')
    assert.equal(restoreMemory(db, 'missing-id', NOW), false)
  })
})

test('unpinMemory leaves an unpinned broad row alone', () => {
  withDb((db) => {
    // A0's project-idle demotion produces exactly this row: role `broad` with
    // its project key still attached. Unpinning must not undo that demotion.
    const id = saveMemory(db, {
      scope: 'project', kind: 'decision', projectKey: 'e:/repo', l0: 'Demoted project', l1: 'd',
    })
    db.prepare("UPDATE memories SET role = 'broad', pinned = 0, pin_mode = NULL WHERE id = ?").run(id)

    assert.equal(unpinMemory(db, id, NOW), false, 'an unpinned row is not unpinned again')

    const row = getMemory(db, id)!
    assert.equal(row.role, 'broad', 'unpin 不得把 A0 降级过的行升回 project')
    assert.equal(row.pinned, false)
    assert.equal(row.pinMode, null)
    assert.deepEqual(auditRows(db, id), [], 'a no-op writes no audit row')
  })
})

test('restoreMemory gives a keyless row the broad role and refuses machine rows', () => {
  withDb((db) => {
    const keyless = makeMemory(db, 'archived keyless')
    db.prepare("UPDATE memories SET status = 'archived', role = 'project' WHERE id = ?").run(keyless)
    assert.equal(restoreMemory(db, keyless, NOW), true)
    assert.equal(getMemory(db, keyless)!.role, 'broad', '无 project_key 的行不能回到 project')

    const digest = saveMemory(db, { scope: 'global', kind: 'thread_digest', l0: 'Digest', l1: 'd' })
    db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(digest)
    assert.equal(restoreMemory(db, digest, NOW), false, 'digest 由梦境重写，不能手动恢复')
    assert.equal(getMemory(db, digest)!.status, 'archived')
    assert.deepEqual(auditRows(db, digest), [], 'refusal writes no audit row')

    const index = saveMemory(db, {
      scope: 'project', kind: 'project_index', projectKey: 'e:/repo', l0: 'I', l1: 'i',
    })
    db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(index)
    assert.equal(restoreMemory(db, index, NOW), false, '索引行由扫描器管理')
  })
})

test('the database refuses a lifecycle state that no search predicate can match', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'Guarded row', l1: 'd' })
    // (cold, 2) and (active, 3) are the two states revive and the cold pass produced
    // when each wrote only half the pair. Both are unreachable by every query, so the
    // database itself now refuses them.
    assert.throws(
      () => db.prepare("UPDATE memories SET pool = 'cold', tier = 2 WHERE id = ?").run(id),
      /lifecycle invariant/,
    )
    assert.throws(
      () => db.prepare("UPDATE memories SET pool = 'active', tier = 3 WHERE id = ?").run(id),
      /lifecycle invariant/,
    )
    // Archived rows carry no pool/tier meaning, so they are exempt.
    db.prepare("UPDATE memories SET status = 'archived', pool = 'active', tier = 3 WHERE id = ?").run(id)
    assert.equal(getMemory(db, id)!.status, 'archived')
  } finally {
    db.close()
  }
})

test('a revived memory is reachable by search again, not merely retiered', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'Zurvival probe', l1: 'd' })
    // Put it into the cold pool the way the dream pass does: both columns together.
    db.prepare(
      "UPDATE memories SET tier = 3, pool = 'cold', cold_since = 1 WHERE id = ?",
    ).run(id)

    const revived = applyRevivals(db, [id], NOW)
    assert.equal(revived.length, 1)

    const row = getMemory(db, id)!
    assert.equal(row.tier, 2)
    assert.equal(row.pool, 'active', 'revive must move the row back into the active pool')
    assert.equal(row.coldSince, null)
    // The point of the fix: the row is findable again. The old code left it cold, so
    // it matched neither the active nor the cold predicate and vanished for good.
    const hits = db
      .prepare("SELECT id FROM memories WHERE pool = 'active' AND tier = 2 AND id = ?")
      .all(id)
    assert.deepEqual(
      hits.map((hit) => hit.id),
      [id],
      'the revived row matches the active predicate',
    )
  } finally {
    db.close()
  }
})

test('an export containing a cold memory imports without tripping the lifecycle guard', async () => {
  // Regression: the import path wrote `tier` but never `pool`, so a document holding any
  // cold row produced (active, 3). The v10 guard then aborted the whole transaction, which
  // silently broke backup restore for every database containing cold data.
  const source = openDb(makeTempDir())
  const target = openDb(makeTempDir())
  try {
    const cold = saveMemory(source, { scope: 'user', kind: 'fact', l0: 'Cold imported row', l1: 'd' })
    source
      .prepare("UPDATE memories SET tier = 3, pool = 'cold', cold_since = 1 WHERE id = ?")
      .run(cold)
    const hot = saveMemory(source, { scope: 'user', kind: 'fact', l0: 'Hot imported row', l1: 'd' })

    const exported = await exportJson(source, { includeVault: false })
    const result = await importJson(target, exported.text, { strategy: 'merge' })
    assert.equal(result.imported, 2, 'both rows land')

    const coldRow = target.prepare('SELECT tier, pool FROM memories WHERE id = ?').get(cold) as {
      tier: number
      pool: string
    }
    assert.equal(coldRow.tier, 3)
    assert.equal(coldRow.pool, 'cold', 'the pool is derived from the tier, not invented')
    const hotRow = target.prepare('SELECT pool FROM memories WHERE id = ?').get(hot) as {
      pool: string
    }
    assert.equal(hotRow.pool, 'active')
  } finally {
    source.close()
    target.close()
  }
})

test('refreshing a thread digest whose row reached the cold pool does not throw', () => {
  // Regression: `refreshThreadDigest` wrote `pool='active'` alone. A digest row that the
  // tier pass moved to (cold, 3) — `evaluateTiers` does not exclude role='thread' — then
  // hit the lifecycle guard, so that project's cross-session summary could never be
  // regenerated again.
  const db = openDb(makeTempDir())
  try {
    // A digest needs at least two memories; one is not a thread.
    saveMemory(db, {
      scope: 'project',
      kind: 'decision',
      projectKey: 'e:/repo',
      l0: 'a decision worth summarising',
      l1: 'detail',
    })
    saveMemory(db, {
      scope: 'project',
      kind: 'lesson',
      projectKey: 'e:/repo',
      l0: 'a lesson worth summarising',
      l1: 'detail',
    })
    const first = refreshThreadDigest({ db, projectKey: 'e:/repo', now: NOW })
    assert.equal(typeof first, 'string', 'the digest row exists')
    db.prepare("UPDATE memories SET tier = 3, pool = 'cold', cold_since = 1 WHERE id = ?").run(
      first as string,
    )

    const again = refreshThreadDigest({ db, projectKey: 'e:/repo', now: NOW + 1000 })
    assert.equal(again, first, 'the digest is updated in place')
    const row = db
      .prepare('SELECT tier, pool, cold_since FROM memories WHERE id = ?')
      .get(first as string) as { tier: number; pool: string; cold_since: number | null }
    assert.equal(row.tier, 2)
    assert.equal(row.pool, 'active', 'a refreshed digest is live again')
    assert.equal(row.cold_since, null)
  } finally {
    db.close()
  }
})

test('a manual revision corrects the classification without touching the content', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'decision',
      l0: 'Adopt plan B',
      l1: 'body text',
      importance: 0.5,
      provenance: { sessionId: 's1' },
    })
    const updated = updateMemoryFields(db, id, { kind: 'fact', importance: 0.9 }, 2_000)
    assert.equal(updated.kind, 'fact')
    assert.equal(updated.importance, 0.9)
    // Content is not part of a revision: it is produced by extraction.
    assert.equal(updated.l0, 'Adopt plan B')
    assert.equal(updated.l1, 'body text')
    const audit = db
      .prepare("SELECT detail FROM audit_log WHERE memory_id = ? AND action = 'update'")
      .get(id) as { detail: string }
    const detail = JSON.parse(audit.detail) as {
      changed: Record<string, { from: unknown; to: unknown }>
    }
    assert.deepEqual(detail.changed['kind'], { from: 'decision', to: 'fact' })
    assert.deepEqual(detail.changed['importance'], { from: 0.5, to: 0.9 })
  } finally {
    db.close()
  }
})

test('a manual revision cannot mint a decision or a core role', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'x', l1: 'y' })
    // The whole point of the guard: only extraction may create a decision, and only
    // after the user has actually decided, so a revision must not be able to.
    assert.throws(
      () => updateMemoryFields(db, id, { kind: 'decision' }, 2_000),
      /only be created by extraction/,
    )
    assert.throws(
      () => updateMemoryFields(db, id, { role: 'core' as never }, 2_000),
      /core is produced by pinning/,
    )
    assert.throws(
      () => updateMemoryFields(db, id, { visibility: 'everyone' }, 2_000),
      /visibility must be one of/,
    )
  } finally {
    db.close()
  }
})

test('moving a memory into project scope requires a key, and leaving it clears one', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'x', l1: 'y' })
    assert.throws(
      () => updateMemoryFields(db, id, { scope: 'project' }, 2_000),
      /requires a projectKey/,
    )
    const scoped = updateMemoryFields(
      db,
      id,
      { scope: 'project', projectKey: 'e:/repo' },
      2_000,
    )
    assert.equal(scoped.scope, 'project')
    assert.equal(scoped.projectKey, 'e:/repo')

    const back = updateMemoryFields(db, id, { scope: 'global' }, 3_000)
    assert.equal(back.scope, 'global')
    assert.equal(back.projectKey, null, 'a non-project scope never carries a key')
  } finally {
    db.close()
  }
})

test('a revision with nothing to change writes no audit and returns the row as-is', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'x', l1: 'y' })
    const before = getMemory(db, id)!
    const after = updateMemoryFields(db, id, {}, 2_000)
    assert.deepEqual(after, before)
    const audits = db
      .prepare("SELECT count(*) AS n FROM audit_log WHERE memory_id = ? AND action = 'update'")
      .get(id) as { n: number }
    assert.equal(Number(audits.n), 0)
  } finally {
    db.close()
  }
})

test('a digest whose memories are gone is retired, not rewritten empty', () => {
  // A digest is derived from its project's active rows. When they are all archived, rebuilding it
  // would leave an empty row occupying the injection path — a block every turn pays for and
  // nobody can act on. Retiring it keeps the store honest.
  const db = openDb(makeTempDir())
  try {
    const memA = saveMemory(db, {
      scope: 'project',
      kind: 'decision',
      projectKey: 'e:/gone',
      l0: 'first row',
      l1: 'detail',
    })
    saveMemory(db, {
      scope: 'project',
      kind: 'lesson',
      projectKey: 'e:/gone',
      l0: 'second row',
      l1: 'detail',
    })
    const digestId = refreshThreadDigest({ db, projectKey: 'e:/gone', now: NOW })
    assert.equal(typeof digestId, 'string', 'digest created from two rows')

    // Down to one row: still not a thread.
    db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(memA)
    const afterOne = refreshThreadDigest({ db, projectKey: 'e:/gone', now: NOW + 1000 })
    assert.equal(afterOne, undefined, 'no id is returned for a retired digest')
    const retired = db
      .prepare("SELECT status, length(l1) n FROM memories WHERE id = ?")
      .get(digestId as string) as { status: string; n: number }
    assert.equal(retired.status, 'archived', 'the digest row is retired rather than emptied')
    assert.notEqual(retired.n, 0, 'and its old text is left intact, so the decision is reversible')

    // Idempotent: asking again changes nothing and does not throw.
    assert.equal(refreshThreadDigest({ db, projectKey: 'e:/gone', now: NOW + 2000 }), undefined)
  } finally {
    db.close()
  }
})
