import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireFileLock, LockBusyError } from '../../src/util/lock.ts'

const createdDirs: string[] = []

function makeLockPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-lock-'))
  createdDirs.push(dir)
  return join(dir, 'memory.lock')
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** Fixed clock so the recorded `at` value is exact. */
const NOW = 1_800_000_000_000

/** A pid that cannot exist, used to simulate a crashed lock owner. */
const DEAD_PID = 2_147_483_647

function writeLock(lockPath: string, body: unknown, mtimeSeconds?: number): void {
  writeFileSync(lockPath, typeof body === 'string' ? body : JSON.stringify(body))
  if (mtimeSeconds !== undefined) utimesSync(lockPath, mtimeSeconds, mtimeSeconds)
}

function readLock(lockPath: string): { pid: number; at: number; token?: string } {
  return JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; at: number; token?: string }
}

/** Age a lock file's mtime by `seconds` relative to the real clock. */
function ageLock(lockPath: string, seconds: number): void {
  const mtime = statSync(lockPath).mtimeMs / 1000 - seconds
  utimesSync(lockPath, mtime, mtime)
}

test('acquireFileLock creates an exclusive lock and release removes it', async () => {
  const lockPath = makeLockPath()
  const lock = await acquireFileLock(lockPath, { now: () => NOW })

  const written = readLock(lockPath)
  assert.equal(written.pid, process.pid)
  assert.equal(written.at, NOW)

  await assert.rejects(
    acquireFileLock(lockPath, { now: () => NOW }),
    LockBusyError,
    'a second holder must not acquire the same lock',
  )

  await lock.release()
  assert.throws(() => statSync(lockPath), /ENOENT/, 'release removes the lock file')

  const reacquired = await acquireFileLock(lockPath, { now: () => NOW })
  await reacquired.release()
})

test('release is idempotent and only removes the lock owned by its holder', async () => {
  const lockPath = makeLockPath()
  const lock = await acquireFileLock(lockPath, { now: () => NOW })

  await lock.release()
  await lock.release()
  assert.throws(() => statSync(lockPath), /ENOENT/)

  const again = await acquireFileLock(lockPath, { now: () => NOW })
  // Another process stealing/replacing the lock file must survive our release.
  writeLock(lockPath, { pid: process.pid, at: NOW, token: 'another-owner' })
  await again.release()
  assert.equal(readLock(lockPath).token, 'another-owner', 'a non-owner release is a no-op')
})

test('a fresh lock held by a live process reports busy', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, { pid: process.pid, at: NOW })
  const before = readFileSync(lockPath, 'utf8')

  await assert.rejects(acquireFileLock(lockPath, { now: () => NOW }), LockBusyError)
  assert.equal(readFileSync(lockPath, 'utf8'), before, 'a refused acquisition leaves the lock intact')
})

test('a lock from a dead process is treated as stale and reclaimed', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, { pid: DEAD_PID, at: NOW })

  const lock = await acquireFileLock(lockPath, { now: () => NOW })

  const written = readLock(lockPath)
  assert.equal(written.pid, process.pid, 'the stale lock was replaced by the new owner')
  assert.equal(written.at, NOW)
  await lock.release()
})

test('a lock whose mtime exceeds staleMs is reclaimed even for a live pid', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, { pid: process.pid, at: NOW })
  ageLock(lockPath, 11 * 60)

  const lock = await acquireFileLock(lockPath, { now: () => NOW })

  assert.equal(readLock(lockPath).pid, process.pid)
  assert.equal(readLock(lockPath).at, NOW)
  await lock.release()
})

test('a lock whose mtime is inside staleMs is not reclaimed', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, { pid: process.pid, at: NOW })
  ageLock(lockPath, 60)

  await assert.rejects(acquireFileLock(lockPath, { now: () => NOW }), LockBusyError)
})

test('staleMs is configurable', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, { pid: process.pid, at: NOW })
  ageLock(lockPath, 5)

  // A one-second staleness threshold reclaims a five-second-old live lock.
  const reclaimed = await acquireFileLock(lockPath, { staleMs: 1_000, now: () => NOW })
  await reclaimed.release()

  writeLock(lockPath, { pid: process.pid, at: NOW })
  ageLock(lockPath, 11 * 60)
  // A twenty-minute threshold keeps an eleven-minute-old live lock.
  await assert.rejects(
    acquireFileLock(lockPath, { staleMs: 20 * 60_000, now: () => NOW }),
    LockBusyError,
  )
})

test('unreadable or malformed lock content is treated as stale', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, 'not-json')

  const lock = await acquireFileLock(lockPath, { now: () => NOW })
  assert.equal(readLock(lockPath).pid, process.pid)
  await lock.release()

  writeLock(lockPath, { at: NOW })
  const second = await acquireFileLock(lockPath, { now: () => NOW })
  await second.release()
})

test('LockBusyError is a distinct error type', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, { pid: process.pid, at: NOW })
  try {
    await acquireFileLock(lockPath, { now: () => NOW })
    assert.fail('expected the acquisition to fail')
  } catch (error) {
    assert.ok(error instanceof LockBusyError)
    assert.equal(error.name, 'LockBusyError')
    assert.match(error.message, /lock/i)
  }
})
