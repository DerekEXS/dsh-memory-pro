import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrate, SCHEMA_VERSION } from '../../src/store/migrations.ts'
import { addVaultEntry, getVaultEntry, listVaultEntries } from '../../src/store/vault.ts'
import { createVaultTools } from '../../src/tools.ts'
import { deriveWriteKeyPair } from '../../src/vault/crypto.ts'
import { execVaultEntry, isCommandGranted, isInterpreterProgram } from '../../src/vault/exec.ts'
import { VAULT_KEY_FILE, VaultError, createVault } from '../../src/vault/keyguard.ts'
import {
  VaultProtectorError,
  memoryProtector,
  type KeyProtector,
} from '../../src/vault/keyprotector.ts'
import { createAutoCapture, vaultEntryAad, type VaultRuntime } from '../../src/vault/use.ts'

const PASS = 'correct horse battery staple'
const FAST_COST = { N: 16384, r: 8, p: 1 }
const DEVICE = { source: 'machine-guid' as const, secret: Buffer.alloc(32, 7) }

const createdDirs: string[] = []

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-ready-write-'))
  createdDirs.push(dir)
  return dir
}

function readKeyfile(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, VAULT_KEY_FILE), 'utf8')) as Record<string, unknown>
}

function makeRuntime(vault: ReturnType<typeof createVault>, dir: string): VaultRuntime {
  return {
    cfg: { maxEntryBytes: 65536 },
    dataDir: dir,
    isUnlocked: () => vault.isUnlocked(),
    lock: () => vault.lock(),
    sealEntry: (secret, aad) => vault.sealEntry(secret, aad),
    openEntry: (blob, aad) => vault.openEntry(blob, aad),
    fingerprint: (secret) => vault.fingerprint(secret),
    writeKeyAvailable: () => vault.writeKeyAvailable(),
    sealWhileLocked: (secret, aad) => vault.sealEntryWhileLocked(secret, aad),
    openWriteSealedEntry: (blob, epk, aad) => vault.openWriteSealedEntry(blob, epk, aad),
  }
}

test('schema v19 adds the ready-write columns', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    assert.equal(SCHEMA_VERSION, 19)
    const columns = (db.prepare('PRAGMA table_info(vault_entries)').all() as Array<{ name: string }>)
      .map((column) => column.name)
    for (const column of ['seal_kind', 'epk', 'command_allowlist']) {
      assert.ok(columns.includes(column), `vault_entries has ${column}`)
    }
  } finally {
    db.close()
  }
})

test('a fresh key file carries a write public key and MAC', async () => {
  const dir = makeDir()
  const vault = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await vault.unlock(PASS)
  assert.equal(vault.writeKeyAvailable(), true)

  const file = readKeyfile(dir)
  const writeKey = file.write_key as {
    alg: string
    public: string
    mac: string
    guard?: { alg: string }
    guard_mac?: string
  }
  assert.equal(writeKey.alg, 'x25519-hkdf-aes-256-gcm-v1')
  assert.equal(Buffer.from(writeKey.public, 'base64').length, 32)
  assert.equal(Buffer.from(writeKey.mac, 'base64').length, 32)
  assert.ok(writeKey.guard !== undefined, 'the guard is what survives a restart')
  assert.equal(Buffer.from(writeKey.guard_mac ?? '', 'base64').length, 32)
})

test('a new instance primes the protected write key and seals while locked', async () => {
  const dir = makeDir()
  const protector = memoryProtector()
  const first = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector, scrypt: FAST_COST, device: DEVICE },
  )
  await first.unlock(PASS)
  first.lock()

  // A new instance models a DSH restart: no unlock happened, yet the protected
  // copy must make locked writes available.
  const second = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector, scrypt: FAST_COST, device: DEVICE },
  )
  assert.equal(second.isUnlocked(), false)
  const blob = await second.sealEntryWhileLocked('token-restart', vaultEntryAad('restart-1'))
  assert.equal(blob.epk.length, 32)

  await second.unlock(PASS)
  assert.equal(
    second.openWriteSealedEntry(blob, blob.epk, vaultEntryAad('restart-1')),
    'token-restart',
  )
})

test('a passphrase-protected key file cannot prime while locked', async () => {
  const dir = makeDir()
  const first = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await first.unlock(PASS)
  first.lock()

  const second = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await assert.rejects(
    second.sealEntryWhileLocked('token', vaultEntryAad('passphrase-1')),
    (error: unknown) => error instanceof VaultError && error.code === 'write-unavailable',
  )
})

test('a transient protector failure is retried on the next locked write', async () => {
  const dir = makeDir()
  const inner = memoryProtector()
  let failNextUnprotect = false
  const flaky: KeyProtector = {
    kind: 'memory',
    protect: (key) => inner.protect(key),
    unprotect: (blob) => {
      if (failNextUnprotect) {
        failNextUnprotect = false
        return Promise.reject(new VaultProtectorError('unprotect-failed', 'simulated timeout'))
      }
      return inner.unprotect(blob)
    },
  }
  const first = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector: flaky, scrypt: FAST_COST, device: DEVICE },
  )
  await first.unlock(PASS)
  first.lock()

  const second = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector: flaky, scrypt: FAST_COST, device: DEVICE },
  )
  failNextUnprotect = true
  await assert.rejects(
    second.sealEntryWhileLocked('token-retry', vaultEntryAad('retry-1')),
    (error: unknown) => error instanceof VaultError && error.code === 'write-unavailable',
  )

  // The failed prime must not be cached for the whole process.
  const blob = await second.sealEntryWhileLocked('token-retry', vaultEntryAad('retry-1'))
  await second.unlock(PASS)
  assert.equal(second.openWriteSealedEntry(blob, blob.epk, vaultEntryAad('retry-1')), 'token-retry')
})

test('writeKeyAvailable reports a guarded file before the async unwrap finishes', async () => {
  const dir = makeDir()
  const protector = memoryProtector()
  const first = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector, scrypt: FAST_COST, device: DEVICE },
  )
  await first.unlock(PASS)
  first.lock()

  const second = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector, scrypt: FAST_COST, device: DEVICE },
  )
  // No await between construction and the probe: the protector unwrap is still
  // an in-flight promise, so the answer must come from the guarded key file.
  assert.equal(second.writeKeyAvailable(), true)
  await second.prepareLockedWrite()
  assert.equal(second.writeKeyAvailable(), true)
})

test('locked capture warms the write key before it seals', async () => {
  const db = new DatabaseSync(':memory:')
  migrate(db)
  const dir = makeDir()
  const vault = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await vault.unlock(PASS)
  vault.lock()
  const calls: string[] = []
  const runtime: VaultRuntime = {
    ...makeRuntime(vault, dir),
    prepareLockedWrite: async () => {
      calls.push('prepare')
    },
    sealWhileLocked: async (secret, aad) => {
      calls.push('seal')
      return vault.sealEntryWhileLocked(secret, aad)
    },
  }
  const capture = createAutoCapture({ db, runtime })
  await capture.capture({ value: 'sk-test-prepare-123456', pattern: 'openai-key' })
  assert.deepEqual(calls, ['prepare', 'seal'])
  db.close()
})

test('a locked vault seals a new entry and cannot open it until unlocked', async () => {
  const dir = makeDir()
  const vault = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await vault.unlock(PASS)
  vault.lock()

  const aad = vaultEntryAad('entry-locked')
  const blob = await vault.sealEntryWhileLocked('token-abc-123', aad)
  assert.equal(blob.epk.length, 32)

  assert.throws(
    () => vault.openWriteSealedEntry(blob, blob.epk, aad),
    (error: unknown) => error instanceof VaultError && error.code === 'locked',
  )

  await vault.unlock(PASS)
  assert.equal(vault.openWriteSealedEntry(blob, blob.epk, aad), 'token-abc-123')
})

test('unlocking a pre-v0.8.1 key file upgrades it in place', async () => {
  const dir = makeDir()
  const first = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await first.unlock(PASS)

  const file = readKeyfile(dir)
  delete file.write_key
  writeFileSync(join(dir, VAULT_KEY_FILE), `${JSON.stringify(file, null, 2)}\n`)

  const upgraded = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  // Before the unlock the write key is unknown, so locked writes are unavailable.
  assert.equal(upgraded.writeKeyAvailable(), false)
  await upgraded.unlock(PASS)
  assert.equal(upgraded.writeKeyAvailable(), true)
  assert.ok(readKeyfile(dir).write_key !== undefined, 'unlock persisted the write key')
})

test('a replaced write public key is rejected by its MAC', async () => {
  const dir = makeDir()
  const first = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await first.unlock(PASS)

  const file = readKeyfile(dir)
  const writeKey = file.write_key as { alg: string; public: string; mac: string }
  const other = deriveWriteKeyPair(Buffer.alloc(32, 9))
  writeKey.public = other.publicRaw.toString('base64')
  writeFileSync(join(dir, VAULT_KEY_FILE), `${JSON.stringify(file, null, 2)}\n`)

  const victim = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await assert.rejects(
    victim.unlock(PASS),
    (error: unknown) => error instanceof VaultError && error.code === 'corrupt-keyfile',
  )
})

test('a locked capture is stored, then deduplicated at the first unlocked capture', async () => {
  const db = new DatabaseSync(':memory:')
  migrate(db)
  const dir = makeDir()
  const vault = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
  await vault.unlock(PASS)
  const runtime = makeRuntime(vault, dir)
  const capture = createAutoCapture({ db, runtime })

  vault.lock()
  const first = await capture.capture({ value: 'sk-test-1234567890abcdef', pattern: 'openai-key' })
  const rows = listVaultEntries(db)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.sealKind, 'write-key-v1')
  assert.equal(rows[0]?.fingerprint, null)
  assert.equal(rows[0]?.epk?.length, 32)

  // The same secret can only be compared after an unlock.
  await vault.unlock(PASS)
  const second = await capture.capture({ value: 'sk-test-1234567890abcdef', pattern: 'openai-key' })
  assert.equal(second, first, 'the existing entry is reused')
  const after = listVaultEntries(db)
  assert.equal(after.length, 1)
  assert.ok(typeof after[0]?.fingerprint === 'string' && after[0].fingerprint.length === 64)
  assert.equal(getVaultEntry(db, after[0]!.id)?.sealKind, 'write-key-v1')
  db.close()
})

test('vault_rotate opens a write-key entry and re-seals it under the master key', async () => {
  const db = new DatabaseSync(':memory:')
  migrate(db)
  const dir = makeDir()
  const protector = memoryProtector()
  const vault = createVault(
    dir,
    { keyProtector: 'memory' },
    { protector, scrypt: FAST_COST, device: DEVICE },
  )
  await vault.unlock(PASS)
  const runtime = makeRuntime(vault, dir)
  const id = 'rotate-locked-1'
  const aad = vaultEntryAad(id)
  vault.lock()
  const blob = await vault.sealEntryWhileLocked('rotate-secret', aad)
  addVaultEntry(db, {
    id,
    name: 'rotate',
    ciphertext: blob.ciphertext,
    nonce: blob.nonce,
    tag: blob.tag,
    allowlist: [],
    auto: false,
    fingerprint: null,
    sealKind: 'write-key-v1',
    epk: blob.epk,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })

  await vault.unlock(PASS)
  const tools = createVaultTools(db, { runtime })
  const rotate = tools.find((tool) => tool.name === 'vault_rotate')
  assert.ok(rotate !== undefined)
  const result = (await rotate.execute({ id }, {} as never)) as { ok: boolean }
  assert.equal(result.ok, true)

  const row = getVaultEntry(db, id)
  assert.equal(row?.sealKind, 'mk')
  assert.equal(row?.epk, null)
  assert.equal(
    vault.openEntry(
      { ciphertext: row!.ciphertext, nonce: row!.nonce, tag: row!.tag },
      vaultEntryAad(id),
    ),
    'rotate-secret',
  )
  db.close()
})

test('vault_exec refuses interpreters and checks exact program prefixes', () => {
  assert.equal(isInterpreterProgram('C:\\Windows\\System32\\cmd.exe'), true)
  assert.equal(isInterpreterProgram('/bin/bash'), true)
  assert.equal(isInterpreterProgram('/usr/local/bin/python3.11'), true)
  assert.equal(isInterpreterProgram('/usr/bin/nodejs'), true)
  assert.equal(isInterpreterProgram('/usr/bin/wsl.exe'), true)
  assert.equal(isInterpreterProgram('/usr/bin/env'), true)
  assert.equal(isInterpreterProgram('/usr/bin/timeout'), true)
  assert.equal(isInterpreterProgram('C:\\Python311\\pythonw.exe'), true)
  assert.equal(isInterpreterProgram('/usr/bin/pyw'), true)
  assert.equal(isInterpreterProgram('/bin/busybox'), true)
  assert.equal(isInterpreterProgram('C:\\Program Files\\PowerShell\\7\\pwsh7.exe'), true)
  assert.equal(isInterpreterProgram('C:\\Program Files\\Git\\bin\\git.exe'), false)

  const grants = [
    { program: 'C:\\Program Files\\Git\\bin\\git.exe', argsPrefix: ['push'] },
  ]
  assert.equal(
    isCommandGranted(grants, 'C:/Program Files/Git/bin/git.exe', ['push', 'origin', 'main']),
    true,
  )
  assert.equal(
    isCommandGranted(grants, 'C:/Program Files/Git/bin/git.exe', ['pull']),
    false,
  )
  assert.equal(
    isCommandGranted([{ program: 'C:\\tools\\backup.exe' }], 'C:/tools/backup.exe', ['anything']),
    true,
  )
})

test('vault_exec is denied when disabled or unauthorized', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    const dir = makeDir()
    const vault = createVault(dir, { keyProtector: 'passphrase' }, { scrypt: FAST_COST, device: DEVICE })
    await vault.unlock(PASS)
    const runtime = makeRuntime(vault, dir)

    await assert.rejects(
      execVaultEntry(
        { db, runtime, config: { enabled: false } },
        { id: 'missing', argv: ['whoami.exe'] },
      ),
      (error: unknown) => (error as { code?: string }).code === 'vault-exec-disabled',
    )

    // A real entry with no grant: the check happens before any decryption.
    const { addVaultEntry } = await import('../../src/store/vault.ts')
    const id = 'entry-1'
    const blob = vault.sealEntry('secret-value', vaultEntryAad(id))
    addVaultEntry(db, {
      id,
      name: 'test',
      ciphertext: blob.ciphertext,
      nonce: blob.nonce,
      tag: blob.tag,
      allowlist: [],
      auto: false,
      fingerprint: null,
      sealKind: 'mk',
      commandAllowlist: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await assert.rejects(
      execVaultEntry(
        { db, runtime, config: { enabled: true } },
        { id, argv: [process.platform === 'win32' ? 'C:\\Windows\\System32\\whoami.exe' : '/bin/true'] },
      ),
      (error: unknown) => (error as { code?: string }).code === 'vault-exec-denied',
    )
  } finally {
    db.close()
  }
})
