/**
 * Dream scheduling (design §12.1): the daily run, the idle run and the manual
 * run, plus the single-run bookkeeping that wraps every trigger.
 *
 * The scheduler owns three concerns:
 *
 * - **Daily**: a `setTimeout` armed for the next local `dailyAt`; after a run it
 *   re-arms for the following day. Delays are clamped to Node's maximum timer
 *   delay, so a clock jump or a very distant target cannot overflow the timer.
 * - **Idle**: activity is reported through {@link DreamScheduler.notifyActivity};
 *   one timer is armed for `idleMinutes` after the last activity. The idle run
 *   happens once per activity period — idling further does not dream again until
 *   the user comes back.
 * - **Manual**: {@link DreamScheduler.runNow} for the `/memory dream` command and
 *   a future UI button.
 *
 * Every trigger funnels through one `execute`, which refuses to start while a
 * run is already in flight and never throws: a lock held by another process, a
 * provider failure or a database error becomes one warning, so the schedule
 * keeps its future timers.
 *
 * {@link createDreamRunner} is the production `run` implementation. It takes the
 * cross-process file lock, writes a `dream_runs` row *before* touching the
 * database (trigger, start time), runs the mechanical phase, then records the
 * report or the error and releases the lock. A busy lock throws
 * {@link LockBusyError} without writing a row: skipping is not a run.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { TierConfig } from '../tiers.ts'
import { LockBusyError, acquireFileLock, type AcquireFileLockOptions } from '../util/lock.ts'
import { nowMs } from '../util/time.ts'
import { runMechanical, type DreamMechConfig, type DreamStats } from './mechanical.ts'

/** Why a dream run was started. */
export type DreamTrigger = 'manual' | 'daily' | 'idle'

/** Largest delay Node schedules without overflowing its timer arithmetic. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Milliseconds in one minute; `idleMinutes` is configured in minutes. */
const MINUTE_MS = 60_000

/** Timer primitives the scheduler uses; injectable for deterministic tests. */
export interface DreamTimer {
  setTimeout: typeof setTimeout
  clearTimeout: typeof clearTimeout
}

/** Everything the scheduler reads. */
export interface DreamSchedulerDeps {
  /** Runs one dream and returns its report. */
  run(trigger: DreamTrigger): Promise<DreamStats>
  /** Cross-process lock path; the production runner uses it. */
  lockPath: string
  /** Local `HH:MM` of the daily run. */
  dailyAt: string
  /** Minutes of inactivity that trigger an idle run. */
  idleMinutes: number
  /** `dream.enabled`; `false` makes the scheduler inert. */
  enabled: boolean
  /** Timer primitives; defaults to the global timers. */
  timer?: DreamTimer
  /** Clock override for tests; defaults to `Date.now`. */
  now?: () => number
  /** Warning sink; defaults to silence. */
  logger?: { warn(msg: string): void }
  /** Observer called after every completed run. */
  onRun?: (stats: DreamStats, trigger: string) => void
}

/** Public surface of one dream scheduler. */
export interface DreamScheduler {
  /** Arm the daily and idle timers; repeated calls are no-ops. */
  start(): void
  /** Clear every armed timer; safe to call more than once. */
  stop(): void
  /** Report user activity, postponing the idle trigger. */
  notifyActivity(at?: number): void
  /** Run an idle dream when the window has elapsed; reports whether it ran. */
  checkIdle(): Promise<boolean>
  /** Run a dream immediately and report its result. */
  runNow(): Promise<DreamStats | null>
}

/**
 * Next local occurrence of `dailyAt` strictly after `now`.
 *
 * A malformed or out-of-range value resolves to `undefined` instead of a guess:
 * the scheduler then warns once and stops scheduling daily runs rather than
 * silently moving maintenance to another hour.
 *
 * @param now Event time in epoch milliseconds.
 * @param dailyAt Local time as `HH:MM`.
 * @returns The target epoch time, or `undefined` when `dailyAt` is invalid.
 */
function nextDailyTime(now: number, dailyAt: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(dailyAt.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return undefined

  const current = new Date(now)
  const target = new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate(),
    hours,
    minutes,
    0,
    0,
  )
  if (target.getTime() <= now) target.setDate(target.getDate() + 1)
  return target.getTime()
}

/**
 * Create the dream scheduler.
 *
 * The scheduler is inert until {@link DreamScheduler.start} is called; a
 * disabled scheduler stays inert even then. `lastActivity` starts at creation
 * time, so an idle run can fire even before the first `notifyActivity`.
 *
 * @param deps Runner, configuration, timers and clock.
 * @returns The scheduler.
 */
export function createDreamScheduler(deps: DreamSchedulerDeps): DreamScheduler {
  const timer: DreamTimer = deps.timer ?? { setTimeout, clearTimeout }
  const clock = deps.now ?? nowMs
  const idleMs = Math.max(0, (Number.isFinite(deps.idleMinutes) ? deps.idleMinutes : 0) * MINUTE_MS)

  let started = false
  let running = false
  let lastActivity = clock()
  let idleDone = false
  let dailyTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * Log one warning without ever throwing: the logger must not become the
   * failure it reports.
   *
   * @param message Credential-free description.
   * @param error Underlying failure, when there is one.
   */
  function warn(message: string, error?: unknown): void {
    const detail =
      error === undefined ? '' : `: ${error instanceof Error ? error.message : String(error)}`
    try {
      deps.logger?.warn?.(`${message}${detail}`)
    } catch {
      // Logging is best-effort.
    }
  }

  /**
   * Run one dream, serialized against itself and converted to a nullable result.
   *
   * @param trigger Why the run started.
   * @returns The report, or `null` when the run was disabled, refused or failed.
   */
  async function execute(trigger: DreamTrigger): Promise<DreamStats | null> {
    if (!deps.enabled) return null
    if (running) {
      warn(`dream (${trigger}) skipped: a run is already in progress`)
      return null
    }
    running = true
    try {
      const stats = await deps.run(trigger)
      if (trigger === 'idle') {
        idleDone = true
        // Treat the idle run as activity so a second idle window starts from now.
        lastActivity = clock()
      }
      try {
        deps.onRun?.(stats, trigger)
      } catch (error) {
        warn(`dream (${trigger}) report observer failed`, error)
      }
      return stats
    } catch (error) {
      if (error instanceof LockBusyError) {
        warn(`dream (${trigger}) skipped: another process holds the lock`, error)
      } else {
        warn(`dream (${trigger}) failed`, error)
      }
      return null
    } finally {
      running = false
    }
  }

  /**
   * Arm the next daily run, replacing any pending one.
   */
  function scheduleDaily(): void {
    if (!started || !deps.enabled) return
    if (dailyTimer !== null) {
      timer.clearTimeout(dailyTimer)
      dailyTimer = null
    }
    const now = clock()
    const target = nextDailyTime(now, deps.dailyAt)
    if (target === undefined) {
      warn(`dream daily schedule disabled: invalid dailyAt "${deps.dailyAt}"`)
      return
    }
    const delay = Math.max(0, target - now)
    const wait = Math.min(delay, MAX_TIMER_DELAY_MS)
    dailyTimer = timer.setTimeout(() => {
      dailyTimer = null
      if (wait < delay) {
        // The target was beyond the maximum timer delay; re-arm instead of
        // firing a day early.
        scheduleDaily()
        return
      }
      void execute('daily').finally(() => scheduleDaily())
    }, wait)
  }

  /**
   * Arm the idle timer for the current activity period, replacing any pending
   * one. Once an idle run has fired for this period, nothing is armed until the
   * next activity.
   */
  function scheduleIdle(): void {
    if (!started || !deps.enabled || idleDone) return
    if (idleTimer !== null) {
      timer.clearTimeout(idleTimer)
      idleTimer = null
    }
    const delay = Math.max(0, lastActivity + idleMs - clock())
    idleTimer = timer.setTimeout(() => {
      idleTimer = null
      if (!started || !deps.enabled) return
      if (clock() - lastActivity < idleMs) {
        // A clamped wait fired before the window closed; arm the remainder.
        scheduleIdle()
        return
      }
      void checkIdle()
    }, Math.min(delay, MAX_TIMER_DELAY_MS))
  }

  /**
   * Run an idle dream when the idle window has elapsed.
   *
   * @returns `true` when an idle run actually completed.
   */
  async function checkIdle(): Promise<boolean> {
    if (!deps.enabled || running || idleDone) return false
    if (clock() - lastActivity < idleMs) return false
    return (await execute('idle')) !== null
  }

  return {
    start(): void {
      if (started) return
      started = true
      if (!deps.enabled) return
      scheduleDaily()
      scheduleIdle()
    },

    stop(): void {
      started = false
      if (dailyTimer !== null) {
        timer.clearTimeout(dailyTimer)
        dailyTimer = null
      }
      if (idleTimer !== null) {
        timer.clearTimeout(idleTimer)
        idleTimer = null
      }
    },

    notifyActivity(at?: number): void {
      lastActivity = typeof at === 'number' && Number.isFinite(at) ? at : clock()
      idleDone = false
      scheduleIdle()
    },

    checkIdle,

    async runNow(): Promise<DreamStats | null> {
      return execute('manual')
    },
  }
}

/** Everything the production dream runner reads. */
export interface DreamRunnerDeps {
  /** Open memory database. */
  db: DatabaseSync
  /** Cross-process lock path, normally `<dataDir>/memory.lock`. */
  lockPath: string
  /** Resolved tier thresholds. */
  tiers: TierConfig
  /** Mechanical maintenance limits. */
  dream: DreamMechConfig
  /** Clock override for tests; defaults to `Date.now`. */
  now?: () => number
  /** Warning sink; the scheduler reports its own, this is for direct callers. */
  logger?: { warn(msg: string): void }
  /** Mechanical phase override (tests and the future semantic pipeline). */
  mechanical?: typeof runMechanical
  /** Lock staleness override, mainly for tests. */
  lock?: Pick<AcquireFileLockOptions, 'staleMs'>
}

/**
 * Build the `run` function a scheduler calls.
 *
 * The returned function acquires the lock first, so a busy lock throws
 * {@link LockBusyError} and writes no `dream_runs` row. On success it records
 * `finished_at` and the serialized report; on failure it records `finished_at`
 * and the error message, then rethrows. The lock is released in every path.
 *
 * @param deps Database, lock path, configuration and optional overrides.
 * @returns A function that runs one dream for a trigger.
 */
export function createDreamRunner(
  deps: DreamRunnerDeps,
): (trigger: DreamTrigger) => Promise<DreamStats> {
  const clock = deps.now ?? nowMs

  return async (trigger: DreamTrigger): Promise<DreamStats> => {
    const lock = await acquireFileLock(deps.lockPath, {
      now: clock,
      ...(deps.lock?.staleMs === undefined ? {} : { staleMs: deps.lock.staleMs }),
    })
    const startedAt = clock()
    let runId: number | undefined
    try {
      const inserted = deps.db
        .prepare('INSERT INTO dream_runs (started_at, trigger) VALUES (?, ?)')
        .run(startedAt, trigger)
      runId = Number(inserted.lastInsertRowid)

      const mechanical = deps.mechanical ?? runMechanical
      const stats = await mechanical(deps.db, {
        tiers: deps.tiers,
        dream: deps.dream,
        now: startedAt,
      })
      deps.db
        .prepare('UPDATE dream_runs SET finished_at = ?, stats = ? WHERE id = ?')
        .run(clock(), JSON.stringify(stats), runId)
      return stats
    } catch (error) {
      if (runId !== undefined) {
        try {
          const message = error instanceof Error ? error.message : String(error)
          deps.db
            .prepare('UPDATE dream_runs SET finished_at = ?, errors = ? WHERE id = ?')
            .run(clock(), JSON.stringify({ message }), runId)
        } catch {
          // The database may itself be the failure; keep the original error.
        }
      }
      throw error
    } finally {
      await lock.release().catch((error: unknown) => {
        deps.logger?.warn?.(
          `dream lock release failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }
  }
}
