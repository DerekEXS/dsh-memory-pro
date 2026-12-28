import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { getMemory, saveMemory } from '../../src/store/memories.ts'
import { migrate, SCHEMA_VERSION } from '../../src/store/migrations.ts'
import { Config } from '../../src/config.ts'
import {
  AES_ALG,
  DEFAULT_SCRYPT_N,
  VaultCryptoError,
  __setMachineGuidReaderForTests,
  deviceIdentity,
  deviceIdentityForSource,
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
import {
  VAULT_KEY_FILE,
  VAULT_KEY_LOCK_FILE,
  VaultError,
  assertEntrySize,
  createVault,
  decryptMK,
  encryptMK,
  openEntry,
  sealEntry,
} from '../../src/vault/keyguard.ts'
import type { CreateVaultDeps, VaultConfig } from '../../src/vault/keyguard.ts'
import {
  findPlaceholders,
  isPlaceholder,
  makePlaceholder,
  placeholderRegex,
  replacePlaceholders,
} from '../../src/vault/placeholders.ts'

const PASS = 'correct horse battery staple'
const INFO = 'dsh-memory-pro/v1'
const OLD_INFO = 'dsh-memory-vault-v1'
const MK_AAD = Buffer.from('mk:v1')

/**
 * Cheap scrypt parameters for lifecycle tests. The key file persists whatever
 * cost it was created with, so a test vault can stay fast while production uses
 * {@link DEFAULT_SCRYPT_N}; the format test below runs with the real default.
 */
const FAST_COST: { N: number; r: number; p: number } = { N: 16384, r: 8, p: 1 }

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-vault-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function configOf(
  keyProtector: VaultConfig['keyProtector'] = 'passphrase',
  autoLockMinutes = 0,
): VaultConfig {
  return { keyProtector, autoLockMinutes }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface CipherJson {
  alg: string
  nonce?: string
  tag?: string
  ciphertext: string
}

interface KeyFileJson {
  version: number
  kdf: string
  kdf_params: { N: number; r: number; p: number; salt: string }
  R_cipher: CipherJson
  MK_cipher: CipherJson
  device_binding: { kind: string; source: string; id: string }
}

function readKeyfile(dir: string): KeyFileJson {
  return JSON.parse(readFileSync(join(dir, VAULT_KEY_FILE), 'utf8')) as KeyFileJson
}

function b64(value: string): Buffer {
  return Buffer.from(value, 'base64')
}

function sealedOf(value: CipherJson): SealedBlob {
  assert.ok(value.nonce !== undefined && value.tag !== undefined, 'expected an AES-GCM blob')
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

/** The HKDF salt of the documented v1 formula: `<source>:<binding id>` bytes. */
function bindingSaltOf(file: KeyFileJson): Buffer {
  return Buffer.from(`${file.device_binding.source}:${file.device_binding.id}`, 'utf8')
}

/**
 * Independently rebuild the documented v1 key hierarchy from the key file:
 * the passphrase protector unwraps R, `scrypt(passphrase)` gives P_key,
 * `HKDF(R || P_key, salt = device binding, info)` gives KW and KW opens MK.
 */
async function recoverKeys(
  dir: string,
  passphrase: string,
): Promise<{ MK: Buffer; R: Buffer; params: ScryptParams; pKey: Buffer }> {
  const file = readKeyfile(dir)
  const params = scryptParamsOf(file)
  const protector = passphraseProtector(passphrase, params)
  const rCipher = sealedOf(file.R_cipher)
  // Passphrase protector wire layout: nonce || tag || ciphertext.
  const R = await protector.unprotect(
    Buffer.concat([rCipher.nonce, rCipher.tag, rCipher.ciphertext]),
  )
  const pKey = scryptKey(passphrase, params)
  const KW = hkdf(Buffer.concat([R, pKey]), bindingSaltOf(file), INFO)
  const MK = open(KW, sealedOf(file.MK_cipher), MK_AAD)
  return { MK, R, params, pKey }
}

function expectCode(error: unknown, code: string): boolean {
  assert.ok(error instanceof Error, 'the rejection is an Error')
  assert.equal((error as { code?: unknown }).code, code)
  return true
}

function loggerStub(): { warnings: string[]; logger: { warn(message: string): void } } {
  const warnings: string[] = []
  return {
    warnings,
    logger: {
      warn(message: string): void {
        warnings.push(message)
      },
    },
  }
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

/** A fake OS protector that always fails with the requested classification. */
function failingDpapi(code: 'unavailable' | 'protect-failed'): KeyProtector {
  return {
    kind: 'dpapi',
    async protect(): Promise<Buffer> {
      throw new VaultProtectorError(code, 'injected protector failure')
    },
    async unprotect(): Promise<Buffer> {
      throw new VaultProtectorError(code, 'injected protector failure')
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
  const params: ScryptParams = { N: 16384, r: 8, p: 1, salt: randomBytes(16) }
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

test('the default scrypt cost follows the design (N=2^17)', () => {
  assert.equal(DEFAULT_SCRYPT_N, 131072)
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

test('device identity hashes the MachineGuid it reads', () => {
  const guid = '11111111-2222-3333-4444-555555555555'
  try {
    __setMachineGuidReaderForTests(() => guid)
    const identity = deviceIdentity()
    assert.equal(identity.source, 'machine-guid')
    assert.deepEqual(identity.secret, createHash('sha256').update(guid).digest())
    // A successful read is cached for the process.
    assert.deepEqual(deviceIdentity().secret, identity.secret)
  } finally {
    __setMachineGuidReaderForTests(null)
  }
})

test('device identity falls back to the host digest when MachineGuid cannot be read', () => {
  let reads = 0
  try {
    __setMachineGuidReaderForTests(() => {
      reads += 1
      return undefined
    })
    const identity = deviceIdentity()
    assert.equal(identity.source, 'host-fallback')
    assert.equal(identity.secret.length, 32)
    assert.equal(reads, 2, 'the MachineGuid read is retried once')
  } finally {
    __setMachineGuidReaderForTests(null)
  }
})

test('a persisted binding source never silently switches identity source', () => {
  try {
    __setMachineGuidReaderForTests(() => undefined)
    assert.equal(deviceIdentityForSource('machine-guid'), undefined)
    const fallback = deviceIdentityForSource('host-fallback')
    assert.ok(fallback !== undefined)
    assert.equal(fallback.source, 'host-fallback')
    assert.equal(fallback.secret.length, 32)
  } finally {
    __setMachineGuidReaderForTests(null)
  }
})

test('on Windows the machine identity is sha256(MachineGuid)', (t) => {
  if (process.platform !== 'win32') {
    t.skip('MachineGuid is Windows-only')
    return
  }
  __setMachineGuidReaderForTests(null)
  const identity = deviceIdentity()
  assert.equal(identity.source, 'machine-guid')
  const output = execFileSync(
    'reg',
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true },
  )
  const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(String(output))
  assert.ok(match?.[1] !== undefined, 'MachineGuid is readable through reg.exe')
  assert.deepEqual(identity.secret, createHash('sha256').update(match[1]).digest())
})

// ---------------------------------------------------------------------------
// keyprotector.ts
// ---------------------------------------------------------------------------

test('passphraseProtector wraps a key and rejects a wrong passphrase', async () => {
  const params: ScryptParams = { N: 16384, r: 8, p: 1, salt: randomBytes(16) }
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

test('dpapiProtector is unavailable on other platforms without spawning a helper', async () => {
  let calls = 0
  const protector = dpapiProtector({
    platform: 'linux',
    run: async () => {
      calls += 1
      return Buffer.alloc(1)
    },
  })
  assert.equal(protector.kind, 'dpapi')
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
  assert.equal(calls, 0)
})

test('dpapiProtector falls back from pwsh to powershell.exe', async () => {
  const calls: Array<{ command: string; args: string[]; input: Buffer }> = []
  const key = randomBytes(32)
  const protector = dpapiProtector({
    platform: 'win32',
    run: async (command, args, input) => {
      calls.push({ command, args, input: Buffer.from(input) })
      if (command === 'pwsh') {
        throw Object.assign(new Error('pwsh is missing'), { code: 'ENOENT' })
      }
      // Identity fake: the second helper "round-trips" the bytes.
      return Buffer.from(input)
    },
  })

  const wrapped = await protector.protect(key)
  assert.deepEqual(wrapped, key)
  assert.deepEqual(
    calls.map((call) => call.command),
    ['pwsh', 'powershell.exe'],
  )
  for (const call of calls) {
    assert.equal(call.args[3], '-Command')
    assert.match(call.args[4] ?? '', /ProtectedData/)
    assert.ok(call.input.equals(key), 'the raw key travels over stdin only')
    assert.ok(!call.args.join(' ').includes(key.toString('base64')))
  }

  const plain = await protector.unprotect(wrapped)
  assert.deepEqual(plain, key)
  assert.deepEqual(
    calls.slice(2).map((call) => call.command),
    ['pwsh', 'powershell.exe'],
  )
  assert.match(calls[3]?.args[4] ?? '', /Unprotect\(/)
})

test('dpapiProtector prefers pwsh and classifies helper failures', async () => {
  let calls = 0
  const echo = dpapiProtector({
    platform: 'win32',
    run: async (_command, _args, input) => {
      calls += 1
      return Buffer.from(input)
    },
  })
  assert.deepEqual(await echo.protect(Buffer.from('abc')), Buffer.from('abc'))
  assert.equal(calls, 1, 'a working pwsh means powershell.exe is not spawned')

  const timedOut: string[] = []
  const timeout = dpapiProtector({
    platform: 'win32',
    run: async (command) => {
      timedOut.push(command)
      throw Object.assign(new Error('helper timed out'), { killed: true })
    },
  })
  await assert.rejects(
    timeout.protect(Buffer.from('abc')),
    // A timeout is transient and retryable; it must never be classified as
    // "DPAPI unavailable", which would permanently downgrade a new vault.
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'protect-failed'),
  )
  assert.deepEqual(timedOut, ['pwsh', 'powershell.exe'])

  const etimedout = dpapiProtector({
    platform: 'win32',
    run: async () => {
      throw Object.assign(new Error('helper timed out'), { code: 'ETIMEDOUT' })
    },
  })
  await assert.rejects(
    etimedout.protect(Buffer.from('abc')),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'protect-failed'),
  )

  const unavailable = dpapiProtector({
    platform: 'win32',
    run: async () => {
      throw Object.assign(new Error('no ProtectedData'), { code: 3 })
    },
  })
  await assert.rejects(
    unavailable.protect(Buffer.from('abc')),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'unavailable'),
  )

  const failed: string[] = []
  const failing = dpapiProtector({
    platform: 'win32',
    run: async (command) => {
      failed.push(command)
      throw Object.assign(new Error('helper exited'), { code: 1 })
    },
  })
  await assert.rejects(
    failing.protect(Buffer.from('abc')),
    (error: unknown) =>
      error instanceof VaultProtectorError && expectCode(error, 'protect-failed'),
  )
  assert.deepEqual(failed, ['pwsh', 'powershell.exe'])
})

test('the real DPAPI protector is unavailable off Windows', async (t) => {
  if (process.platform === 'win32') {
    // Real DPAPI calls cost two PowerShell processes and must not gate the suite.
    t.skip('real DPAPI calls are not exercised by unit tests')
    return
  }
  const protector = dpapiProtector()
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
// keyguard.ts helpers
// ---------------------------------------------------------------------------

test('encryptMK and decryptMK wrap the master key with the wrapping key', () => {
  const wrappingKey = randomBytes(32)
  const masterKey = randomBytes(32)
  const sealed = encryptMK(wrappingKey, masterKey)

  assert.deepEqual(decryptMK(wrappingKey, sealed), masterKey)
  assert.throws(
    () => decryptMK(randomBytes(32), sealed),
    (error: unknown) => error instanceof VaultCryptoError && expectCode(error, 'auth-failed'),
  )
  assert.throws(
    () => encryptMK(wrappingKey, Buffer.alloc(16)),
    (error: unknown) => expectCode(error, 'invalid-params'),
  )
})

test('assertEntrySize enforces the configured byte ceiling', () => {
  assert.equal(assertEntrySize('abc', 3), 3)
  assert.equal(assertEntrySize('', 0), 0)
  // 密码 is six UTF-8 bytes, not two characters.
  assert.equal(assertEntrySize('密码', 6), 6)
  assert.equal(assertEntrySize(Buffer.alloc(5), 5), 5)
  assert.throws(() => assertEntrySize('密码', 5), RangeError)
  assert.throws(() => assertEntrySize('abcd', 3), RangeError)
  assert.throws(() => assertEntrySize('abc', -1), RangeError)
  assert.throws(() => assertEntrySize('abc', 1.5), RangeError)
})

test('sealEntry and openEntry round-trip strings and bind the AAD', () => {
  const mk = randomBytes(32)
  const aad = Buffer.from('vault:entry-1:v1')
  const blob = sealEntry(mk, 'non-ascii 密码 🔑', aad)
  assert.equal(openEntry(mk, blob, aad), 'non-ascii 密码 🔑')
  assert.equal(openEntry(mk, sealEntry(mk, '', aad), aad), '')
  assert.throws(
    () => openEntry(mk, blob, Buffer.from('vault:entry-2:v1')),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )
})

// ---------------------------------------------------------------------------
// keyguard.ts lifecycle
// ---------------------------------------------------------------------------

test('initialize writes the v1 key file with the design KDF and no plaintext key material', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, configOf())

  assert.equal(vault.isInitialized(), false)
  assert.equal(vault.isUnlocked(), false)
  assert.equal(vault.protectorKind, 'passphrase')
  await vault.unlock(PASS)

  assert.equal(vault.isInitialized(), true)
  assert.equal(vault.isUnlocked(), true)
  const keyPath = join(dir, VAULT_KEY_FILE)
  assert.ok(existsSync(keyPath))

  const raw = readFileSync(keyPath, 'utf8')
  assert.ok(!raw.includes(PASS), 'the passphrase is never stored')
  assert.ok(!raw.includes(Buffer.from(PASS).toString('base64')))

  const file = readKeyfile(dir)
  assert.equal(file.version, 1)
  assert.equal(file.kdf, 'scrypt-hkdf-v1')
  assert.deepEqual(Object.keys(file.kdf_params).sort(), ['N', 'p', 'r', 'salt'])
  assert.equal(file.kdf_params.N, DEFAULT_SCRYPT_N)
  assert.equal(file.kdf_params.N, 131072)
  assert.equal(file.kdf_params.r, 8)
  assert.equal(file.kdf_params.p, 1)
  assert.ok(b64(file.kdf_params.salt).length >= 16)
  for (const section of [file.R_cipher, file.MK_cipher]) {
    assert.equal(section.alg, AES_ALG)
    for (const field of ['nonce', 'tag', 'ciphertext'] as const) {
      assert.ok((section[field] ?? '').length > 0)
    }
  }
  assert.deepEqual(Object.keys(file.device_binding).sort(), ['id', 'kind', 'source'])
  assert.equal(file.device_binding.kind, 'passphrase')
  assert.ok(['machine-guid', 'host-fallback'].includes(file.device_binding.source))
  assert.match(file.device_binding.id, /^[0-9a-f]{16}$/)

  // Rebuild the hierarchy independently; nothing stored equals MK or R.
  const { MK, R, params, pKey } = await recoverKeys(dir, PASS)
  assert.equal(MK.length, 32)
  assert.equal(R.length, 32)
  assert.equal(scryptKey(PASS, params).length, 32)
  const stored = [
    b64(file.kdf_params.salt),
    b64(file.R_cipher.nonce ?? ''),
    b64(file.R_cipher.tag ?? ''),
    b64(file.R_cipher.ciphertext),
    b64(file.MK_cipher.nonce ?? ''),
    b64(file.MK_cipher.tag ?? ''),
    b64(file.MK_cipher.ciphertext),
  ]
  for (const value of stored) {
    assert.ok(!value.equals(MK), 'the master key is not stored in the key file')
    assert.ok(!value.equals(R), 'the recovery key is not stored in the key file')
  }

  // The old pre-fix formula must no longer open the stored master key.
  const oldWrappingKey = hkdf(pKey, R, OLD_INFO)
  assert.throws(
    () => open(oldWrappingKey, sealedOf(file.MK_cipher), MK_AAD),
    (error: unknown) => expectCode(error, 'auth-failed'),
  )

  // Entries sealed through the vault open with the recovered MK and survive a
  // fresh instance reading the same key file.
  const aad = Buffer.from('vault:entry-1:v1')
  const blob = vault.sealEntry('token-abc-123', aad)
  assert.equal(vault.openEntry(blob, aad), 'token-abc-123')
  assert.equal(openEntry(MK, blob, aad), 'token-abc-123')
  assert.equal(sealEntry(MK, 'token-abc-123', aad).ciphertext.length, blob.ciphertext.length)

  const reopened = createVault(dir, configOf())
  assert.equal(reopened.isInitialized(), true)
  await reopened.unlock(PASS)
  assert.equal(reopened.openEntry(blob, aad), 'token-abc-123')
})

test('unlock follows the scrypt parameters persisted in the key file', async () => {
  const dir = makeTempDir()
  const first = createVault(dir, configOf(), { scrypt: FAST_COST })
  await first.unlock(PASS)
  assert.equal(readKeyfile(dir).kdf_params.N, FAST_COST.N)

  // No override here: the persisted cost (not today's default) must be used.
  const second = createVault(dir, configOf())
  await second.unlock(PASS)
  assert.equal(second.isUnlocked(), true)
})

test('a key file is bound to the machine identity that created it', async () => {
  const dir = makeTempDir()
  const secretOne = Buffer.alloc(32, 11)
  const first = createVault(dir, configOf(), {
    scrypt: FAST_COST,
    device: { source: 'machine-guid', secret: secretOne },
  })
  await first.unlock(PASS)

  const file = readKeyfile(dir)
  assert.equal(file.device_binding.source, 'machine-guid')
  assert.equal(
    file.device_binding.id,
    createHash('sha256').update(secretOne).digest('hex').slice(0, 16),
  )

  const moved = createVault(dir, configOf(), {
    scrypt: FAST_COST,
    device: { source: 'machine-guid', secret: Buffer.alloc(32, 12) },
  })
  await assert.rejects(
    moved.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'device-mismatch'),
  )
})

test('a vault initialized with the host fallback keeps using it when MachineGuid becomes readable', async () => {
  const dir = makeTempDir()
  try {
    __setMachineGuidReaderForTests(() => undefined)
    const first = createVault(dir, configOf(), { scrypt: FAST_COST })
    await first.unlock(PASS)
    assert.equal(readKeyfile(dir).device_binding.source, 'host-fallback')

    // The registry is readable now; the persisted source must win, otherwise
    // the vault would be permanently unreadable on this same machine.
    __setMachineGuidReaderForTests(() => '11111111-2222-3333-4444-555555555555')
    const second = createVault(dir, configOf(), { scrypt: FAST_COST })
    await second.unlock(PASS)
    assert.equal(second.isUnlocked(), true)
    assert.equal(readKeyfile(dir).device_binding.source, 'host-fallback')
  } finally {
    __setMachineGuidReaderForTests(null)
  }
})

test('an unreadable MachineGuid fails a machine-guid-bound vault with device-mismatch', async () => {
  const dir = makeTempDir()
  try {
    __setMachineGuidReaderForTests(() => 'guid-abc')
    const first = createVault(dir, configOf(), { scrypt: FAST_COST })
    await first.unlock(PASS)
    assert.equal(readKeyfile(dir).device_binding.source, 'machine-guid')

    __setMachineGuidReaderForTests(() => undefined)
    const second = createVault(dir, configOf(), { scrypt: FAST_COST })
    await assert.rejects(second.unlock(PASS), (error: unknown) => {
      assert.ok(error instanceof VaultError)
      assert.equal(error.code, 'device-mismatch')
      assert.match(error.message, /MachineGuid|cannot be read|machine identity/i)
      return true
    })
    assert.equal(second.isUnlocked(), false)

    // Restoring the machine identity recovers the vault; nothing was damaged.
    __setMachineGuidReaderForTests(() => 'guid-abc')
    const third = createVault(dir, configOf(), { scrypt: FAST_COST })
    await third.unlock(PASS)
    assert.equal(third.isUnlocked(), true)
  } finally {
    __setMachineGuidReaderForTests(null)
  }
})

test('unlocking with the wrong passphrase reports wrong-passphrase', async () => {
  const dir = makeTempDir()
  const first = createVault(dir, configOf(), { scrypt: FAST_COST })
  await first.unlock(PASS)

  const second = createVault(dir, configOf(), { scrypt: FAST_COST })
  await assert.rejects(
    second.unlock('this is not the passphrase'),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'wrong-passphrase'),
  )
  assert.equal(second.isUnlocked(), false)
})

test('an OS protector that cannot unwrap the recovery key reports device-mismatch', async () => {
  const dir = makeTempDir()
  const { protector, state } = fakeDpapi()
  const first = createVault(dir, configOf('dpapi'), {
    scrypt: FAST_COST,
    protector,
  })
  await first.unlock(PASS)
  assert.equal(first.protectorKind, 'dpapi')
  assert.equal(readKeyfile(dir).device_binding.kind, 'dpapi')
  assert.equal(readKeyfile(dir).R_cipher.alg, 'dpapi')

  state.failUnprotect = true
  const second = createVault(dir, configOf('dpapi'), {
    scrypt: FAST_COST,
    protector,
  })
  await assert.rejects(
    second.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'device-mismatch'),
  )
})

test('a transient DPAPI protect failure fails init instead of writing a passphrase-only key file', async () => {
  const dir = makeTempDir()
  const timeout = dpapiProtector({
    platform: 'win32',
    run: async () => {
      throw Object.assign(new Error('helper timed out'), { code: 'ETIMEDOUT' })
    },
  })
  const vault = createVault(dir, configOf('dpapi'), { scrypt: FAST_COST, protector: timeout })
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) =>
      error instanceof VaultError &&
      expectCode(error, 'protector-failed') &&
      /retry/i.test(error.message),
  )
  assert.equal(existsSync(join(dir, VAULT_KEY_FILE)), false, 'no key file is written')
  assert.equal(vault.isUnlocked(), false)
  assert.equal(vault.protectorKind, undefined, 'no silent passphrase downgrade was recorded')
})

test('an unavailable DPAPI protector degrades to passphrase and exposes the degradation', async () => {
  const dir = makeTempDir()
  const { warnings, logger } = loggerStub()
  const unavailable = dpapiProtector({
    platform: 'win32',
    run: async () => {
      throw Object.assign(new Error('no PowerShell helper'), { code: 'ENOENT' })
    },
  })
  const vault = createVault(dir, configOf('dpapi'), {
    scrypt: FAST_COST,
    protector: unavailable,
    logger,
  })
  assert.equal(vault.protectorKind, undefined, 'dpapi is unresolved before initialization')
  await vault.initialize(PASS)

  assert.equal(vault.protectorKind, 'passphrase')
  assert.equal(vault.degradation?.code, 'protector-fallback')
  assert.equal(vault.degradation?.requested, 'dpapi')
  assert.equal(vault.degradation?.effective, 'passphrase')
  assert.equal(warnings.length, 1, 'one value-free degradation warning is emitted')
  assert.match(warnings[0] ?? '', /DPAPI/)
  assert.ok(!warnings[0]?.includes(PASS))
  assert.equal(vault.isUnlocked(), true)

  const file = readKeyfile(dir)
  assert.equal(file.device_binding.kind, 'passphrase')
  assert.equal(file.R_cipher.alg, AES_ALG)

  // A later instance trusts the file's protector kind, not the configuration.
  const reopened = createVault(dir, configOf('dpapi'), { scrypt: FAST_COST })
  await reopened.unlock(PASS)
  assert.equal(reopened.isUnlocked(), true)
})

test('a non-degradable protector failure reports protector-failed and writes nothing', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, configOf('dpapi'), {
    scrypt: FAST_COST,
    protector: failingDpapi('protect-failed'),
  })
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'protector-failed'),
  )
  assert.equal(existsSync(join(dir, VAULT_KEY_FILE)), false)
  assert.equal(vault.isUnlocked(), false)
})

test('a key file that cannot be written reports protector-failed', async () => {
  const base = makeTempDir()
  const blocked = join(base, 'vault-dir-is-a-file')
  writeFileSync(blocked, 'not a directory')
  const vault = createVault(blocked, configOf(), { scrypt: FAST_COST })
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'protector-failed'),
  )
  assert.equal(vault.isUnlocked(), false)
})

test('a key file path that is a directory reports protector-failed', async () => {
  const dir = makeTempDir()
  mkdirSync(join(dir, VAULT_KEY_FILE), { recursive: true })
  const vault = createVault(dir, configOf(), { scrypt: FAST_COST })
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'protector-failed'),
  )
  assert.equal(vault.isUnlocked(), false, 'an unusable key path never unlocks')
})

test('a missing key file with existing vault data reports not-initialized', async () => {
  const dir = makeTempDir()
  const db = new DatabaseSync(join(dir, 'memory.db'))
  try {
    migrate(db)
    db.prepare(
      `INSERT INTO vault_entries
         (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
    ).run('entry-1', 'stored', Buffer.from([1]), Buffer.alloc(12), Buffer.alloc(16), 1, 1)
    const hasEntries = () =>
      (db.prepare('SELECT COUNT(*) AS n FROM vault_entries').get() as { n: number }).n > 0
    const vault = createVault(dir, configOf(), { scrypt: FAST_COST, hasEntries })
    await assert.rejects(
      vault.unlock(PASS),
      (error: unknown) => error instanceof VaultError && expectCode(error, 'not-initialized'),
    )
    assert.equal(existsSync(join(dir, VAULT_KEY_FILE)), false, 'no key file is created')
    assert.equal(vault.isInitialized(), false)
  } finally {
    db.close()
  }
})

test('a missing key file with an empty vault auto-initializes and logs once', async () => {
  const dir = makeTempDir()
  const { warnings, logger } = loggerStub()
  const vault = createVault(dir, configOf(), {
    scrypt: FAST_COST,
    hasEntries: () => false,
    logger,
  })
  await vault.unlock(PASS)

  assert.equal(vault.isUnlocked(), true)
  assert.equal(vault.isInitialized(), true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /new empty vault/i)
  assert.ok(!warnings[0]?.includes(PASS))
})

test('initialize is explicit, idempotent and never overwrites a key file', async () => {
  const dir = makeTempDir()
  const first = createVault(dir, configOf(), { scrypt: FAST_COST, hasEntries: () => true })
  await first.initialize(PASS)
  assert.equal(first.isInitialized(), true)
  assert.equal(first.isUnlocked(), true)

  const before = readFileSync(join(dir, VAULT_KEY_FILE), 'utf8')
  const second = createVault(dir, configOf(), { scrypt: FAST_COST })
  await second.initialize(PASS)
  assert.equal(second.isUnlocked(), true)
  assert.equal(readFileSync(join(dir, VAULT_KEY_FILE), 'utf8'), before)

  const third = createVault(dir, configOf(), { scrypt: FAST_COST })
  await assert.rejects(
    third.initialize('not the passphrase'),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'wrong-passphrase'),
  )
  assert.equal(readFileSync(join(dir, VAULT_KEY_FILE), 'utf8'), before)
  assert.equal(third.isUnlocked(), false)
})

test('a corrupt or legacy key file reports corrupt-keyfile', async () => {
  const dir = makeTempDir()
  const keyPath = join(dir, VAULT_KEY_FILE)
  writeFileSync(keyPath, '{not json at all')
  const vault = createVault(dir, configOf(), { scrypt: FAST_COST })
  assert.equal(vault.isInitialized(), true)
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'corrupt-keyfile'),
  )

  writeFileSync(keyPath, JSON.stringify({ version: 1, kdf: 'scrypt' }))
  await assert.rejects(
    vault.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'corrupt-keyfile'),
  )
})

test('a key file with a valid shape but the old KDF version is rejected', async () => {
  const dir = makeTempDir()
  const seed = createVault(dir, configOf(), { scrypt: FAST_COST })
  await seed.unlock(PASS)
  const original = readKeyfile(dir)

  for (const patch of [
    { kdf: 'scrypt' },
    { device_binding: { ...original.device_binding, source: 'somewhere-else' } },
    { device_binding: { kind: original.device_binding.kind, id: original.device_binding.id } },
  ]) {
    const file = { ...original, ...patch }
    writeFileSync(join(dir, VAULT_KEY_FILE), JSON.stringify(file))
    const vault = createVault(dir, configOf(), { scrypt: FAST_COST })
    await assert.rejects(
      vault.unlock(PASS),
      (error: unknown) => error instanceof VaultError && expectCode(error, 'corrupt-keyfile'),
    )
  }
})

test('lock zeroizes the master key, refuses sealing and allows a later unlock', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, configOf('memory'), { scrypt: FAST_COST })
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
  const other = createVault(dir, configOf('memory'), { scrypt: FAST_COST })
  await assert.rejects(
    other.unlock(PASS),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'device-mismatch'),
  )
})

test('auto-lock is an idle timeout that entry activity postpones', async () => {
  const dir = makeTempDir()

  // 0.005 minutes = 300 ms of idle time.
  const idle = createVault(
    dir,
    { keyProtector: 'passphrase', autoLockMinutes: 0.005 },
    { scrypt: FAST_COST },
  )
  await idle.unlock(PASS)
  assert.equal(idle.isUnlocked(), true)
  await delay(800)
  assert.equal(idle.isUnlocked(), false)
  assert.throws(
    () => idle.sealEntry('x', Buffer.from('vault:entry-1:v1')),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'locked'),
  )

  // 0.02 minutes = 1.2 s idle budget; sealing an entry restarts it.
  const active = createVault(
    dir,
    { keyProtector: 'passphrase', autoLockMinutes: 0.02 },
    { scrypt: FAST_COST },
  )
  await active.unlock(PASS)
  const aad = Buffer.from('vault:entry-2:v1')
  await delay(300)
  const blob = active.sealEntry('keeps the vault awake', aad)
  await delay(350)
  assert.equal(active.isUnlocked(), true, 'activity restarted the idle timer')
  await delay(1500)
  assert.equal(active.isUnlocked(), false)
  assert.throws(
    () => active.openEntry(blob, aad),
    (error: unknown) => error instanceof VaultError && expectCode(error, 'locked'),
  )
})

test('two instances racing on the first unlock create exactly one key file', async () => {
  const dir = makeTempDir()
  const deps: CreateVaultDeps = { scrypt: FAST_COST, hasEntries: () => false }
  const first = createVault(dir, configOf(), deps)
  const second = createVault(dir, configOf(), deps)

  await Promise.all([first.unlock(PASS), second.unlock(PASS)])
  assert.equal(first.isUnlocked(), true)
  assert.equal(second.isUnlocked(), true)

  const aad = Buffer.from('vault:entry-race:v1')
  const blob = first.sealEntry('shared by both instances', aad)
  assert.equal(second.openEntry(blob, aad), 'shared by both instances')

  assert.equal(existsSync(join(dir, VAULT_KEY_LOCK_FILE)), false, 'the init lock is released')
  const leftovers = readdirSync(dir).filter((name) => name.includes('.tmp'))
  assert.deepEqual(leftovers, [], 'no orphan temporary key files remain')
  const keyFiles = readdirSync(dir).filter((name) => name.startsWith(VAULT_KEY_FILE))
  assert.deepEqual(keyFiles, [VAULT_KEY_FILE])
})

test('sealed entries round-trip non-ASCII and empty secrets', async () => {
  const dir = makeTempDir()
  const vault = createVault(dir, configOf(), { scrypt: FAST_COST })
  await vault.unlock(PASS)
  const aad = Buffer.from('vault:entry-utf8:v1')
  for (const secret of ['', '密码🔑', '🔐'.repeat(10), 'line\nbreak\tand\\backslash']) {
    assert.equal(vault.openEntry(vault.sealEntry(secret, aad), aad), secret)
  }
})

// ---------------------------------------------------------------------------
// placeholders.ts
// ---------------------------------------------------------------------------

test('placeholders are matched and replaced in a single pass', () => {
  assert.equal(makePlaceholder('abc_123'), '{{vault:abc_123}}')
  assert.equal(isPlaceholder('{{vault:abc_123}}'), true)
  assert.equal(isPlaceholder('prefix {{vault:abc}}'), false)
  assert.equal(isPlaceholder('{{vault:has space}}'), false)
  assert.ok(placeholderRegex().test('{{vault:id}}'))

  const text = 'use {{vault:one}} and {{vault:two}}, then {{vault:one}}'
  assert.deepEqual(findPlaceholders(text), ['one', 'two', 'one'])
  const replaced = replacePlaceholders(text, (id) => (id === 'one' ? 'ALPHA' : undefined))
  assert.equal(replaced, 'use ALPHA and {{vault:two}}, then ALPHA')
  // A resolved value that itself looks like a placeholder is not expanded again.
  const once = replacePlaceholders('{{vault:a}}', () => '{{vault:b}}')
  assert.equal(once, '{{vault:b}}')
})

test('placeholderRegex returns a fresh matcher that never leaks lastIndex', () => {
  const first = placeholderRegex()
  const second = placeholderRegex()
  assert.notEqual(first, second)
  assert.ok(first.global)
  first.test('{{vault:a}}')
  assert.ok(first.lastIndex > 0)
  assert.equal(second.lastIndex, 0)
  assert.ok(second.test('{{vault:a}}'))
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

test('placeholder boundaries cover length, adjacency, nesting and non-strings', () => {
  const shortest = makePlaceholder('a')
  const longest = makePlaceholder('b'.repeat(64))
  assert.equal(findPlaceholders(shortest)[0], 'a')
  assert.equal(findPlaceholders(longest)[0], 'b'.repeat(64))

  // Adjacent placeholders are two matches, not one.
  assert.deepEqual(findPlaceholders('{{vault:a}}{{vault:b}}'), ['a', 'b'])
  assert.equal(
    replacePlaceholders('{{vault:a}}{{vault:b}}', (id) => id.toUpperCase()),
    'AB',
  )

  // A malformed outer shell does not swallow a valid inner placeholder: the
  // single left-to-right scan still finds the inner one.
  assert.deepEqual(findPlaceholders('{{vault:outer {{vault:inner}}'), ['inner'])
  assert.equal(
    replacePlaceholders('{{vault:outer {{vault:inner}}', () => 'X'),
    '{{vault:outer X',
  )
  assert.deepEqual(findPlaceholders('{{vault:a{{vault:b}}'), ['b'])

  // Boundary values and non-string inputs.
  assert.deepEqual(findPlaceholders(''), [], 'an empty string has no placeholders')
  assert.equal(isPlaceholder(42 as unknown as string), false)
  assert.equal(isPlaceholder(undefined as unknown as string), false)
  assert.throws(() => findPlaceholders(42 as unknown as string), TypeError)
  assert.throws(
    () => replacePlaceholders(null as unknown as string, () => 'X'),
    TypeError,
  )
})

test('injection text keeps placeholders while a resolver can reveal them', () => {
  const text = 'api_key={{vault:key-1}}'
  assert.equal(replacePlaceholders(text, () => undefined), text)
  assert.equal(replacePlaceholders(text, () => 's3cret'), 'api_key=s3cret')
})

// ---------------------------------------------------------------------------
// Schema v5/v6
// ---------------------------------------------------------------------------

test('schema v8 gives vault_entries its final columns on a fresh database', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(SCHEMA_VERSION, 19)
    migrate(db)
    assert.equal(schemaVersionOf(db), '19')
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
      'fingerprint',
      'allowlist',
      'auto',
    ]) {
      assert.ok(columns.includes(column), `missing vault_entries column ${column}`)
    }
    assert.ok(!columns.includes('label'), 'the legacy label column is replaced by name')
    for (const indexName of ['idx_vault_entries_name', 'idx_vault_entries_fingerprint']) {
      const index = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(indexName)
      assert.ok(index, `the ${indexName} index exists`)
    }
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
    assert.equal(schemaVersionOf(db), String(SCHEMA_VERSION))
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
    assert.equal(schemaVersionOf(db), String(SCHEMA_VERSION))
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
  assert.equal('passphraseCacheHours' in config.vault, false)
  assert.equal('revealRequiresApproval' in config.vault, false)
  assert.equal('useAllowlistRequired' in config.vault, false)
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
  assert.equal('passphraseCacheHours' in config.vault, false)
})
