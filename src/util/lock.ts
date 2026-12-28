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
 * - its file mtime is older than `staleMs` (default ten minutes); a live holder
 *   refreshes that mtime through {@link FileLock.refresh} while it works (the
 *   dream runner's heartbeat), so mtime age means the owner stopped answering,
 *   not merely that the run is slow; or
 * - the `pid` recorded in the file no longer exists.
 *
 * Reclamation is a best-effort delete followed by one retry: two processes may
 * both decide a lock is stale, and the retry's exclusive create decides which
 * one actually acquires it. Every other case reports {@link LockBusyError};
 * callers treat that as "another dream run is in progress" and skip.
 *
 * Release is idempotent and owner-atomic. After reading and matching the token,
 * the holder renames the lock file to a unique claim name: renaming a path is
 * atomic, so a lock that another process reclaimed in the meantime is moved to
 * the claim and then put back (via a hard link) instead of being deleted. Only a
 * claim whose content still carries the holder's token is removed, so a previous
 * owner can never delete a newer owner's lock. Refresh is owner-token checked
 * too, but is not claim-based: the heartbeat interval is a third of `staleMs`,
 * so a reclaimer should never be racing a healthy holder's refresh.
 *
 * {@link LockTestHooks} is the test-only seam that makes the tiny read/claim
 * window of release deterministic to exercise.
 */
import { randomUUID } from 'node:crypto'
import { link, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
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

/** One acquired lock; refresh it while working and release it when done. */
export interface FileLock {
  /**
   * Rewrite the lock record with a new `at` and mtime, keeping the token.
   *
   * A long-running holder calls this on a heartbeat shorter than `staleMs` so no
   * other process treats a live owner as a crashed one.
   *
   * @returns `true` when the lock is still ours; `false` when it was released or
   *   reclaimed by another owner (this holder must consider itself unlocked).
   */
  refresh(): Promise<boolean>
  /** Remove the lock if (and only if) this holder still owns it; idempotent. */
  release(): Promise<void>
}

/**
 * Test-only seam of {@link acquireFileLock}.
 *
 * The lock write and the claimed release are separated by an ownership read that
 * a test cannot pause deterministically without a hook. A test uses this to let
 * a competing owner reclaim the lock exactly inside that window. Production code
 * never sets it.
 */
export interface LockTestHooks {
  /** Awaited between the ownership read of `release` and its claim rename. */
  beforeReleaseClaim?(): void | Promise<void>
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
  /** Test-only hook; production code must not set it. */
  testHooks?: LockTestHooks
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
 * A record that cannot be read or parsed is **busy** while its mtime is younger
 * than `staleMs`: the writer may still be filling it in, and treating a
 * half-written record as abandoned let two initializers reclaim the same lock
 * and both "win". Only a record that is both unreadable and older than the
 * staleness window is reclaimed, exactly like an unreadable owner that never
 * refreshed.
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
    // Empty or half-written while fresh: another process is creating it right
    // now, so this is not evidence of an abandoned lock.
    return false
  }
  if (pid === undefined) return false
  return !isProcessAlive(pid)
}

/**
 * Rewrite the lock record if it still carries this holder's token.
 *
 * @param lockPath Lock file path.
 * @param pid Process id to keep in the record.
 * @param token Token written at acquisition.
 * @param now Clock used for the `at` field.
 * @returns `true` when the record was refreshed.
 * @throws {Error} when a write fails for a reason other than the lock being gone.
 */
async function refreshOwned(
  lockPath: string,
  pid: number,
  token: string,
  now: () => number,
): Promise<boolean> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(lockPath, 'utf8'))
  } catch {
    // Missing or unreadable: ownership cannot be proven, so nothing is touched.
    return false
  }
  if (!isRecord(parsed) || parsed.token !== token) return false

  try {
    await writeFile(lockPath, JSON.stringify({ pid, at: now(), token }))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Remove a claim file, tolerating a concurrent removal.
 *
 * @param claimPath Temporary name the claim was renamed to.
 */
async function unlinkClaim(claimPath: string): Promise<void> {
  try {
    await unlink(claimPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Delete the lock only when this holder still owns it.
 *
 * The ownership read is followed by an atomic rename to a unique claim name, so
 * the content that gets deleted is re-read from the claimed file: a lock another
 * process reclaimed in the meantime is detected by its different token and put
 * back instead of removed.
 *
 * @param lockPath Lock file path.
 * @param token Token written at acquisition.
 * @param hooks Test-only seam used to pause inside the read/claim window.
 */
async function releaseOwned(
  lockPath: string,
  token: string,
  hooks: LockTestHooks | undefined,
): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(lockPath, 'utf8'))
  } catch {
    // Already gone (or replaced by unreadable content): nothing to release.
    return
  }
  if (!isRecord(parsed) || parsed.token !== token) return

  await hooks?.beforeReleaseClaim?.()

  const claimPath = `${lockPath}.${token}.claim`
  try {
    await rename(lockPath, claimPath)
  } catch (error) {
    // A concurrent release (or reclamation) already moved it: nothing to do.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }

  let claimed: unknown
  try {
    claimed = JSON.parse(await readFile(claimPath, 'utf8'))
  } catch {
    claimed = undefined
  }
  if (isRecord(claimed) && claimed.token === token) {
    await unlinkClaim(claimPath)
    return
  }

  // The rename displaced a lock another process acquired after our ownership
  // read. Restore it (a hard link keeps the displaced record's bytes) unless a
  // third owner already created a new lock in the gap; then that owner wins.
  try {
    await link(claimPath, lockPath)
  } catch {
    // EEXIST: a newer owner holds the path, so there is nothing to restore.
  }
  await unlinkClaim(claimPath)
}

/**
 * Create the lock record atomically, never exposing a partial file.
 *
 * The record is first written to a private temp file and then published with a
 * hard link (an atomic create-if-absent) or, on filesystems without hard links,
 * an exclusive `wx` write. A concurrent acquirer either sees no lock at all or
 * sees the complete record; it can never observe the empty/partial window that
 * made an earlier implementation treat a just-created lock as stale.
 *
 * @param lockPath Final lock path; its directory must exist.
 * @param body Complete lock record.
 * @param tempPath Private temp path beside the lock.
 * @returns `true` when this caller published the lock, `false` on `EEXIST`.
 * @throws {Error} on any other filesystem failure.
 */
async function publishLock(lockPath: string, body: string, tempPath: string): Promise<boolean> {
  await writeFile(tempPath, body, { flag: 'wx', mode: 0o600 })
  try {
    try {
      await link(tempPath, lockPath)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return false
      // Hard links are unavailable on some filesystems (FAT, some network
      // shares). `wx` is still an exclusive create, so the fallback keeps the
      // one-winner invariant; only the no-partial-visibility property is lost.
      try {
        await writeFile(lockPath, body, { flag: 'wx', mode: 0o600 })
        return true
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw fallbackError
      }
    }
  } finally {
    try {
      await unlink(tempPath)
    } catch {
      // The temp file is best-effort cleanup; its absence is the normal case.
    }
  }
}

/**
 * Acquire the exclusive maintenance lock.
 *
 * @param lockPath Lock file path; its directory must exist.
 * @param opts Staleness threshold, lock-record clock and test-only hooks.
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
  const now = opts.now ?? nowMs
  const pid = process.pid
  const token = randomUUID()
  const body = JSON.stringify({ pid, at: now(), token })
  const tempPath = `${lockPath}.${token}.tmp`

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await publishLock(lockPath, body, tempPath)) {
      return {
        refresh: () => refreshOwned(lockPath, pid, token, now),
        release: () => releaseOwned(lockPath, token, opts.testHooks),
      }
    }
    if (!(await isStale(lockPath, staleMs))) throw new LockBusyError(lockPath)
    try {
      await unlink(lockPath)
    } catch (unlinkError) {
      // Another process may have reclaimed it first; the retry decides.
      if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError
    }
  }

  throw new LockBusyError(lockPath)
}
