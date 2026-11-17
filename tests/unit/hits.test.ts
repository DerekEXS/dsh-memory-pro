import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/store/db.ts'
import { getMemory, saveMemory } from '../../src/store/memories.ts'
import { loadMemoriesByIds, recordHit, recordHits, type HitKind } from '../../src/store/hits.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-hits-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** Fixed clock so dedupe windows are exact. */
const NOW = 1_800_000_000_000
const MINUTE = 60_000

function makeMemory(db: DatabaseSync, l0: string): string {
  return saveMemory(db, { scope: 'global', kind: 'fact', l0, l1: `${l0} details` })
}

function hitRows(db: DatabaseSync, id: string): { at: number; kind: string }[] {
  return db
    .prepare('SELECT at, kind FROM memory_hits WHERE memory_id = ? ORDER BY at')
    .all(id)
    .map((row) => ({ at: Number(row.at), kind: String(row.kind) }))
}

test('recordHit writes a hit row and updates the hit counters', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db, 'tool hit target')

    recordHit(db, id, 'tool', { now: NOW })

    assert.deepEqual(hitRows(db, id), [{ at: NOW, kind: 'tool' }])
    const row = getMemory(db, id)!
    assert.equal(row.hitCount, 1)
    assert.equal(row.lastHitAt, NOW)
    assert.equal(row.lastInjectedAt, null, 'a tool hit is not an injection')
  } finally {
    db.close()
  }
})

test('recordHit marks injections with last_injected_at', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db, 'injected memory')

    recordHit(db, id, 'inject', { now: NOW })

    const row = getMemory(db, id)!
    assert.equal(row.hitCount, 0, 'an injection is exposure, not a use')
    assert.equal(row.lastHitAt, null, 'an injection must not refresh the use clock')
    assert.equal(row.lastInjectedAt, NOW)
    assert.deepEqual(hitRows(db, id), [{ at: NOW, kind: 'inject' }])
  } finally {
    db.close()
  }
})

test('recordHit keeps last_injected_at when the new hit is not an injection', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db, 'mixed hit memory')
    recordHit(db, id, 'inject', { now: NOW - MINUTE })

    recordHit(db, id, 'manual', { now: NOW })

    const row = getMemory(db, id)!
    assert.equal(row.hitCount, 1)
    assert.equal(row.lastHitAt, NOW)
    assert.equal(row.lastInjectedAt, NOW - MINUTE)
  } finally {
    db.close()
  }
})

test('recordHit deduplicates the same id and kind inside the window', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db, 'deduped memory')
    const window = 30 * MINUTE

    recordHit(db, id, 'tool', { now: NOW, dedupeWindowMs: window })
    recordHit(db, id, 'tool', { now: NOW + MINUTE, dedupeWindowMs: window })

    assert.equal(getMemory(db, id)!.hitCount, 1, 'a hit inside the window is not counted twice')
    assert.equal(hitRows(db, id).length, 1)

    recordHit(db, id, 'tool', { now: NOW + 31 * MINUTE, dedupeWindowMs: window })
    assert.equal(getMemory(db, id)!.hitCount, 2, 'a hit after the window counts again')

    recordHit(db, id, 'manual', { now: NOW + 32 * MINUTE, dedupeWindowMs: window })
    assert.equal(getMemory(db, id)!.hitCount, 3, 'dedupe is per kind, not per memory')
    assert.equal(hitRows(db, id).length, 3)
  } finally {
    db.close()
  }
})

test('recordHit without a dedupe window always counts', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db, 'repeated memory')
    const kinds: HitKind[] = ['tool', 'tool', 'manual']

    for (const kind of kinds) recordHit(db, id, kind, { now: NOW })

    assert.equal(getMemory(db, id)!.hitCount, 3)
    assert.equal(hitRows(db, id).length, 3)
  } finally {
    db.close()
  }
})

test('recordHit ignores an unknown memory id', () => {
  const db = openDb(makeTempDir())
  try {
    recordHit(db, 'missing-id', 'tool', { now: NOW })

    const total = db.prepare('SELECT COUNT(*) AS total FROM memory_hits').get()!
    assert.equal(total.total, 0, 'no orphan hit row is written for a missing memory')
  } finally {
    db.close()
  }
})

test('recordHits records a whole page in one transaction and dedupes per memory', () => {
  const db = openDb(makeTempDir())
  try {
    const first = makeMemory(db, 'batch first')
    const second = makeMemory(db, 'batch second')
    const third = makeMemory(db, 'batch third')
    let begins = 0
    const spied = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'exec') {
          return (sql: string) => {
            if (/BEGIN/i.test(sql)) begins += 1
            return target.exec(sql)
          }
        }
        // Native `node:sqlite` methods brand-check `this`; bind them to the real
        // connection so the proxy only observes the call.
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    const recorded = recordHits(
      spied,
      [{ id: first }, { id: second }, { id: second }, { id: 'missing-id' }],
      'inject',
      { now: NOW },
    )
    assert.equal(recorded, 2, 'duplicates and unknown ids are not counted')
    assert.equal(begins, 1, 'the whole page is one transaction, not one per memory')
    assert.deepEqual(hitRows(db, first), [{ at: NOW, kind: 'inject' }])
    assert.deepEqual(hitRows(db, second), [{ at: NOW, kind: 'inject' }])
    assert.deepEqual(hitRows(db, third), [], 'an unrequested memory is untouched')
    assert.equal(getMemory(db, first)!.lastInjectedAt, NOW)

    const empty = recordHits(db, [], 'tool', { now: NOW })
    assert.equal(empty, 0, 'an empty page opens no transaction work')
  } finally {
    db.close()
  }
})

test('recordHits rolls the whole page back when one hit cannot be written', () => {
  const db = openDb(makeTempDir())
  try {
    const first = makeMemory(db, 'batch atomic first')
    const second = makeMemory(db, 'batch atomic second')
    db.exec(
      `CREATE TRIGGER fail_batch_hit_insert BEFORE INSERT ON memory_hits
         WHEN NEW.memory_id = '${second}'
       BEGIN SELECT RAISE(ABORT, 'batch hit insert failed'); END`,
    )

    assert.throws(
      () => recordHits(db, [{ id: first }, { id: second }], 'tool', { now: NOW }),
      /batch hit insert failed/,
    )
    assert.equal(getMemory(db, first)!.hitCount, 0, 'the earlier counter update was rolled back')
    assert.equal(getMemory(db, second)!.hitCount, 0)
    assert.deepEqual(hitRows(db, first), [])

    db.exec('DROP TRIGGER fail_batch_hit_insert')
    recordHits(db, [{ id: first }, { id: second }], 'tool', { now: NOW })
    assert.equal(getMemory(db, first)!.hitCount, 1, 'the failed batch left no transaction open')
    assert.equal(getMemory(db, second)!.hitCount, 1)
  } finally {
    db.close()
  }
})

test('loadMemoriesByIds loads the batch in one query and skips missing ids', () => {
  const db = openDb(makeTempDir())
  try {
    const first = makeMemory(db, 'first memory')
    const second = makeMemory(db, 'second memory')

    const prepared: string[] = []
    const spied = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'prepare') {
          return (sql: string, ...rest: unknown[]) => {
            prepared.push(sql)
            return (target.prepare as (...args: unknown[]) => unknown)(sql, ...rest)
          }
        }
        return Reflect.get(target, property, receiver)
      },
    })

    const rows = loadMemoriesByIds(spied, [second, 'missing-id', first, second])

    assert.deepEqual(
      new Set(rows.map((row) => row.id)),
      new Set([second, first]),
      'every existing id is returned once, whichever order the database produces',
    )
    assert.equal(rows.length, 2, 'the missing id is skipped and the duplicate id appears once')
    assert.equal(prepared.length, 1, 'the batch is one SQL statement, not one query per id')
    assert.match(prepared[0], /WHERE id IN \(/, 'the ids are bound as an IN list')
    assert.deepEqual(loadMemoriesByIds(db, []), [], 'an empty id list queries nothing')
  } finally {
    db.close()
  }
})

test('recordHit rolls back the counter when the hit row cannot be written', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db, 'atomic hit target')
    db.exec(
      `CREATE TRIGGER fail_hit_insert BEFORE INSERT ON memory_hits
       BEGIN SELECT RAISE(ABORT, 'hit insert failed'); END`,
    )

    assert.throws(() => recordHit(db, id, 'tool', { now: NOW }), /hit insert failed/)
    assert.equal(
      getMemory(db, id)!.hitCount,
      0,
      'the counter update is rolled back with the hit row',
    )
    assert.deepEqual(hitRows(db, id), [])

    db.exec('DROP TRIGGER fail_hit_insert')
    recordHit(db, id, 'tool', { now: NOW })
    assert.equal(getMemory(db, id)!.hitCount, 1, 'the failed transaction left no transaction open')
    assert.deepEqual(hitRows(db, id), [{ at: NOW, kind: 'tool' }])
  } finally {
    db.close()
  }
})

test('a tool hit stamps last_used_at and an inject hit does not', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'A fact', l1: 'detail' })
    const t1 = 1_700_000_000_000
    recordHits(db, [{ id }], 'inject', { now: t1 })
    assert.equal(getMemory(db, id)?.lastUsedAt, null, '注入不算使用')
    assert.equal(getMemory(db, id)?.hitCount, 0)

    const t2 = t1 + 60_000
    recordHits(db, [{ id }], 'tool', { now: t2 })
    assert.equal(getMemory(db, id)?.lastUsedAt, t2, '真实使用必须盖时间戳')
    assert.equal(getMemory(db, id)?.hitCount, 1)
  } finally {
    db.close()
  }
})
