import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getMemory, saveMemory } from '../../src/store/memories.ts'
import { migrate, SCHEMA_VERSION } from '../../src/store/migrations.ts'
import { Config } from '../../src/config.ts'
import {
  AES_ALG,
  VaultCryptoError,
  __setDeviceSecretForTests,
  deviceSecret,
  hkdf,
  open,
  randomBytes,
  scryptKey,
  seal,
  zeroize,
} from '../../src/vault/crypto.ts'
import type { ScryptParams, SealedBlob } from '../../src/vault/crypto.ts'
import {
  VaultProtectorError,
  dpapiProtector,
  memoryProtector,
  passphraseProtector,
} from '../../src/vault/keyprotector.ts'
import type { KeyProtector } from '../../src/vault/keyprotector.ts'
import { VaultError, createVault, openEntry, sealEntry } from '../../src/vault/keyguard.ts'
import {
  PLACEHOLDER_RE,
  findPlaceholders,
  isPlaceholder,
  makePlaceholder,
  replacePlaceholders,
} from '../../src/vault/placeholders.ts'

const PASS = 'correct horse battery staple'
const INFO = 'dsh-memory-vault-v1'
const MK_AAD = Buffer.from('mk:v1')

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-vault-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

interface CipherJson {
  alg: string
  nonce: string
  tag: string
  ciphertext: string
}

interface KeyFileJson {
  version: number
  kdf: string
  kdf_params: { N: number; r: number; p: number; salt: string }
  R_cipher: CipherJson
  MK_cipher: CipherJson
  device_binding: { kind: string; id: string }
}

const KEY_FILE = 'vault-key.json'

function readKeyfile(dir: string): KeyFileJson {
  return JSON.parse(readFileSync(join(dir, KEY_FILE), 'utf8')) as KeyFileJson
}

function b64(value: string): Buffer {
  return Buffer.from(value, 'base64')
}

function sealedOf(value: CipherJson): SealedBlob {
  return {
    ciphertext: b64(value.ciphertext),
    nonce: b64(value.nonce),
    tag: b64(value.tag),
  }
}

function scryptParamsOf(file: KeyFileJson): ScryptParams {
  return {
    N: file.kdf_params.N,
    r: file.kdf_params.r,
    p: file.kdf_params.p,
    salt: b64(file.kdf_params.salt),
  }
}

/**
 * Independently rebuild the documented key hierarchy from the key file:
 * protection unwraps R, scrypt + HKDF derive KW, and KW opens MK.
 */
async function recoverKeys(
  dir: string,
  passphrase: string,
): Promise<{ MK: Buffer; R: Buffer; params: ScryptParams }> {
  const file = readKeyfile(dir)
  const params = scryptParamsOf(file)
  const protector = passphraseProtector(passphrase, params)
  const rCipher = sealedOf(file.R_cipher)
  // Passphrase protector wire layout: nonce || tag || ciphertext.
  const R = await protector.unprotect(
    Buffer.concat([rCipher.nonce, rCipher.tag, rCipher.ciphertext]),
  )
  const KW = hkdf(scryptKey(passphrase, params), R, INFO)
  const MK = open(KW, sealedOf(file.MK_cipher), MK_AAD)
  return { MK, R, params }
}

function expectCode(error: unknown, code: string): boolean {
  assert.ok(error instanceof Error, 'the rejection is an Error')
  assert.equal((error as { code?: unknown }).code, code)
  return true
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  )
}

function schemaVersionOf(db: DatabaseSync): string | undefined {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined
  return row?.value
}

/** A fake OS key protector that behaves like DPAPI within one "device". */
function fakeDpapi(): { protector: KeyProtector; state: { failUnprotect: boolean } } {
  const entries = new Map<string, Buffer>()
  const state = { failUnprotect: false }
  return {
    state,
    protector: {
      kind: 'dpapi',
      async protect(key: Buffer): Promise<Buffer> {
        const token = `token-${randomBytes(12).toString('hex')}`
        entries.set(token, Buffer.from(key))
        return Buffer.from(token)
      },
      async unprotect(blob: Buffer): Promise<Buffer> {
        if (state.failUnprotect) {
          throw new VaultProtectorError('unprotect-failed', 'injected protector failure')
        }
        const entry = entries.get(blob.toString('utf8'))
        if (entry === undefined) {
          throw new VaultProtectorError('unprotect-failed', 'unknown protected key')
        }
        return Buffer.from(entry)
      },
    },
  }
}

// ---------------------------------------------------------------------------
// crypto.ts
// ---------------------------------------------------------------------------

test('seal and open round-trip and bind the additional data', () => {
  const key = randomBytes(32)
  const aad = Buffer.from('vault:entry-1:v1')
  const blob = seal(key, Buffer.from('hello vault'), aad)

  assert.equal(blob.nonce.length, 12)
  assert.equal(blob.tag.length, 16)
  assert.notEqual(blob.ciphertext.toString('hex'), Buffer.from('hello vault').toString('hex'))
  assert.equal(open(key, blob, aad).toString('utf8'), 'hello vault')

  // A fresh nonce makes the same plaintext seal differently.
  const again = seal(key, Buffer.from('hello vault'), aad)
  assert.ok(!again.nonce.equals(blob.nonce))
  assert.ok(!again.ciphertext.equals(blob.ciphertext))
})

test('open reports authentication failures and malformed parameters', () => {
  const key = randomBytes(32)
  const aad = Buffer.from('mk:v1')
  const blob = seal(key, Buffer.from('secret material'), aad)

  assert.throws(
    () => open(randomBytes(32), blob, aad),
    (error: unknown) => error instanceof VaultCryptoError && expectCode(error, 'auth-failed'),
  )
  assert.throws(
    () => open(key, blob, Buffer.from('other:v1')),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )

  const badCipher = { ...blob, ciphertext: Buffer.from(blob.ciphertext) }
  badCipher.ciphertext[0] ^= 0xff
  assert.throws(
    () => open(key, badCipher, aad),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )

  const badTag = { ...blob, tag: Buffer.from(blob.tag) }
  badTag.tag[0] ^= 0xff
  assert.throws(
    () => open(key, badTag, aad),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )

  assert.throws(
    () => seal(Buffer.alloc(16), Buffer.from('x')),
    (error: unknown) => expectCode(error, 'invalid-params'),
  )
  assert.throws(
    () => open(key, { ...blob, nonce: Buffer.alloc(5) }, aad),
    (error: unknown) => expectCode(error, 'invalid-params'),
  )
})

test('hkdf derives stable, domain-separated key material', () => {
  const ikm = randomBytes(32)
  const salt = randomBytes(32)
  const first = hkdf(ikm, salt, 'info-a')
  const second = hkdf(ikm, salt, 'info-a')
  const otherInfo = hkdf(ikm, salt, 'info-b')
  const otherSalt = hkdf(ikm, randomBytes(32), 'info-a')

  assert.equal(first.length, 32)
  assert.deepEqual(first, second)
  assert.ok(!first.equals(otherInfo))
  assert.ok(!first.equals(otherSalt))
  assert.equal(hkdf(ikm, salt, 'info-a', 16).length, 16)
})

test('scryptKey is deterministic per salt and validates its parameters', () => {
  const params: ScryptParams = { N: 32768, r: 8, p: 1, salt: randomBytes(16) }
  const first = scryptKey(PASS, params)
  const second = scryptKey(PASS, params)

  assert.equal(first.length, 32)
  assert.deepEqual(first, second)
  assert.ok(!first.equals(scryptKey(PASS, { ...params, salt: randomBytes(16) })))
  assert.throws(
    () => scryptKey(PASS, { ...params, N: 1000 }),
    (error: unknown) => expectCode(error, 'invalid-params'),
  )
  assert.throws(
    () => scryptKey(PASS, { ...params, r: 0 }),
    (error: unknown) => expectCode(error, 'invalid-params'),
  )
})

test('randomBytes returns independent buffers and zeroize clears them', () => {
  const first = randomBytes(32)
  const second = randomBytes(32)
  assert.equal(first.length, 32)
  assert.ok(!first.equals(second))

  zeroize(first)
  assert.ok(first.every((byte) => byte === 0))
  zeroize(undefined)
})

test('deviceSecret is a stable, cached 32-byte machine secret', () => {
  const first = deviceSecret()
  const second = deviceSecret()
  assert.equal(first.length, 32)
  assert.deepEqual(first, second)
})

test('the device secret test seam overrides and clears the cache', () => {
  const secret = Buffer.alloc(32, 7)
  try {
    __setDeviceSecretForTests(secret)
    assert.deepEqual(deviceSecret(), secret)
  } finally {
    __setDeviceSecretForTests(null)
  }
  assert.equal(deviceSecret().length, 32)
  assert.ok(!deviceSecret().equals(secret))
})

// ---------------------------------------------------------------------------
// keyprotector.ts
// ---------------------------------------------------------------------------

test('passphraseProtector wraps a key and rejects a wrong passphrase', async () => {
  const params: ScryptParams = { N: 32768, r: 8, p: 1, salt: randomBytes(16) }
  const key = randomBytes(32)
  const protector = passphraseProtector(PASS, params)

  assert.equal(protector.kind, 'passphrase')
  const blob = await protector.protect(key)
  assert.ok(!blob.includes(key), 'the protected blob must not contain the key')
  assert.deepEqual(await protector.unprotect(blob), key)

  const wrong = passphraseProtector('not the passphrase', params)
  await assert.rejects(
    wrong.unprotect(blob),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'unprotect-failed'),
  )
})

test('memoryProtector round-trips only inside the instance that protected the key', async () => {
  const protector = memoryProtector()
  const key = randomBytes(32)
  const blob = await protector.protect(key)

  assert.equal(protector.kind, 'memory')
  assert.deepEqual(await protector.unprotect(blob), key)

  const other = memoryProtector()
  await assert.rejects(
    other.unprotect(blob),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'unprotect-failed'),
  )
})

test('dpapiProtector is unavailable outside Windows', async (t) => {
  const protector = dpapiProtector()
  assert.equal(protector.kind, 'dpapi')
  if (process.platform === 'win32') {
    // A real DPAPI call costs a pwsh process and must not gate the unit suite.
    t.skip('real DPAPI calls are not exercised by unit tests')
    return
  }
  await assert.rejects(
    protector.protect(randomBytes(32)),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'unavailable'),
  )
  await assert.rejects(
    protector.unprotect(Buffer.from('blob')),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'unavailable'),
  )
})

// ---------------------------------------------------------------------------
// keyguard.ts
// ---------------------------------------------------------------------------

test('unlock initializes the vault key file and stores no plaintext key material', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, { keyProtector: 'passphrase', autoLockMinutes: 0 })

  assert.equal(vault.isInitialized(), false)
  assert.equal(vault.isUnlocked(), false)
  assert.equal(vault.protectorKind, 'passphrase')
  await vault.unlock(PASS)

  assert.equal(vault.isInitialized(), true)
  assert.equal(vault.isUnlocked(), true)
  const keyPath = join(dir, KEY_FILE)
  assert.ok(existsSync(keyPath))

  const raw = readFileSync(keyPath, 'utf8')
  assert.ok(!raw.includes(PASS), 'the passphrase is never stored')
  assert.ok(!raw.includes(Buffer.from(PASS).toString('base64')))

  const file = readKeyfile(dir)
  assert.equal(file.version, 1)
  assert.equal(file.kdf, 'scrypt')
  assert.deepEqual(Object.keys(file.kdf_params).sort(), ['N', 'p', 'r', 'salt'])
  assert.equal(file.kdf_params.N, 32768)
  assert.equal(file.kdf_params.r, 8)
  assert.equal(file.kdf_params.p, 1)
  assert.ok(b64(file.kdf_params.salt).length >= 16)
  for (const section of [file.R_cipher, file.MK_cipher]) {
    assert.equal(section.alg, AES_ALG)
    for (const field of ['nonce', 'tag', 'ciphertext']) {
      assert.ok(section[field as 'nonce' | 'tag' | 'ciphertext'].length > 0)
    }
  }
  assert.equal(file.device_binding.kind, 'passphrase')
  assert.match(file.device_binding.id, /^[0-9a-f]{16}$/)

  // Rebuild the hierarchy independently; nothing stored equals MK or R.
  const { MK, R, params } = await recoverKeys(dir, PASS)
  assert.equal(MK.length, 32)
  assert.equal(R.length, 32)
  assert.equal(scryptKey(PASS, params).length, 32)
  const stored = [
    b64(file.kdf_params.salt),
    b64(file.R_cipher.nonce),
    b64(file.R_cipher.tag),
    b64(file.R_cipher.ciphertext),
    b64(file.MK_cipher.nonce),
    b64(file.MK_cipher.tag),
    b64(file.MK_cipher.ciphertext),
  ]
  for (const value of stored) {
    assert.ok(!value.equals(MK), 'the master key is not stored in the key file')
    assert.ok(!value.equals(R), 'the recovery key is not stored in the key file')
  }

  // Entries sealed through the vault open with the recovered MK and survive a
  // fresh instance reading the same key file.
  const aad = Buffer.from('vault:entry-1:v1')
  const blob = vault.sealEntry('token-abc-123', aad)
  assert.equal(vault.openEntry(blob, aad), 'token-abc-123')
  assert.equal(openEntry(MK, blob, aad), 'token-abc-123')
  assert.equal(sealEntry(MK, 'token-abc-123', aad).ciphertext.length, blob.ciphertext.length)

  const reopened = createVault(dir, { keyProtector: 'passphrase', autoLockMinutes: 0 })
  assert.equal(reopened.isInitialized(), true)
  await reopened.unlock(PASS)
  assert.equal(reopened.openEntry(blob, aad), 'token-abc-123')
})

test('sealed entries reject a changed AAD and tampered ciphertext or tag', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, { keyProtector: 'memory', autoLockMinutes: 0 })
  await vault.unlock(PASS)
  const aad = Buffer.from('vault:entry-9:v1')
  const blob = vault.sealEntry('id-42', aad)

  assert.equal(vault.openEntry(blob, aad), 'id-42')
  assert.throws(
    () => vault.openEntry(blob, Buffer.from('vault:entry-10:v1')),
    (error: unknown) => error instanceof VaultCryptoError && expectCode(error, 'auth-failed'),
  )

  const badCipher = { ...blob, ciphertext: Buffer.from(blob.ciphertext) }
  badCipher.ciphertext[0] ^= 0xff
  assert.throws(
    () => vault.openEntry(badCipher, aad),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )

  const badTag = { ...blob, tag: Buffer.from(blob.tag) }
  badTag.tag[0] ^= 0xff
  assert.throws(
    () => vault.openEntry(badTag, aad),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )
})

test('unlocking with the wrong passphrase reports wrong-passphrase', async () => {
  const dir = makeTempDir()
  const first = createVault(dir, { keyProtector: 'passphrase', autoLockMinutes: 0 })
  await first.unlock(PASS)

  const second = createVault(dir, { keyProtector: 'passphrase', autoLockMinutes: 0 })
  await assert.rejects(
    second.unlock('this is not the passphrase'),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'wrong-passphrase'),
  )
  assert.equal(second.isUnlocked(), false)
})

test('a key file is bound to the machine secret that created it', async () => {
  const dir = makeTempDir()
  const machineOne = Buffer.from('machine-one')
  const first = createVault(
    dir,
    { keyProtector: 'passphrase', autoLockMinutes: 0 },
    { machineSecret: machineOne },
  )
  await first.unlock(PASS)
  assert.equal(
    readKeyfile(dir).device_binding.id,
    createHash('sha256').update(machineOne).digest('hex').slice(0, 16),
  )

  const moved = createVault(
    dir,
    { keyProtector: 'passphrase', autoLockMinutes: 0 },
    { machineSecret: Buffer.from('machine-two') },
  )
  await assert.rejects(
    moved.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'device-mismatch'),
  )
})

test('an OS protector that cannot unwrap the recovery key reports device-mismatch', async () => {
  const dir = makeTempDir()
  const { protector, state } = fakeDpapi()
  const first = createVault(
    dir,
    { keyProtector: 'dpapi', autoLockMinutes: 0 },
    { protector },
  )
  await first.unlock(PASS)
  assert.equal(first.protectorKind, 'dpapi')
  assert.equal(readKeyfile(dir).device_binding.kind, 'dpapi')
  assert.equal(readKeyfile(dir).R_cipher.alg, 'dpapi')

  state.failUnprotect = true
  const second = createVault(
    dir,
    { keyProtector: 'dpapi', autoLockMinutes: 0 },
    { protector },
  )
  await assert.rejects(
    second.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'device-mismatch'),
  )
})

test('an unavailable DPAPI protector falls back to the passphrase protector', async () => {
  const dir = makeTempDir()
  const unavailable: KeyProtector = {
    kind: 'dpapi',
    async protect(): Promise<Buffer> {
      throw new VaultProtectorError('unavailable', 'injected unavailable protector')
    },
    async unprotect(): Promise<Buffer> {
      throw new VaultProtectorError('unavailable', 'injected unavailable protector')
    },
  }
  const vault = createVault(
    dir,
    { keyProtector: 'dpapi', autoLockMinutes: 0 },
    { protector: unavailable },
  )
  await vault.unlock(PASS)
  assert.equal(vault.protectorKind, 'passphrase')
  const file = readKeyfile(dir)
  assert.equal(file.device_binding.kind, 'passphrase')
  assert.equal(file.R_cipher.alg, AES_ALG)

  // A later instance trusts the file's protector kind, not the configuration.
  const reopened = createVault(dir, { keyProtector: 'dpapi', autoLockMinutes: 0 })
  await reopened.unlock(PASS)
  assert.equal(reopened.isUnlocked(), true)
})

test('a corrupt key file reports corrupt-keyfile', async () => {
  const dir = makeTempDir()
  writeFileSync(join(dir, KEY_FILE), '{not json at all')
  const vault = createVault(dir, { keyProtector: 'passphrase', autoLockMinutes: 0 })
  assert.equal(vault.isInitialized(), true)
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'corrupt-keyfile'),
  )

  writeFileSync(join(dir, KEY_FILE), JSON.stringify({ version: 1, kdf: 'scrypt' }))
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'corrupt-keyfile'),
  )
})

test('lock zeroizes the master key, refuses sealing and allows a later unlock', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, { keyProtector: 'memory', autoLockMinutes: 0 })
  await vault.unlock(PASS)
  const aad = Buffer.from('vault:entry-3:v1')
  const blob = vault.sealEntry('recoverable secret', aad)

  vault.lock()
  assert.equal(vault.isUnlocked(), false)
  assert.throws(
    () => vault.sealEntry('x', aad),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'locked'),
  )
  assert.throws(
    () => vault.openEntry(blob, aad),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'locked'),
  )

  await vault.unlock(PASS)
  assert.equal(vault.isUnlocked(), true)
  assert.equal(vault.openEntry(blob, aad), 'recoverable secret')

  // The test-only memory protector does not survive a new vault instance.
  const other = createVault(dir, { keyProtector: 'memory', autoLockMinutes: 0 })
  await assert.rejects(
    other.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'device-mismatch'),
  )
})

// ---------------------------------------------------------------------------
// placeholders.ts
// ---------------------------------------------------------------------------

test('placeholders are matched and replaced in a single pass', () => {
  assert.equal(makePlaceholder('abc_123'), '{{vault:abc_123}}')
  assert.equal(isPlaceholder('{{vault:abc_123}}'), true)
  assert.equal(isPlaceholder('prefix {{vault:abc}}'), false)
  assert.equal(isPlaceholder('{{vault:has space}}'), false)
  assert.ok(PLACEHOLDER_RE.test('{{vault:id}}'))
  PLACEHOLDER_RE.lastIndex = 0

  const text = 'use {{vault:one}} and {{vault:two}}, then {{vault:one}}'
  assert.deepEqual(findPlaceholders(text), ['one', 'two', 'one'])
  const replaced = replacePlaceholders(text, (id) => (id === 'one' ? 'ALPHA' : undefined))
  assert.equal(replaced, 'use ALPHA and {{vault:two}}, then ALPHA')
  // A resolved value that itself looks like a placeholder is not expanded again.
  const once = replacePlaceholders('{{vault:a}}', () => '{{vault:b}}')
  assert.equal(once, '{{vault:b}}')
})

test('placeholder ids are validated and malformed placeholders stay as written', () => {
  assert.throws(() => makePlaceholder(''), /placeholder/)
  assert.throws(() => makePlaceholder('bad id'), /placeholder/)
  assert.throws(() => makePlaceholder('a'.repeat(65)), /placeholder/)
  assert.throws(() => makePlaceholder('bad/id'), /placeholder/)

  for (const text of ['{{vault:}}', '{{vault:bad id}}', 'vault:id', '{{vault:ok']) {
    assert.deepEqual(findPlaceholders(text), [], text)
    assert.equal(replacePlaceholders(text, () => 'X'), text, text)
  }
  assert.deepEqual(findPlaceholders('{{vault:ok}} trailing words'), ['ok'])
  assert.equal(replacePlaceholders('{{vault:ok}} trailing words', () => 'X'), 'X trailing words')
})

// ---------------------------------------------------------------------------
// Schema v5
// ---------------------------------------------------------------------------

test('schema v5 gives vault_entries its final columns on a fresh database', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(SCHEMA_VERSION, 5)
    migrate(db)
    assert.equal(schemaVersionOf(db), '5')
    const columns = tableColumns(db, 'vault_entries')
    for (const column of [
      'id',
      'name',
      'ciphertext',
      'nonce',
      'tag',
      'created_at',
      'updated_at',
      'last_used_at',
      'uses',
      'meta',
    ]) {
      assert.ok(columns.includes(column), `missing vault_entries column ${column}`)
    }
    assert.ok(!columns.includes('label'), 'the legacy label column is replaced by name')
    const index = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_vault_entries_name'",
      )
      .get()
    assert.ok(index, 'the name index exists')
  } finally {
    db.close()
  }
})

test('migrating v4 to v5 rebuilds the legacy vault table and keeps memory data', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, 4)
    assert.equal(schemaVersionOf(db), '4')
    assert.ok(tableColumns(db, 'vault_entries').includes('label'), 'v4 still has the legacy table')

    db.prepare(
      `INSERT INTO vault_entries
         (id, label, ciphertext, nonce, tag, created_at, rotated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'legacy-1',
      'Legacy entry',
      Buffer.from([1, 2, 3]),
      Buffer.alloc(12, 1),
      Buffer.alloc(16, 2),
      1000,
      2000,
      '{"legacy":true}',
    )
    const memoryId = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Written before the vault schema',
      l1: 'The v5 migration must not touch memory rows.',
    })

    migrate(db)
    assert.equal(schemaVersionOf(db), '5')
    const columns = tableColumns(db, 'vault_entries')
    assert.ok(columns.includes('name'))
    assert.ok(!columns.includes('label'))

    const row = db
      .prepare(
        `SELECT name, ciphertext, created_at, updated_at, last_used_at, uses, meta
           FROM vault_entries WHERE id = ?`,
      )
      .get('legacy-1') as {
      name: string
      ciphertext: Buffer
      created_at: number
      updated_at: number
      last_used_at: number | null
      uses: number
      meta: string
    }
    assert.equal(row.name, 'Legacy entry')
    assert.deepEqual(Buffer.from(row.ciphertext), Buffer.from([1, 2, 3]))
    assert.equal(row.created_at, 1000)
    assert.equal(row.updated_at, 2000)
    assert.equal(row.last_used_at, null)
    assert.equal(row.uses, 0)
    assert.equal(row.meta, '{"legacy":true}')
    assert.equal(getMemory(db, memoryId)?.l0, 'Written before the vault schema')

    // Repeating the migration is a no-op and keeps exactly one row.
    migrate(db)
    migrate(db)
    assert.equal(schemaVersionOf(db), '5')
    const count = db.prepare('SELECT COUNT(*) AS n FROM vault_entries').get() as { n: number }
    assert.equal(count.n, 1)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// config.ts
// ---------------------------------------------------------------------------

test('config exposes the vault key protector defaults', () => {
  const config = Config({})
  assert.equal(config.vault.enabled, true)
  assert.equal(config.vault.autoCapture, true)
  assert.equal(config.vault.keyProtector, 'auto')
  assert.equal(config.vault.autoLockMinutes, 15)
  assert.equal(config.vault.maxEntryBytes, 65536)
  assert.equal(config.vault.passphraseCacheHours, 0)
  assert.equal(config.vault.revealRequiresApproval, true)
  assert.equal(config.vault.useAllowlistRequired, true)
})

test('config resolves vault overrides while keeping sibling defaults', () => {
  const config = Config({
    vault: { keyProtector: 'passphrase', autoLockMinutes: 0, maxEntryBytes: 4096 },
  })
  assert.equal(config.vault.keyProtector, 'passphrase')
  assert.equal(config.vault.autoLockMinutes, 0)
  assert.equal(config.vault.maxEntryBytes, 4096)
  assert.equal(config.vault.enabled, true)
  assert.equal(config.vault.autoCapture, true)
  assert.equal(config.vault.passphraseCacheHours, 0)
})
