/**
 * Cryptographic primitives of the memory vault (design §11.2, §19.1-1).
 *
 * The vault keeps a random 32-byte master key (`MK`) that encrypts every entry
 * with AES-256-GCM. `MK` is wrapped by a key-encryption key derived from the
 * user passphrase plus a random recovery key `R`, and `R` itself is wrapped by a
 * {@link KeyProtector} (DPAPI, Keychain, passphrase fallback or, in tests, an
 * in-memory map). This module only owns the primitives — no file format and no
 * key lifecycle, which live in `keyguard.ts`.
 *
 * Everything here is pure `node:crypto`; the plugin ships no native dependency.
 * AAD is supported because entry encryption binds each ciphertext to the entry
 * id (`vault:<id>:v1`), so a blob moved between rows stops authenticating.
 */
import { execFileSync } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes as nodeRandomBytes,
  scryptSync,
} from 'node:crypto'
import { homedir, hostname, userInfo } from 'node:os'

/** AEAD algorithm of every ciphertext the vault produces. */
export const AES_ALG = 'aes-256-gcm'

/** Required key size in bytes (AES-256). */
const KEY_BYTES = 32

/** GCM nonce size in bytes. */
const NONCE_BYTES = 12

/** GCM authentication tag size in bytes. */
const TAG_BYTES = 16

/**
 * Default scrypt cost parameter (2^17, design §11.2) when a key file does not
 * say otherwise. The cost is persisted per key file, so changing this constant
 * never makes an existing vault unreadable.
 */
export const DEFAULT_SCRYPT_N = 131072

/** Default scrypt block-size parameter. */
export const DEFAULT_SCRYPT_R = 8

/** Default scrypt parallelisation parameter. */
export const DEFAULT_SCRYPT_P = 1

/** Memory ceiling scrypt may use; 2^17/8/1 needs about 128 MiB. */
const SCRYPT_MAXMEM = 256 * 1024 * 1024

/** HKDF output ceiling of SHA-256 (255 * 32 bytes). */
const HKDF_MAX_BYTES = 8160

/**
 * A sealed (AEAD-encrypted) blob. `ciphertext` is the plaintext's ciphertext,
 * `nonce` the random GCM nonce and `tag` the authentication tag; all three are
 * required to open it and none of them is secret on its own.
 */
export interface SealedBlob {
  ciphertext: Buffer
  nonce: Buffer
  tag: Buffer
}

/** Failure modes of the vault's cryptographic layer. */
export type VaultCryptoErrorCode = 'auth-failed' | 'invalid-params'

/** Thrown when sealing, opening or key derivation fails. Carries no key material. */
export class VaultCryptoError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultCryptoErrorCode

  constructor(code: VaultCryptoErrorCode, message?: string) {
    super(message ?? defaultCryptoMessage(code))
    this.name = 'VaultCryptoError'
    this.code = code
  }
}

function defaultCryptoMessage(code: VaultCryptoErrorCode): string {
  return code === 'auth-failed'
    ? 'vault decryption failed: wrong key, wrong additional data or a corrupt blob'
    : 'vault cryptography rejected invalid parameters'
}

function invalidParams(message: string): VaultCryptoError {
  return new VaultCryptoError('invalid-params', message)
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw invalidParams('vault keys must be 32-byte buffers')
  }
}

function randomNonce(): Buffer {
  return nodeRandomBytes(NONCE_BYTES)
}

/**
 * Encrypt `plaintext` with AES-256-GCM under `key`.
 *
 * @param key 32-byte encryption key.
 * @param plaintext Bytes to seal; may be empty.
 * @param aad Optional additional authenticated data, authenticated but stored in
 *   the clear. The vault uses it to bind a ciphertext to its entry id.
 * @returns Ciphertext with its fresh random nonce and authentication tag.
 * @throws {VaultCryptoError} `invalid-params` for a non-32-byte key.
 */
export function seal(key: Buffer, plaintext: Buffer, aad?: Buffer): SealedBlob {
  assertKey(key)
  if (!Buffer.isBuffer(plaintext)) throw invalidParams('vault plaintext must be a buffer')
  if (aad !== undefined && !Buffer.isBuffer(aad)) {
    throw invalidParams('vault additional data must be a buffer')
  }

  const nonce = randomNonce()
  try {
    const cipher = createCipheriv(AES_ALG, key, nonce)
    if (aad !== undefined) cipher.setAAD(aad)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return { ciphertext, nonce, tag: cipher.getAuthTag() }
  } catch {
    // The parameters were already validated; this is a runtime algorithm error.
    throw invalidParams('vault sealing failed')
  }
}

/**
 * Decrypt and authenticate a {@link SealedBlob}.
 *
 * @param key 32-byte encryption key.
 * @param blob Blob returned by {@link seal}.
 * @param aad Optional additional authenticated data; must equal the value used
 *   when sealing.
 * @returns The recovered plaintext.
 * @throws {VaultCryptoError} `invalid-params` for a malformed blob or key,
 *   `auth-failed` when the key, the AAD or the ciphertext/tag do not match.
 */
export function open(key: Buffer, blob: SealedBlob, aad?: Buffer): Buffer {
  assertKey(key)
  if (
    typeof blob !== 'object' ||
    blob === null ||
    !Buffer.isBuffer(blob.nonce) ||
    blob.nonce.length !== NONCE_BYTES ||
    !Buffer.isBuffer(blob.tag) ||
    blob.tag.length !== TAG_BYTES ||
    !Buffer.isBuffer(blob.ciphertext)
  ) {
    throw invalidParams('vault sealed blobs need a 12-byte nonce, a 16-byte tag and ciphertext')
  }
  if (aad !== undefined && !Buffer.isBuffer(aad)) {
    throw invalidParams('vault additional data must be a buffer')
  }

  try {
    const decipher = createDecipheriv(AES_ALG, key, blob.nonce)
    if (aad !== undefined) decipher.setAAD(aad)
    decipher.setAuthTag(blob.tag)
    return Buffer.concat([decipher.update(blob.ciphertext), decipher.final()])
  } catch {
    throw new VaultCryptoError('auth-failed')
  }
}

/**
 * Derive the keyed fingerprint of one vault secret.
 *
 * Auto-capture and `vault_add` must recognize the same credential twice without
 * storing it in a form that can be compared offline: a plain hash would let an
 * attacker holding the database confirm a guessed secret, so the HMAC key is
 * derived from the vault master key (`HKDF(MK, salt='vault-fingerprint')`) and
 * never stored. The same master key and secret always give the same hex digest;
 * another vault gives another digest.
 *
 * @param mk 32-byte vault master key.
 * @param secret Plaintext secret; may be empty.
 * @returns 64 lowercase hex characters.
 * @throws {VaultCryptoError} `invalid-params` for a malformed key.
 */
export function fingerprintOf(mk: Buffer, secret: string): string {
  assertKey(mk)
  if (typeof secret !== 'string') {
    throw invalidParams('a vault fingerprint input must be a string')
  }
  const key = hkdf(mk, Buffer.from('vault-fingerprint', 'utf8'), 'dsh-memory-pro/vault-fingerprint/v1')
  try {
    return createHmac('sha256', key).update(secret, 'utf8').digest('hex')
  } finally {
    zeroize(key)
  }
}

/**
 * HKDF-SHA256 key derivation.
 *
 * @param ikm Input key material.
 * @param salt Non-secret salt; the vault uses the recovery key `R`.
 * @param info Domain-separation label, e.g. `dsh-memory-vault-v1`.
 * @param length Output length in bytes; defaults to 32.
 * @returns The derived key material.
 * @throws {VaultCryptoError} `invalid-params` for empty inputs or an invalid length.
 */
export function hkdf(ikm: Buffer, salt: Buffer, info: string, length = KEY_BYTES): Buffer {
  if (!Buffer.isBuffer(ikm) || ikm.length === 0) {
    throw invalidParams('HKDF input key material must be a non-empty buffer')
  }
  if (!Buffer.isBuffer(salt) || salt.length === 0) {
    throw invalidParams('HKDF salt must be a non-empty buffer')
  }
  if (typeof info !== 'string') throw invalidParams('HKDF info must be a string')
  if (!Number.isInteger(length) || length <= 0 || length > HKDF_MAX_BYTES) {
    throw invalidParams(`HKDF output length must be between 1 and ${HKDF_MAX_BYTES} bytes`)
  }

  try {
    const derived = hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), length)
    return Buffer.from(derived)
  } catch {
    throw invalidParams('HKDF derivation failed')
  }
}

/** Parameters of the passphrase KDF stored in the vault key file. */
export interface ScryptParams {
  /** CPU/memory cost; must be a power of two greater than one. */
  N: number
  /** Block size. */
  r: number
  /** Parallelisation factor. */
  p: number
  /** Random salt (at least 8 bytes; the vault uses 32). */
  salt: Buffer
}

function assertScryptParams(params: ScryptParams): void {
  if (!Buffer.isBuffer(params?.salt) || params.salt.length < 8) {
    throw invalidParams('scrypt salt must be a buffer of at least 8 bytes')
  }
  if (
    !Number.isInteger(params.N) ||
    params.N < 2 ||
    (params.N & (params.N - 1)) !== 0
  ) {
    throw invalidParams('scrypt cost N must be a power of two greater than one')
  }
  if (!Number.isInteger(params.r) || params.r < 1) {
    throw invalidParams('scrypt block size r must be a positive integer')
  }
  if (!Number.isInteger(params.p) || params.p < 1) {
    throw invalidParams('scrypt parallelisation p must be a positive integer')
  }
}

/**
 * Derive a 32-byte key from a passphrase with scrypt.
 *
 * The vault uses N=2^17, r=8, p=1 and a 256 MiB `maxmem` ceiling so the default
 * parameters fit on every supported platform without native code. The output is
 * used both as the passphrase protector's KEK and as HKDF input for `KW`, so it
 * is key material and callers must zeroize it.
 *
 * @param passphrase User passphrase; the empty string is allowed but weak.
 * @param params Cost parameters and salt from the key file.
 * @returns A 32-byte derived key.
 * @throws {VaultCryptoError} `invalid-params` for malformed parameters.
 */
export function scryptKey(passphrase: string, params: ScryptParams): Buffer {
  if (typeof passphrase !== 'string') throw invalidParams('vault passphrase must be a string')
  assertScryptParams(params)
  try {
    return scryptSync(passphrase, params.salt, KEY_BYTES, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: SCRYPT_MAXMEM,
    })
  } catch {
    throw invalidParams('scrypt key derivation failed')
  }
}

/**
 * Cryptographically secure random bytes.
 *
 * @param n Number of bytes; 0 returns an empty buffer.
 * @returns A fresh buffer.
 * @throws {VaultCryptoError} `invalid-params` for a negative or non-integer size.
 */
export function randomBytes(n: number): Buffer {
  if (!Number.isInteger(n) || n < 0) {
    throw invalidParams('random byte count must be a non-negative integer')
  }
  return nodeRandomBytes(n)
}

/**
 * Overwrite key material with zeros.
 *
 * Vault buffers are `Buffer`s, so this clears the bytes in place; callers then
 * drop their reference. Tolerates `undefined` so cleanup paths do not branch.
 *
 * @param buf Buffer to clear, if any.
 */
export function zeroize(buf: Buffer | undefined): void {
  if (Buffer.isBuffer(buf)) buf.fill(0)
}

/**
 * Where a machine binding came from. The source is persisted in
 * `vault-key.json` and must be reused at unlock time: a key file initialized
 * with the portable fallback must never be checked against a later MachineGuid
 * read (and vice versa), otherwise a transient registry failure would brick the
 * vault on its own machine.
 */
export type DeviceBindingSource = 'machine-guid' | 'host-fallback'

/** A machine identity digest and the source that produced it. */
export interface DeviceIdentity {
  /** Source that produced {@link DeviceIdentity.secret}. */
  source: DeviceBindingSource
  /** 32-byte sha256 digest of the source value. */
  secret: Buffer
}

/** Time one `reg query` MachineGuid read may take. */
const MACHINE_GUID_TIMEOUT_MS = 5000

/** Attempts of one MachineGuid read; a persisted binding must be reproducible. */
const MACHINE_GUID_ATTEMPTS = 2

let machineGuidReaderForTests: (() => string | undefined) | undefined
let cachedMachineGuidSecret: Buffer | undefined

/** Sha256 of a labelled machine identity. */
function sha256(value: string | Buffer): Buffer {
  return createHash('sha256').update(value).digest()
}

function safeRead(read: () => string): string {
  try {
    return read()
  } catch {
    return ''
  }
}

/**
 * Read `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` without a shell.
 *
 * @returns The raw GUID, or `undefined` when the registry is unreadable.
 */
function readMachineGuid(): string | undefined {
  if (process.platform !== 'win32') return undefined
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      {
        encoding: 'utf8',
        timeout: MACHINE_GUID_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(String(output))
    return match?.[1]
  } catch {
    return undefined
  }
}

/**
 * Digest of the current Windows MachineGuid, retried once.
 *
 * A successful read is cached for the process. Failures are deliberately not
 * cached: a later unlock may read the registry again.
 *
 * @returns A 32-byte digest, or `undefined` when the machine GUID is unreadable.
 */
function machineGuidSecret(): Buffer | undefined {
  if (cachedMachineGuidSecret !== undefined) return Buffer.from(cachedMachineGuidSecret)
  const read = machineGuidReaderForTests ?? readMachineGuid
  for (let attempt = 0; attempt < MACHINE_GUID_ATTEMPTS; attempt += 1) {
    let guid: string | undefined
    try {
      guid = read()
    } catch {
      guid = undefined
    }
    if (guid !== undefined && guid.length > 0) {
      cachedMachineGuidSecret = sha256(guid)
      return Buffer.from(cachedMachineGuidSecret)
    }
  }
  return undefined
}

/** Digest of the portable host identity used when MachineGuid is unavailable. */
function hostFallbackSecret(): Buffer {
  const identity = [
    safeRead(hostname),
    safeRead(() => userInfo().username),
    safeRead(homedir),
    process.platform,
  ].join('\u0000')
  return sha256(identity)
}

/**
 * Resolve the machine identity for a **new** key file.
 *
 * Prefers `sha256(MachineGuid)` on Windows and falls back to
 * `sha256(hostname + username + homedir + platform)` when the registry is
 * unreadable (or on other platforms). The chosen source is persisted, so a
 * fallback initialization is not a transient decision.
 *
 * This is a binding tag, not a secret: it never leaves the device and is only
 * compared inside `vault-key.json`'s `device_binding`.
 *
 * @returns The identity and its source.
 */
export function deviceIdentity(): DeviceIdentity {
  const machine = machineGuidSecret()
  if (machine !== undefined) return { source: 'machine-guid', secret: machine }
  return { source: 'host-fallback', secret: hostFallbackSecret() }
}

/**
 * Recompute the identity of a **persisted** binding source.
 *
 * Never falls back to another source: `machine-guid` returns `undefined` when
 * the registry cannot be read (retried once), so the caller can report a
 * readable `device-mismatch` instead of silently comparing a different digest.
 *
 * @param source Source recorded in the key file.
 * @returns The identity, or `undefined` when a machine-guid read failed.
 */
export function deviceIdentityForSource(source: DeviceBindingSource): DeviceIdentity | undefined {
  if (source === 'host-fallback') return { source, secret: hostFallbackSecret() }
  const secret = machineGuidSecret()
  return secret === undefined ? undefined : { source: 'machine-guid', secret }
}

/**
 * Test-only seam: override or clear the MachineGuid reader.
 *
 * Production code never calls this. Tests use it to force a readable GUID, to
 * simulate a registry failure, or (`null`) to restore the real reader and drop
 * the cached digest.
 *
 * @param reader Reader of the raw GUID, or `null` to restore the real one.
 */
export function __setMachineGuidReaderForTests(
  reader: (() => string | undefined) | null,
): void {
  machineGuidReaderForTests = reader ?? undefined
  cachedMachineGuidSecret = undefined
}
