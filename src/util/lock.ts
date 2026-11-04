/**
 * Exclusive cross-process file lock (design §19.1-8, §12.2).
 *
 * The memory database is shared by every DSH process that uses the same
 * `dataDir`, so background maintenance must be single-writer across processes,
 * not just inside one JavaScript runtime. The lock is a file created with
 * `O_EXCL` (`wx`) next to the database: creating it is atomic, so exactly one
 * process wins.
 *
 * A crashed owner must not block maintenance forever, so an existing lock is
 * reclaimed when either:
 *
 * - its file mtime is older than `staleMs` (default ten minutes) — a dream run
 *   updates nothing while it runs, so a very long run is indistinguishable from
 *   a dead one and is intentionally reclaimable; or
 * - the `pid` recorded in the file no longer exists.
 *
 * Reclamation is a best-effort delete followed by one retry: two processes may
 * both decide a lock is stale, and the retry's exclusive create decides which
 * one actually acquires it. Every other case reports {@link LockBusyError};
 * callers treat that as "another dream run is in progress" and skip.
 *
 * Release is idempotent and owner-checked: only the holder of the token written
 * at acquisition removes the file, so a lock reclaimed by another process is
 * never deleted by its previous owner.
 */
import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { nowMs } from './time.ts'

/** The default age after which an existing lock file is considered abandoned. */
export const DEFAULT_LOCK_STALE_MS = 10 * 60_000

/** Thrown when another process currently holds the lock. */
export class LockBusyError extends Error {
  constructor(lockPath: string) {
    super(`memory maintenance lock is held by another process: ${lockPath}`)
    this.name = 'LockBusyError'
  }
}

/** One acquired lock; call {@link FileLock.release} when the work is done. */
export interface FileLock {
  release(): Promise<void>
}

/** Options for {@link acquireFileLock}. */
export interface AcquireFileLockOptions {
  /** Age after which an existing lock is reclaimed; defaults to ten minutes. */
  staleMs?: number
  /**
   * Clock used for the `at` field of the lock record; defaults to {@link nowMs}.
   * mtime staleness always uses the real wall clock because that is the clock
   * the filesystem stamped the file with.
   */
  now?: () => number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a process id still exists, tolerating platforms that report EPERM for
 * a live process owned by someone else.
 *
 * @param pid Process id read from the lock file.
 * @returns `true` when the pid may still be running.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but cannot be signalled; anything else
    // (notably ESRCH) means it is gone.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Decide whether the lock file at `lockPath` may be reclaimed.
 *
 * @param lockPath Lock file path.
 * @param staleMs Age threshold in milliseconds.
 * @returns `true` when the lock is abandoned, `false` while a live owner keeps it.
 * @throws {Error} when the file cannot be inspected for a reason other than absence.
 */
async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  let mtimeMs: number
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
  if (Date.now() - mtimeMs > staleMs) return true

  let pid: number | undefined
  try {
    const parsed: unknown = JSON.parse(await readFile(lockPath, 'utf8'))
    if (
      isRecord(parsed) &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      pid = parsed.pid
    }
  } catch {
    // Missing, unreadable or malformed content identifies no live owner.
    return true
  }
  if (pid === undefined) return true
  return !isProcessAlive(pid)
}

/**
 * Delete the lock only when this holder still owns it.
 *
 * @param lockPath Lock file path.
 * @param token Token written at acquisition.
 */
async function releaseOwned(lockPath: string, token: string): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(lockPath, 'utf8'))
  } catch (error) {
    // Already gone (or replaced by unreadable content): nothing to release.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    return
  }
  if (!isRecord(parsed) || parsed.token !== token) return
  try {
    await unlink(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Acquire the exclusive maintenance lock.
 *
 * @param lockPath Lock file path; its directory must exist.
 * @param opts Staleness threshold and lock-record clock.
 * @returns The acquired lock, whose `release` is idempotent.
 * @throws {LockBusyError} when a live owner holds the lock.
 */
export async function acquireFileLock(
  lockPath: string,
  opts: AcquireFileLockOptions = {},
): Promise<FileLock> {
  const staleMs =
    typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs >= 0
      ? opts.staleMs
      : DEFAULT_LOCK_STALE_MS
  const at = (opts.now ?? nowMs)()
  const token = randomUUID()
  const body = JSON.stringify({ pid: process.pid, at, token })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockPath, body, { flag: 'wx' })
      return { release: () => releaseOwned(lockPath, token) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!(await isStale(lockPath, staleMs))) throw new LockBusyError(lockPath)
      try {
        await unlink(lockPath)
      } catch (unlinkError) {
        // Another process may have reclaimed it first; the retry decides.
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError
      }
    }
  }

  throw new LockBusyError(lockPath)
}
