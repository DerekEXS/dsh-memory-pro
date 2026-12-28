import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

test('an unreadable, empty or malformed lock record is busy until its staleness window ends', async () => {
  const lockPath = makeLockPath()
  writeLock(lockPath, 'not-json')

  // A record whose content cannot be parsed while its mtime is fresh may be a
  // lock another process is still writing (or refreshing). Treating it as stale
  // let two initializers both "win"; it must report busy instead.
  await assert.rejects(acquireFileLock(lockPath, { now: () => NOW }), LockBusyError)

  // An empty record is the same half-written case.
  writeLock(lockPath, '')
  await assert.rejects(acquireFileLock(lockPath, { now: () => NOW }), LockBusyError)

  // A record without a pid (older/partial shape) is also not evidence of a dead
  // owner while it is fresh.
  writeLock(lockPath, { at: NOW })
  await assert.rejects(acquireFileLock(lockPath, { now: () => NOW }), LockBusyError)

  // Once the record is older than the staleness window it is reclaimed, exactly
  // like an unreadable record that its owner never refreshed.
  writeLock(lockPath, 'not-json')
  ageLock(lockPath, 11 * 60)
  const reclaimed = await acquireFileLock(lockPath, { now: () => NOW })
  assert.equal(readLock(lockPath).pid, process.pid)
  await reclaimed.release()
})

test('a just-created lock record is never visible half-written', async () => {
  const lockPath = makeLockPath()
  const lock = await acquireFileLock(lockPath, { now: () => NOW })
  // The published record parses as one complete JSON object (a partial write
  // would surface as an empty/truncated parse), and no temp file is left.
  const written = readLock(lockPath)
  assert.equal(written.pid, process.pid)
  assert.equal(typeof written.token, 'string')
  assert.deepEqual(readdirSync(dirname(lockPath)), ['memory.lock'])
  await lock.release()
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

test('refresh rewrites the record and mtime so a long run is not reclaimed', async () => {
  const lockPath = makeLockPath()
  let now = NOW
  // Use a staleness window with ample scheduling slack: the check below relies on
  // the real wall clock, and a loaded test runner can pause for >200 ms between
  // refresh() and the competing acquire.
  const staleMs = 30_000
  const lock = await acquireFileLock(lockPath, { now: () => now, staleMs })
  // Simulate a run that has already outlived the staleness window: the file's
  // mtime is old and no heartbeat has fired yet.
  ageLock(lockPath, 60)
  now += 60_000

  assert.equal(await lock.refresh(), true)
  assert.equal(readLock(lockPath).at, now, 'refresh records the new event time')
  assert.ok(
    Date.now() - statSync(lockPath).mtimeMs < 2_000,
    'refresh restamps the mtime with the wall clock',
  )

  await assert.rejects(
    acquireFileLock(lockPath, { now: () => now, staleMs }),
    LockBusyError,
    'a refreshed live lock must not be reclaimed',
  )
  await lock.release()
})

test('refresh reports false and does not clobber a lock owned by someone else', async () => {
  const lockPath = makeLockPath()
  const lock = await acquireFileLock(lockPath, { now: () => NOW })
  writeLock(lockPath, { pid: process.pid, at: NOW + 1, token: 'another-owner' })

  assert.equal(await lock.refresh(), false)
  assert.equal(readLock(lockPath).token, 'another-owner')
})

test('release does not delete a lock another owner claimed in the race window', async () => {
  const lockPath = makeLockPath()
  const lock = await acquireFileLock(lockPath, {
    now: () => NOW,
    testHooks: {
      beforeReleaseClaim: () => {
        // Another process reclaims the lock between our ownership read and the
        // delete: this is exactly the TOCTOU window release must survive.
        writeLock(lockPath, { pid: process.pid, at: NOW + 1, token: 'new-owner' })
      },
    },
  })

  await lock.release()

  assert.equal(readLock(lockPath).token, 'new-owner', 'the new owner lock must survive')
  assert.deepEqual(
    readdirSync(dirname(lockPath)),
    ['memory.lock'],
    'release leaves no claim/temporary file behind',
  )
})

/**
 * Spawn a Node child that writes the lock file as its own pid and then idles,
 * so the parent can talk to a genuinely separate process.
 *
 * @param lockPath Lock file the child owns.
 * @returns The running child.
 */
function startLockHolder(lockPath: string) {
  const script = `
    const { writeFileSync } = require('node:fs')
    writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'child-holder' }))
    process.stdout.write('locked\\n')
    setInterval(() => {}, 1000)
  `
  return spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * Wait until the child announces that it wrote the lock file.
 *
 * @param child Child started by {@link startLockHolder}.
 */
async function waitForLockHolder(child: ReturnType<typeof startLockHolder>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the lock-holder child did not start in time')),
      10_000,
    )
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      if (!output.includes('locked')) return
      clearTimeout(timer)
      resolve()
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`the lock-holder child exited early (code ${String(code)})`))
    })
  })
}

test('a lock held by a live child process blocks this process until the child exits', async () => {
  const lockPath = makeLockPath()
  const child = startLockHolder(lockPath)
  try {
    await waitForLockHolder(child)
    assert.equal(readLock(lockPath).token, 'child-holder')

    await assert.rejects(
      acquireFileLock(lockPath),
      LockBusyError,
      'a live foreign pid must keep the lock busy',
    )

    child.kill()
    await once(child, 'exit')

    const lock = await acquireFileLock(lockPath)
    assert.equal(readLock(lockPath).pid, process.pid, 'a dead owner is reclaimed')
    await lock.release()
  } finally {
    if (child.exitCode === null) child.kill()
  }
})
