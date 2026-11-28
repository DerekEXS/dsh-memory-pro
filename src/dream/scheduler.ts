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
 * cross-process file lock, refreshes its mtime on a heartbeat while it works (so
 * a run that lasts longer than the staleness window is never mistaken for a
 * dead one), writes a `dream_runs` row *before* touching the database (trigger,
 * start time), runs the mechanical phase and then the optional semantic phase,
 * then records the report or the error and releases the lock. A semantic-phase
 * failure is a warning on an otherwise successful run; the mechanical phase
 * keeps its own all-or-nothing error handling. Two independent guards keep two
 * processes from dreaming at once: a busy lock reports {@link LockBusyError},
 * and a fresh unfinished `dream_runs` row — the case where the lock was wrongly
 * reclaimed from a live run — reports {@link DreamBusyError}. An unfinished row
 * older than the staleness window is a crashed run and is ignored. Neither
 * refusal writes a row: skipping is not a run.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { TierConfig } from '../tiers.ts'
import type { ColdVectorIndex } from '../retrieval/cold-index.ts'
import {
  DEFAULT_LOCK_STALE_MS,
  LockBusyError,
  acquireFileLock,
  type AcquireFileLockOptions,
} from '../util/lock.ts'
import { nowMs } from '../util/time.ts'
import { runMechanical, type DreamMechConfig, type DreamStats, type MechanicalConfig } from './mechanical.ts'
import type { SemanticStats } from './semantic.ts'

/** Why a dream run was started. */
export type DreamTrigger = 'manual' | 'daily' | 'idle'

/**
 * Thrown when an unfinished `dream_runs` row says another run is still working.
 *
 * The file lock is the first guard; this row is the second. It only matters when
 * the lock was reclaimed from a live owner (a long run whose heartbeat failed,
 * or a copy of the database whose lock file was deleted): the run itself is
 * already recorded, so starting another would double the maintenance work.
 */
export class DreamBusyError extends Error {
  constructor(runId: number, startedAt: number) {
    super(
      `another dream run is still in progress (dream_runs.id=${runId}, started_at=${startedAt})`,
    )
    this.name = 'DreamBusyError'
  }
}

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
  /**
   * Observer called after every completed run. Test-only: the plugin wires no
   * observer and reads the persisted `dream_runs` row instead.
   */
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
  /** Whether a run is in flight; the UI uses it to report a busy manual run. */
  isRunning(): boolean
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
  // `dream.idleMinutes: 0` disables the idle trigger (documented); it must not
  // mean "fire immediately on every activity", which is what `delay = 0` did.
  const idleDisabled = idleMs <= 0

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
      } else if (error instanceof DreamBusyError) {
        warn(`dream (${trigger}) skipped: another run is still in progress`, error)
      } else {
        warn(`dream (${trigger}) failed`, error)
      }
      return null
    } finally {
      running = false
    }
  }

  /**
   * Arm one timer without letting a broken host timer escape into the caller.
   *
   * The scheduler runs inside `agent/pre-step`, so a throwing timer service must
   * cost one warning and nothing else: a failed pre-step would fail a user turn.
   *
   * @param callback Timer callback.
   * @param delay Delay in milliseconds.
   * @returns The handle, or `null` when the timer service threw.
   */
  function armTimer(callback: () => void, delay: number): ReturnType<typeof setTimeout> | null {
    try {
      return timer.setTimeout(callback, delay)
    } catch (error) {
      warn('dream schedule could not arm a timer', error)
      return null
    }
  }

  /**
   * Clear one timer without letting a broken host timer escape.
   *
   * @param handle Handle returned by {@link armTimer}.
   */
  function clearTimer(handle: ReturnType<typeof setTimeout>): void {
    try {
      timer.clearTimeout(handle)
    } catch (error) {
      warn('dream schedule could not clear a timer', error)
    }
  }

  /**
   * Arm the next daily run, replacing any pending one.
   */
  function scheduleDaily(): void {
    if (!started || !deps.enabled) return
    if (dailyTimer !== null) {
      clearTimer(dailyTimer)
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
    dailyTimer = armTimer(() => {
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
    if (!started || !deps.enabled || idleDone || idleDisabled) return
    if (idleTimer !== null) {
      clearTimer(idleTimer)
      idleTimer = null
    }
    const delay = Math.max(0, lastActivity + idleMs - clock())
    idleTimer = armTimer(() => {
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
    if (!deps.enabled || running || idleDone || idleDisabled) return false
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
        clearTimer(dailyTimer)
        dailyTimer = null
      }
      if (idleTimer !== null) {
        clearTimer(idleTimer)
        idleTimer = null
      }
    },

    notifyActivity(at?: number): void {
      // Called from the `agent/pre-step` waterfall: never throw, whatever the
      // host timer (or an injected clock) does.
      try {
        lastActivity = typeof at === 'number' && Number.isFinite(at) ? at : clock()
        idleDone = false
        scheduleIdle()
      } catch (error) {
        warn('dream activity tracking failed', error)
      }
    },

    checkIdle,

    isRunning(): boolean {
      return running
    },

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
  /**
   * Optional cold vector mirror (Task 19/M8) refreshed by the mechanical phase;
   * omitted when `retrieval.cold.enabled` is off. Its failures are warnings on
   * the run, never a failed dream.
   */
  coldIndex?: ColdVectorIndex
  /** Current embedding signature for the cold mirror, read at run time. */
  coldSignature?: () => string | null
  /** Most L3 rows one cold sync mirrors. */
  coldLimit?: number
  /**
   * Semantic (LLM) phase, run after the mechanical phase inside the same lock,
   * heartbeat and `dream_runs` row (T12). The signal is cancelled when the
   * heartbeat sees the lock reclaimed by another process, so a run that lost
   * the lock stops spending model calls; a thrown failure is recorded as a
   * warning and does not fail the run.
   */
  semantic?: (signal: AbortSignal) => Promise<SemanticStats>
  /** Lock staleness override, mainly for tests. */
  lock?: Pick<AcquireFileLockOptions, 'staleMs'>
  /** Timer primitives for the lock heartbeat; defaults to the global timers. */
  timer?: DreamTimer
  /** External cancellation used by plugin unload to stop a running dream. */
  signal?: AbortSignal
  /**
   * Lock heartbeat interval; defaults to a third of the lock staleness (about
   * 200 s for the ten-minute default), comfortably inside the window a
   * competing acquirer measures.
   */
  heartbeatMs?: number
}

/**
 * Build the `run` function a scheduler calls.
 *
 * The returned function acquires the lock and starts a heartbeat that keeps the
 * lock's mtime fresh while the mechanical phase works, so a run longer than the
 * staleness window is not mistaken for a crashed one. It then re-checks the
 * second guard: a fresh unfinished `dream_runs` row means another run is still
 * working, and {@link DreamBusyError} is thrown without writing a row. On
 * success it records `finished_at` and the serialized report; on failure it
 * records `finished_at` and the error message, then rethrows. The heartbeat is
 * stopped and the lock released in every path.
 *
 * @param deps Database, lock path, configuration and optional overrides.
 * @returns A function that runs one dream for a trigger.
 */
export function createDreamRunner(
  deps: DreamRunnerDeps,
): (trigger: DreamTrigger) => Promise<DreamStats> {
  const clock = deps.now ?? nowMs
  const timer: DreamTimer = deps.timer ?? { setTimeout, clearTimeout }
  const staleMs =
    typeof deps.lock?.staleMs === 'number' &&
    Number.isFinite(deps.lock.staleMs) &&
    deps.lock.staleMs >= 0
      ? deps.lock.staleMs
      : DEFAULT_LOCK_STALE_MS
  const requestedHeartbeat =
    typeof deps.heartbeatMs === 'number' &&
    Number.isFinite(deps.heartbeatMs) &&
    deps.heartbeatMs > 0
      ? deps.heartbeatMs
      : staleMs / 3
  const heartbeatMs = Math.max(1, Math.floor(requestedHeartbeat))

  /**
   * Log one warning without ever throwing.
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

  /** Whether an external cancellation signal has fired. */
  function signalAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true
  }

  /**
   * Read the newest unfinished `dream_runs` row.
   *
   * @returns The row's id and start time, or `undefined` when every run finished.
   */
  function unfinishedRun(): { id: number; startedAt: number } | undefined {
    const row = deps.db
      .prepare(
        'SELECT id, started_at FROM dream_runs WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1',
      )
      .get()
    if (row === undefined) return undefined
    return { id: Number(row.id), startedAt: Number(row.started_at) }
  }

  return async (trigger: DreamTrigger): Promise<DreamStats> => {
    if (deps.signal?.aborted === true) throw new Error('dream aborted')
    const lock = await acquireFileLock(deps.lockPath, {
      now: clock,
      ...(deps.lock?.staleMs === undefined ? {} : { staleMs: deps.lock.staleMs }),
    })

    let heartbeat: ReturnType<typeof setTimeout> | null = null
    let beating: Promise<void> | null = null
    let stopped = false
    let warnedLost = false

    // Cancellation source for the semantic phase. A lock reclaimed by another
    // process means this run no longer owns the store: the heartbeat aborts it
    // so no further model calls or writes are spent on a run that lost.
    const controller = new AbortController()
    const abortFromExternal = (): void => controller.abort()
    if (signalAborted(deps.signal)) controller.abort()
    else deps.signal?.addEventListener('abort', abortFromExternal, { once: true })

    /**
     * Stop the heartbeat and wait for an in-flight refresh.
     *
     * Waiting matters: a refresh that lands after the release would recreate
     * the lock file we just removed.
     */
    async function stopHeartbeat(): Promise<void> {
      stopped = true
      if (heartbeat !== null) {
        try {
          timer.clearTimeout(heartbeat)
        } catch (error) {
          warn('dream lock heartbeat could not be cleared', error)
        }
        heartbeat = null
      }
      if (beating !== null) await beating.catch(() => undefined)
    }

    /** Arm the next heartbeat, tolerating a throwing host timer. */
    function armHeartbeat(): void {
      if (stopped) return
      try {
        heartbeat = timer.setTimeout(() => {
          void beat()
        }, heartbeatMs)
      } catch (error) {
        warn('dream lock heartbeat could not be scheduled', error)
      }
    }

    /**
     * Refresh the lock record once and re-arm.
     *
     * A lost lock is reported once: the run may still finish, but its result
     * will be recorded by whichever process now owns the lock, so the log is the
     * only trace of the collision.
     */
    async function beat(): Promise<void> {
      if (stopped) return
      const current = (async () => {
        try {
          const owned = await lock.refresh()
          if (!owned && !warnedLost) {
            warnedLost = true
            warn('dream lock was reclaimed while the run was in progress')
            controller.abort()
          }
        } catch (error) {
          warn('dream lock heartbeat failed', error)
        }
      })()
      beating = current
      void current.finally(() => {
        if (beating === current) beating = null
        armHeartbeat()
      })
    }

    armHeartbeat()
    const startedAt = clock()
    let runId: number | undefined
    try {
      const running = unfinishedRun()
      if (running !== undefined) {
        // A row inside the staleness window is the lock's second guard: the run
        // it records may still be working even though we got the lock.
        if (running.startedAt > clock() - staleMs) {
          throw new DreamBusyError(running.id, running.startedAt)
        }
        // Older: the owner crashed or its heartbeat died. Leave the row for
        // observability instead of rewriting a run that may yet report itself.
        warn(
          `dream run ${running.id} started at ${running.startedAt} never finished; ignoring the stale row`,
        )
      }

      const inserted = deps.db
        .prepare('INSERT INTO dream_runs (started_at, trigger) VALUES (?, ?)')
        .run(startedAt, trigger)
      runId = Number(inserted.lastInsertRowid)

      const mechanical = deps.mechanical ?? runMechanical
      const mechanicalConfig: MechanicalConfig = {
        tiers: deps.tiers,
        dream: deps.dream,
        now: startedAt,
        ...(deps.coldIndex === undefined ? {} : { coldIndex: deps.coldIndex }),
        ...(deps.coldSignature === undefined ? {} : { coldSignature: deps.coldSignature }),
        ...(deps.coldLimit === undefined ? {} : { coldLimit: deps.coldLimit }),
      }
      const mechanicalStats = await mechanical(deps.db, mechanicalConfig)
      if (controller.signal.aborted) throw new Error('dream aborted')
      // The semantic phase shares the lock, the heartbeat and this row. Its
      // failure is a warning, not a failed dream: the mechanical work already
      // committed and the report must still be written.
      let stats: DreamStats = mechanicalStats
      const semantic = deps.semantic
      if (semantic !== undefined) {
        try {
          stats = { ...mechanicalStats, semantic: await semantic(controller.signal) }
        } catch (error) {
          warn('dream semantic phase failed', error)
          const message = error instanceof Error ? error.message : String(error)
          stats = {
            ...mechanicalStats,
            warnings: [...mechanicalStats.warnings, `semantic phase failed: ${message}`],
          }
        }
      }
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
      deps.signal?.removeEventListener('abort', abortFromExternal)
      await stopHeartbeat()
      await lock.release().catch((error: unknown) => {
        deps.logger?.warn?.(
          `dream lock release failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }
  }
}
