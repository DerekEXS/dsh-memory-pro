import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { runMechanical, type DreamStats } from '../../src/dream/mechanical.ts'
import {
  createDreamRunner,
  createDreamScheduler,
  DreamBusyError,
  type DreamTimer,
} from '../../src/dream/scheduler.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory } from '../../src/store/memories.ts'
import { acquireFileLock, LockBusyError } from '../../src/util/lock.ts'
import type { TierConfig } from '../../src/tiers.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-dream-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const MINUTE = 60_000
const HOUR = 3_600_000

const TIERS: TierConfig = {
  l1IdleDays: 7,
  l2IdleDays: 30,
  promoteHits: 3,
  promoteWindowDays: 30,
  l3ReviveWindowDays: 30,
  forgetAfterDays: 90,
}

const DREAM = { hitRetentionDays: 180, vacuumEveryDays: 7 }

function makeMemory(db: DatabaseSync, l0: string): string {
  return saveMemory(db, { scope: 'global', kind: 'fact', l0, l1: `${l0} details` })
}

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
            pinned = ?, updated_at = COALESCE(?, updated_at), last_hit_at = ?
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

function makeStats(overrides: Partial<DreamStats> = {}): DreamStats {
  return {
    ranAt: NOW,
    tierChanges: 0,
    roleChanges: 0,
  roleChangeDetails: [],
  roleChangeDetailsTruncated: 0,
    forgotten: 0,
    hitsPruned: 0,
    vacuumed: false,
    warnings: [],
    ...overrides,
  }
}

async function withDreamDb(run: (db: DatabaseSync, lockPath: string) => Promise<void>): Promise<void> {
  const dir = makeTempDir()
  const db = openDb(dir)
  try {
    await run(db, join(dir, 'memory.lock'))
  } finally {
    db.close()
  }
}

/** Settle the microtask queue so async timer callbacks finish before assertions. */
async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

/**
 * Deterministic clock plus timer queue. `advance` runs every callback due
 * inside the interval in order, updating the clock to each callback's due time
 * and settling microtasks between them, so async scheduler work can arm the
 * next timer before the walk continues.
 */
class FakeClock {
  now: number
  private nextId = 1
  private readonly timers = new Map<number, { at: number; callback: () => void }>()

  constructor(now: number) {
    this.now = now
  }

  readonly timer: DreamTimer = {
    setTimeout: ((callback: () => void, delay: number): unknown => {
      const id = this.nextId
      this.nextId += 1
      this.timers.set(id, { at: this.now + Math.max(0, delay), callback })
      return id
    }) as unknown as typeof setTimeout,
    clearTimeout: ((handle: unknown): void => {
      this.timers.delete(Number(handle))
    }) as unknown as typeof clearTimeout,
  }

  get pending(): number {
    return this.timers.size
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + ms
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)
      if (due.length === 0) break
      const [id, timer] = due[0]
      this.timers.delete(id)
      this.now = timer.at
      timer.callback()
      await settle()
    }
    this.now = target
    await settle()
  }
}

/** Read and parse a lock file written by `acquireFileLock`. */
function readLockFile(lockPath: string): { pid: number; at: number; token?: string } {
  return JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; at: number; token?: string }
}

/** Age a lock file's mtime by `seconds` relative to the real clock. */
function ageLock(lockPath: string, seconds: number): void {
  const mtime = statSync(lockPath).mtimeMs / 1000 - seconds
  utimesSync(lockPath, mtime, mtime)
}

/** Wait for real time to pass, used to let filesystem I/O finish. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('runMechanical prunes hits, moves tiers, archives the forgotten and reports stats', async () => {
  await withDreamDb(async (db) => {
    const idleL1 = makeMemory(db, 'idle l1')
    place(db, idleL1, { tier: 1, updatedAt: NOW - 8 * DAY })
    const forgotten = makeMemory(db, 'forgotten l3')
    place(db, forgotten, { tier: 3, updatedAt: NOW - 91 * DAY })
    db.prepare('INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)').run(
      idleL1,
      NOW - 200 * DAY,
      'tool',
    )
    db.prepare('INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)').run(
      idleL1,
      NOW - 20 * DAY,
      'tool',
    )

    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })

    assert.deepEqual(
      stats,
      makeStats({ tierChanges: 2, forgotten: 1, hitsPruned: 1, vacuumed: true }),
    )
    assert.deepEqual(stats.warnings, [])

    const demoted = db.prepare('SELECT tier, status FROM memories WHERE id = ?').get(idleL1)
    assert.equal(demoted?.tier, 2)
    assert.equal(demoted?.status, 'active')
    const archived = db.prepare('SELECT tier, status FROM memories WHERE id = ?').get(forgotten)
    assert.equal(archived?.tier, 3)
    assert.equal(archived?.status, 'archived')

    const retained = db
      .prepare('SELECT at FROM memory_hits WHERE memory_id = ? ORDER BY at')
      .all(idleL1)
    assert.deepEqual(
      retained.map((row) => Number(row.at)),
      [NOW - 20 * DAY],
      'only hits outside the retention window are pruned',
    )

    const actions = db
      .prepare('SELECT action FROM audit_log ORDER BY id')
      .all()
      .map((row) => String(row.action))
    assert.deepEqual(actions, ['l1-idle', 'forget'])

    const vacuumed = db.prepare("SELECT value FROM meta WHERE key = 'last_vacuum_at'").get()
    assert.equal(vacuumed?.value, String(NOW))
  })
})

test('runMechanical vacuums at most once per vacuumEveryDays', async () => {
  await withDreamDb(async (db) => {
    const first = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })
    assert.equal(first.vacuumed, true)

    const second = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW + DAY })
    assert.equal(second.vacuumed, false, 'a second run inside the window skips VACUUM')

    const third = await runMechanical(db, {
      tiers: TIERS,
      dream: DREAM,
      now: NOW + 7 * DAY,
    })
    assert.equal(third.vacuumed, true, 'the window re-opens after vacuumEveryDays')
    assert.equal(
      db.prepare("SELECT value FROM meta WHERE key = 'last_vacuum_at'").get()?.value,
      String(NOW + 7 * DAY),
    )
  })
})

test('runMechanical optimizes the FTS index without changing matches', async () => {
  await withDreamDb(async (db) => {
    makeMemory(db, 'solarized editor theme')
    const matches = (): number =>
      Number(
        db
          .prepare('SELECT COUNT(*) AS total FROM memories_fts WHERE memories_fts MATCH ?')
          .get('solarized')?.total,
      )
    assert.equal(matches(), 1)

    await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })

    assert.equal(matches(), 1, 'FTS optimize keeps the index consistent')
  })
})

test('runMechanical truncates the WAL with a second connection open', async () => {
  const dir = makeTempDir()
  const db = openDb(dir)
  const writer = openDb(dir)
  try {
    saveMemory(writer, { scope: 'global', kind: 'fact', l0: 'wal row', l1: 'wal details' })
    const walPath = join(dir, 'memory.db-wal')
    assert.ok(existsSync(walPath))
    assert.ok(statSync(walPath).size > 0, 'the second connection left frames in the WAL')

    // Keep VACUUM out of this run: it writes through the WAL again, and this
    // test observes the checkpoint the mechanical phase performs first.
    db.prepare("INSERT INTO meta (key, value) VALUES ('last_vacuum_at', ?)").run(String(NOW))
    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })

    assert.equal(stats.vacuumed, false)
    assert.equal(statSync(walPath).size, 0, 'the mechanical run checkpoints and truncates the WAL')
  } finally {
    writer.close()
    db.close()
  }
})

test('runMechanical reports a SCAN memories warning when a tier index is missing', async () => {
  await withDreamDb(async (db) => {
    db.exec('DROP INDEX idx_mem_scope_tier')

    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })

    assert.ok(
      stats.warnings.some((warning) => warning.includes('SCAN memories')),
      `expected a query-plan warning, got ${JSON.stringify(stats.warnings)}`,
    )
  })
})

test('the dream runner records a successful run and releases its lock', async () => {
  await withDreamDb(async (db, lockPath) => {
    const idle = makeMemory(db, 'runner idle l1')
    place(db, idle, { tier: 1, updatedAt: NOW - 8 * DAY })
    db.prepare('INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)').run(
      idle,
      NOW - 200 * DAY,
      'tool',
    )

    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => NOW,
    })
    const stats = await runner('manual')

    assert.equal(stats.ranAt, NOW)
    assert.equal(stats.tierChanges, 1)
    assert.equal(stats.hitsPruned, 1)

    const run = db
      .prepare('SELECT started_at, finished_at, trigger, stats, errors FROM dream_runs ORDER BY id')
      .get()
    assert.equal(Number(run?.started_at), NOW)
    assert.equal(Number(run?.finished_at), NOW)
    assert.equal(run?.trigger, 'manual')
    assert.deepEqual(JSON.parse(String(run?.stats)), stats)
    assert.equal(run?.errors, null)

    assert.equal(existsSync(lockPath), false, 'the lock file is removed after the run')
    const reacquired = await acquireFileLock(lockPath)
    await reacquired.release()
  })
})

test('the dream runner skips a busy lock without recording a run', async () => {
  await withDreamDb(async (db, lockPath) => {
    const runner = createDreamRunner({ db, lockPath, tiers: TIERS, dream: DREAM, now: () => NOW })
    const held = await acquireFileLock(lockPath, { now: () => NOW })

    await assert.rejects(runner('manual'), LockBusyError)
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS total FROM dream_runs').get()?.total), 0)

    await held.release()
    const stats = await runner('manual')
    assert.equal(stats.tierChanges, 0)
  })
})

test('a failing run records its error, releases the lock and can run again', async () => {
  await withDreamDb(async (db, lockPath) => {
    let failing = true
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => NOW,
      mechanical: async () => {
        if (failing) throw new Error('mechanical boom')
        return makeStats({ vacuumed: true })
      },
    })

    await assert.rejects(runner('daily'), /mechanical boom/)

    const failed = db
      .prepare('SELECT started_at, finished_at, trigger, stats, errors FROM dream_runs ORDER BY id')
      .get()
    assert.equal(Number(failed?.started_at), NOW)
    assert.equal(Number(failed?.finished_at), NOW)
    assert.equal(failed?.trigger, 'daily')
    assert.equal(failed?.stats, null)
    assert.match(String(failed?.errors), /mechanical boom/)

    assert.equal(existsSync(lockPath), false, 'a failed run still releases the lock')

    failing = false
    const stats = await runner('manual')
    assert.equal(stats.vacuumed, true)
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS total FROM dream_runs').get()?.total), 2)
  })
})

test('a long dream run heartbeats its lock so a competing process stays out', async () => {
  await withDreamDb(async (db, lockPath) => {
    const clock = new FakeClock(NOW)
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => clock.now,
      timer: clock.timer,
      heartbeatMs: 200,
      lock: { staleMs: 600 },
      mechanical: async () => {
        entered()
        await gate
        return makeStats()
      },
    })

    const run = runner('manual')
    await started

    // Simulate a run that outlived the lock's staleness window: without the
    // heartbeat the next acquire would treat the live lock as abandoned.
    ageLock(lockPath, 5)
    await clock.advance(200)
    await delay(50)

    assert.equal(readLockFile(lockPath).at, clock.now, 'the heartbeat refreshed the record')
    await assert.rejects(
      acquireFileLock(lockPath, { staleMs: 600 }),
      LockBusyError,
      'a heartbeating live run keeps its lock',
    )

    finish()
    await run
    assert.equal(existsSync(lockPath), false, 'release still removes the lock')
    assert.equal(clock.pending, 0, 'the heartbeat timer is stopped when the run ends')
  })
})

test('the heartbeat interval defaults to a third of the lock staleness', async () => {
  await withDreamDb(async (db, lockPath) => {
    const delays: number[] = []
    const timer: DreamTimer = {
      setTimeout: ((_callback: () => void, delay: number): unknown => {
        delays.push(delay)
        return 1
      }) as unknown as typeof setTimeout,
      clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
    }
    const runner = createDreamRunner({
      db,
      lockPath,
      tiers: TIERS,
      dream: DREAM,
      now: () => NOW,
      timer,
      lock: { staleMs: 9_000 },
      mechanical: async () => makeStats(),
    })

    await runner('manual')

    assert.deepEqual(delays, [3_000], 'the heartbeat runs three times per staleness window')
  })
})

test('the dream runner refuses to start over a fresh unfinished dream_runs row', async () => {
  await withDreamDb(async (db, lockPath) => {
    db.prepare('INSERT INTO dream_runs (started_at, trigger) VALUES (?, ?)').run(
      NOW - MINUTE,
      'daily',
    )
    const runner = createDreamRunner({ db, lockPath, tiers: TIERS, dream: DREAM, now: () => NOW })

    await assert.rejects(runner('manual'), DreamBusyError)
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) AS total FROM dream_runs').get()?.total),
      1,
      'a refused start writes no row',
    )
    assert.equal(existsSync(lockPath), false, 'the lock is released when the guard refuses')
  })
})

test('the dream runner ignores an unfinished row older than the lock staleness', async () => {
  await withDreamDb(async (db, lockPath) => {
    db.prepare('INSERT INTO dream_runs (started_at, trigger) VALUES (?, ?)').run(
      NOW - 11 * MINUTE,
      'daily',
    )
    const runner = createDreamRunner({ db, lockPath, tiers: TIERS, dream: DREAM, now: () => NOW })

    const stats = await runner('manual')

    assert.equal(stats.ranAt, NOW)
    const rows = db.prepare('SELECT started_at, finished_at FROM dream_runs ORDER BY id').all()
    assert.equal(rows.length, 2)
    assert.equal(rows[0].finished_at, null, 'the stale row is left untouched for observability')
    assert.equal(Number(rows[1].finished_at), NOW)
  })
})

test('runMechanical turns a failed VACUUM into a warning and keeps the run stats', async () => {
  await withDreamDb(async (db) => {
    const idle = makeMemory(db, 'vacuum failure l1')
    place(db, idle, { tier: 1, updatedAt: NOW - 8 * DAY })

    const exec = db.exec.bind(db)
    db.exec = (sql: string): void => {
      if (sql === 'VACUUM') throw new Error('vacuum is not available here')
      exec(sql)
    }

    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })

    assert.equal(stats.tierChanges, 1, 'the tier batch still committed')
    assert.equal(stats.vacuumed, false)
    assert.ok(
      stats.warnings.some((warning) => /vacuum/i.test(warning)),
      `expected a vacuum warning, got ${JSON.stringify(stats.warnings)}`,
    )
    assert.equal(
      db.prepare('SELECT tier FROM memories WHERE id = ?').get(idle)?.tier,
      2,
      'the run keeps its applied changes',
    )
    assert.equal(
      db.prepare("SELECT value FROM meta WHERE key = 'last_vacuum_at'").get(),
      undefined,
      'a failed vacuum does not advance the schedule',
    )
  })
})

test('a second database connection can write across a dream cycle without losing rows', async () => {
  const dir = makeTempDir()
  const db = openDb(dir)
  const writer = openDb(dir)
  try {
    const idle = makeMemory(db, 'second connection idle l1')
    place(db, idle, { tier: 1, updatedAt: NOW - 8 * DAY })
    const before = saveMemory(writer, {
      scope: 'global',
      kind: 'fact',
      l0: 'written before the dream',
      l1: 'the writer connection stays open during maintenance',
    })
    // Keep VACUUM out of this run: it writes through the WAL again.
    db.prepare("INSERT INTO meta (key, value) VALUES ('last_vacuum_at', ?)").run(String(NOW))

    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })
    assert.equal(stats.vacuumed, false)

    const after = saveMemory(writer, {
      scope: 'global',
      kind: 'fact',
      l0: 'written after the dream',
      l1: 'the writer is still usable after maintenance',
    })

    const ids = (connection: DatabaseSync): string[] =>
      connection
        .prepare('SELECT id FROM memories ORDER BY id')
        .all()
        .map((row) => String(row.id))
    assert.deepEqual(ids(db).sort(), [before, after, idle].sort(), 'no row was lost')
    assert.deepEqual(
      ids(writer).sort(),
      [before, after, idle].sort(),
      'the writer sees every row',
    )
    assert.equal(
      writer.prepare('SELECT tier FROM memories WHERE id = ?').get(idle)?.tier,
      2,
      'the writer connection observes the maintenance tier change',
    )
  } finally {
    writer.close()
    db.close()
  }
})

test('the scheduler runs daily at dailyAt and reschedules the next day', async () => {
  const clock = new FakeClock(new Date(2026, 0, 2, 3, 0, 0, 0).getTime())
  const triggers: string[] = []
  const reports: string[] = []
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      return makeStats({ ranAt: clock.now })
    },
    dailyAt: '04:00',
    idleMinutes: 100_000,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
    onRun: (_stats, trigger) => reports.push(trigger),
  })

  scheduler.start()
  await clock.advance(HOUR - 1_000)
  assert.deepEqual(triggers, [], 'nothing runs before dailyAt')

  await clock.advance(1_000)
  assert.deepEqual(triggers, ['daily'])
  assert.deepEqual(reports, ['daily'])
  assert.ok(clock.pending >= 1, 'the next daily run is already scheduled')

  await clock.advance(24 * HOUR)
  assert.deepEqual(triggers, ['daily', 'daily'], 'the daily run repeats the next day')

  scheduler.stop()
  assert.equal(clock.pending, 0, 'stop clears the scheduled timers')
})

test('the scheduler runs an idle dream once per activity period', async () => {
  const clock = new FakeClock(new Date(2026, 0, 2, 3, 0, 0, 0).getTime())
  const triggers: string[] = []
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      return makeStats()
    },
    dailyAt: '23:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
  })

  scheduler.start()
  await clock.advance(15 * MINUTE)
  assert.deepEqual(triggers, ['idle'])

  await clock.advance(15 * MINUTE)
  assert.deepEqual(triggers, ['idle'], 'idling further does not dream again')

  scheduler.notifyActivity()
  await clock.advance(15 * MINUTE)
  assert.deepEqual(triggers, ['idle', 'idle'], 'new activity re-arms the idle trigger')

  scheduler.stop()
})

test('idleMinutes 0 disables the idle trigger instead of firing immediately', async () => {
  const clock = new FakeClock(NOW)
  const triggers: string[] = []
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      return makeStats()
    },
    dailyAt: '23:00',
    idleMinutes: 0,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
  })

  scheduler.start()
  // No idle timer is armed (only the daily one), so time passing runs nothing.
  await clock.advance(2 * HOUR)
  assert.deepEqual(triggers, [], 'a zero idle window never runs a dream')

  // Activity must not re-arm an immediate run either.
  for (let index = 0; index < 3; index += 1) {
    scheduler.notifyActivity()
    await clock.advance(1_000)
  }
  assert.deepEqual(triggers, [], 'every activity would have fired with the old delay=0 bug')
  assert.equal(await scheduler.checkIdle(), false, 'checkIdle also treats 0 as disabled')
  scheduler.stop()
})

test('checkIdle reports whether the idle window elapsed', async () => {
  const clock = new FakeClock(NOW)
  const triggers: string[] = []
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      return makeStats()
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
  })

  await clock.advance(14 * MINUTE)
  assert.equal(await scheduler.checkIdle(), false)
  assert.deepEqual(triggers, [])

  await clock.advance(1 * MINUTE)
  assert.equal(await scheduler.checkIdle(), true)
  assert.deepEqual(triggers, ['idle'])
})

test('runNow runs a manual dream and returns its stats', async () => {
  const clock = new FakeClock(NOW)
  const triggers: string[] = []
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      return makeStats({ tierChanges: 2 })
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
  })

  const stats = await scheduler.runNow()

  assert.deepEqual(triggers, ['manual'])
  assert.equal(stats?.tierChanges, 2)
})

test('a disabled scheduler schedules nothing and runs nothing', async () => {
  const clock = new FakeClock(NOW)
  const triggers: string[] = []
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      return makeStats()
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: false,
    timer: clock.timer,
    now: () => clock.now,
  })

  scheduler.start()
  assert.equal(clock.pending, 0)
  await clock.advance(24 * HOUR)
  assert.equal(await scheduler.checkIdle(), false)
  assert.equal(await scheduler.runNow(), null)
  assert.deepEqual(triggers, [])
})

test('a concurrent scheduler run is skipped', async () => {
  const clock = new FakeClock(NOW)
  const triggers: string[] = []
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const scheduler = createDreamScheduler({
    run: async (trigger) => {
      triggers.push(trigger)
      await gate
      return makeStats()
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
  })

  const first = scheduler.runNow()
  assert.equal(await scheduler.runNow(), null, 'a second manual run is refused')

  release!()
  assert.ok(await first)
  assert.deepEqual(triggers, ['manual'])
})

test('isRunning reports an in-flight run, including one that refuses a concurrent call', async () => {
  const clock = new FakeClock(NOW)
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const scheduler = createDreamScheduler({
    run: async () => {
      await gate
      return makeStats()
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
  })

  assert.equal(scheduler.isRunning(), false)
  const first = scheduler.runNow()
  assert.equal(scheduler.isRunning(), true)
  assert.equal(await scheduler.runNow(), null, 'a concurrent call is refused while running')
  release!()
  assert.ok(await first)
  assert.equal(scheduler.isRunning(), false)

  // A disabled scheduler never has a run in flight.
  const disabled = createDreamScheduler({
    run: async () => makeStats(),
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: false,
    timer: clock.timer,
    now: () => clock.now,
  })
  assert.equal(await disabled.runNow(), null)
  assert.equal(disabled.isRunning(), false)
})

test('a run refused by the dream_runs guard is skipped with a warning', async () => {
  const clock = new FakeClock(NOW)
  const warnings: string[] = []
  const scheduler = createDreamScheduler({
    run: async () => {
      throw new DreamBusyError(1, NOW)
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
    logger: { warn: (message) => warnings.push(message) },
  })

  assert.equal(await scheduler.runNow(), null)
  assert.match(warnings.join('\n'), /still in progress/i)
})

test('a lock-busy scheduler run is skipped with a warning', async () => {
  const clock = new FakeClock(NOW)
  const dir = makeTempDir()
  const warnings: string[] = []
  const scheduler = createDreamScheduler({
    run: async () => {
      throw new LockBusyError(join(dir, 'memory.lock'))
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
    logger: { warn: (message) => warnings.push(message) },
  })

  assert.equal(await scheduler.runNow(), null)
  assert.match(warnings.join('\n'), /lock/i)
})

test('a failing scheduler run is reported but does not poison later runs', async () => {
  const clock = new FakeClock(NOW)
  const warnings: string[] = []
  let failing = true
  const scheduler = createDreamScheduler({
    run: async () => {
      if (failing) throw new Error('dream exploded')
      return makeStats()
    },
    dailyAt: '04:00',
    idleMinutes: 15,
    enabled: true,
    timer: clock.timer,
    now: () => clock.now,
    logger: { warn: (message) => warnings.push(message) },
  })

  assert.equal(await scheduler.runNow(), null)
  assert.match(warnings.join('\n'), /dream exploded/)

  failing = false
  assert.ok(await scheduler.runNow())
})

test('runMechanical records why each role changed, not just how many', async () => {
  await withDreamDb(async (db) => {
    // A decaying core row with no project key, idle past the decay window: it
    // must demote, and the stats must say which rule did it.
    const idle = makeMemory(db, 'idle core memory')
    db.prepare(
      `UPDATE memories SET role='core', pinned=1, pin_mode='decaying', last_used_at=?
        WHERE id=?`,
    ).run(NOW - 40 * DAY, idle)

    // A broad row with real recent use: it must promote, and that reason must
    // appear too.
    const used = makeMemory(db, 'recently used memory')
    db.prepare(
      `UPDATE memories SET role='broad', project_key='e:/repo', last_used_at=? WHERE id=?`,
    ).run(NOW - DAY, used)
    for (let index = 0; index < 3; index += 1) {
      db.prepare("INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, 'tool')").run(
        used,
        NOW - MINUTE * (index + 1),
      )
    }

    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })

    assert.equal(stats.roleChanges, 2, 'both transitions applied')
    assert.equal(stats.roleChangeDetails.length, 2, 'each transition is explained')
    const byId = new Map(stats.roleChangeDetails.map((entry) => [entry.id, entry]))
    assert.equal(byId.get(used)?.reason, 'promote-hits')
    assert.equal(byId.get(used)?.from, 'broad')
    assert.equal(byId.get(used)?.to, 'project')
    assert.equal(byId.get(idle)?.reason, 'core-idle')
    assert.equal(byId.get(idle)?.from, 'core')
    assert.equal(byId.get(idle)?.to, 'broad', 'a keyless core row demotes to broad')
    assert.equal(stats.roleChangeDetailsTruncated, 0)
  })
})

test('the stored role-change details survive the round trip into dream history', async () => {
  await withDreamDb(async (db) => {
    const row = makeMemory(db, 'stored detail row')
    db.prepare(
      `UPDATE memories SET role='core', pinned=1, pin_mode='permanent', core_until=?
        WHERE id=?`,
    ).run(NOW - DAY, row)

    const stats = await runMechanical(db, { tiers: TIERS, dream: DREAM, now: NOW })
    assert.equal(stats.roleChangeDetails.length, 1)

    // `runMechanical` returns the stats the scheduler persists verbatim, so the
    // contract to protect is that the details survive JSON serialisation.
    const parsed = JSON.parse(JSON.stringify(stats)) as {
      roleChangeDetails?: Array<{ id: string; reason: string }>
      roleChangeDetailsTruncated?: number
    }
    assert.equal(parsed.roleChangeDetails?.length, 1, 'the detail is persisted, not recomputed')
    assert.equal(parsed.roleChangeDetails?.[0]?.id, row)
    assert.equal(parsed.roleChangeDetails?.[0]?.reason, 'core-expired')
    assert.equal(parsed.roleChangeDetailsTruncated, 0)
  })
})
