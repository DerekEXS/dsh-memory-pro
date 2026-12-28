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
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes as nodeRandomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'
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

// ---------------------------------------------------------------------------
// Ready-write key (v0.8.1, design §3): a public key that can seal new entries
// while the vault is locked. The private half is derived from `MK`, so it is
// unavailable exactly while the vault is locked and nothing new becomes
// readable without an unlock.
// ---------------------------------------------------------------------------

/** HKDF salt of the write private key derivation. */
const WRITE_KEY_SALT = Buffer.from('vault-write-key', 'utf8')

/** HKDF info (domain separation) of the write private key derivation. */
const WRITE_KEY_INFO = 'dsh-memory-pro/vault-write-key/v1'

/** HKDF salt of the write public-key MAC key. */
const WRITE_MAC_SALT = Buffer.from('vault-write-key-mac', 'utf8')

/** HKDF info of the write public-key MAC key. */
const WRITE_MAC_INFO = 'dsh-memory-pro/vault-write-key-mac/v1'

/** HKDF info of the per-entry write-seal key. */
const WRITE_SEAL_INFO = 'dsh-memory-pro/vault-seal/v1'

/** Size of one raw X25519 key in bytes. */
const X25519_KEY_BYTES = 32

/** DER prefix that turns a raw X25519 private key into PKCS#8. */
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

/** DER prefix that turns a raw X25519 public key into SubjectPublicKeyInfo. */
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

/** A derived X25519 key pair; both halves are raw 32-byte keys. */
export interface WriteKeyPair {
  /** Raw private key, derived from `MK`; never persisted. */
  privateRaw: Buffer
  /** Raw public key, persisted in `vault-key.json`. */
  publicRaw: Buffer
}

/** A blob sealed under the write public key, plus the ephemeral public key. */
export interface WriteSealedBlob extends SealedBlob {
  /** Ephemeral X25519 public key of this seal; required to open it. */
  epk: Buffer
}

function assertRawX25519(value: Buffer, field: string): void {
  if (!Buffer.isBuffer(value) || value.length !== X25519_KEY_BYTES) {
    throw invalidParams(`a raw X25519 ${field} key must be ${X25519_KEY_BYTES} bytes`)
  }
}

/** Wrap a raw 32-byte X25519 private key into a Node KeyObject. */
function x25519PrivateKeyObject(raw: Buffer): KeyObject {
  assertRawX25519(raw, 'private')
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  })
}

/** Wrap a raw 32-byte X25519 public key into a Node KeyObject. */
function x25519PublicKeyObject(raw: Buffer): KeyObject {
  assertRawX25519(raw, 'public')
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

/** Extract the raw 32-byte key from a DER export that ends with it. */
function rawFromDer(der: Buffer): Buffer {
  if (der.length < X25519_KEY_BYTES) throw invalidParams('X25519 DER export is too short')
  return Buffer.from(der.subarray(der.length - X25519_KEY_BYTES))
}

/**
 * Derive the write key pair from the vault master key.
 *
 * `SKw = HKDF-SHA256(MK, 'vault-write-key', 'dsh-memory-pro/vault-write-key/v1')`;
 * `PKw` is its X25519 public key. The private half never leaves this module
 * unzeroized; the public half is what the key file stores.
 *
 * @param mk 32-byte vault master key.
 * @returns Raw private and public keys.
 * @throws {VaultCryptoError} `invalid-params` for a malformed master key.
 */
export function deriveWriteKeyPair(mk: Buffer): WriteKeyPair {
  assertKey(mk)
  const privateRaw = hkdf(mk, WRITE_KEY_SALT, WRITE_KEY_INFO, X25519_KEY_BYTES)
  try {
    const publicRaw = rawFromDer(
      createPublicKey(x25519PrivateKeyObject(privateRaw)).export({ type: 'spki', format: 'der' }),
    )
    return { privateRaw, publicRaw }
  } catch (error) {
    zeroize(privateRaw)
    if (error instanceof VaultCryptoError) throw error
    throw invalidParams('X25519 write key derivation failed')
  }
}

/**
 * Recover the raw public key of a raw private key.
 *
 * Used at key-file creation/upgrade time and by tests; the same value must be
 * reproducible from the persisted private key at unlock time.
 *
 * @param privateRaw Raw 32-byte X25519 private key.
 * @returns Raw 32-byte X25519 public key.
 * @throws {VaultCryptoError} `invalid-params` for a malformed key.
 */
export function writePublicKeyFromPrivate(privateRaw: Buffer): Buffer {
  try {
    return rawFromDer(
      createPublicKey(x25519PrivateKeyObject(privateRaw)).export({ type: 'spki', format: 'der' }),
    )
  } catch (error) {
    if (error instanceof VaultCryptoError) throw error
    throw invalidParams('X25519 public key derivation failed')
  }
}

/**
 * Compute the MAC that binds a write public key to the vault master key.
 *
 * `MAC = HMAC-SHA256(HKDF(MK, 'vault-write-key-mac', …), PKw)`. Verification at
 * unlock time detects a silently replaced public key; without it an attacker
 * with key-file write access could redirect future locked writes to their own
 * key (a denial of service, not a read capability).
 *
 * @param mk 32-byte vault master key.
 * @param publicRaw Raw 32-byte write public key.
 * @returns 32-byte MAC.
 * @throws {VaultCryptoError} `invalid-params` for malformed inputs.
 */
export function writeKeyMac(mk: Buffer, publicRaw: Buffer): Buffer {
  assertKey(mk)
  assertRawX25519(publicRaw, 'public')
  const macKey = hkdf(mk, WRITE_MAC_SALT, WRITE_MAC_INFO, X25519_KEY_BYTES)
  try {
    return createHmac('sha256', macKey).update(publicRaw).digest()
  } finally {
    zeroize(macKey)
  }
}

/**
 * MAC binding the write public key and its master-key MAC to a protector guard.
 *
 * The guard is a random 32-byte key wrapped by the KeyProtector. Locked code can
 * unwrap it through the OS protector without the master key, then verify this
 * MAC before trusting the public key. Without that anchor a file-level attacker
 * could swap the public key and decrypt future locked captures.
 *
 * @param guard 32-byte guard key.
 * @param publicRaw Raw 32-byte write public key.
 * @param mac MAC returned by {@link writeKeyMac}.
 * @returns 32-byte guard MAC.
 */
export function writeKeyGuardMac(guard: Buffer, publicRaw: Buffer, mac: Buffer): Buffer {
  assertKey(guard)
  assertRawX25519(publicRaw, 'public')
  if (!Buffer.isBuffer(mac) || mac.length !== 32) {
    throw invalidParams('the vault write MAC must be a 32-byte buffer')
  }
  return createHmac('sha256', guard).update(publicRaw).update(mac).digest()
}

/**
 * Verify a write-key guard MAC in constant time.
 *
 * @param guard 32-byte guard key recovered from the protector.
 * @param publicRaw Raw 32-byte write public key.
 * @param mac MAC returned by {@link writeKeyMac}.
 * @param expected Stored `guard_mac`.
 * @returns `true` when the stored MAC matches.
 */
export function verifyWriteKeyGuardMac(
  guard: Buffer,
  publicRaw: Buffer,
  mac: Buffer,
  expected: Buffer,
): boolean {
  if (!Buffer.isBuffer(expected) || expected.length !== 32) return false
  const actual = writeKeyGuardMac(guard, publicRaw, mac)
  try {
    return timingSafeEqual(actual, expected)
  } finally {
    zeroize(actual)
  }
}

/**
 * Verify a write public-key MAC in constant time.
 *
 * @param mk 32-byte vault master key.
 * @param publicRaw Raw 32-byte write public key.
 * @param mac MAC returned by {@link writeKeyMac}.
 * @returns `true` when the MAC matches.
 */
export function verifyWriteKeyMac(mk: Buffer, publicRaw: Buffer, mac: Buffer): boolean {
  if (!Buffer.isBuffer(mac) || mac.length !== 32) return false
  const expected = writeKeyMac(mk, publicRaw)
  try {
    return timingSafeEqual(expected, mac)
  } finally {
    zeroize(expected)
  }
}

/**
 * Seal a secret under a raw X25519 public key.
 *
 * A fresh ephemeral key pair per seal: `shared = X25519(esk, PKw)`, then
 * `key = HKDF(shared, epk || PKw, 'dsh-memory-pro/vault-seal/v1')`, then
 * AES-256-GCM with the caller's AAD. The ephemeral public key is returned so the
 * unlocked vault can reproduce `shared` with its derived private key.
 *
 * @param publicRaw Raw 32-byte write public key from the key file.
 * @param plaintext Secret bytes to seal.
 * @param aad Additional authenticated data, e.g. `vault:<entryId>:v1`.
 * @returns Ciphertext, nonce, tag and ephemeral public key.
 * @throws {VaultCryptoError} `invalid-params` for malformed inputs.
 */
export function sealToPublicKey(
  publicRaw: Buffer,
  plaintext: Buffer,
  aad?: Buffer,
): WriteSealedBlob {
  assertRawX25519(publicRaw, 'public')
  if (!Buffer.isBuffer(plaintext)) throw invalidParams('vault plaintext must be a buffer')
  if (aad !== undefined && !Buffer.isBuffer(aad)) {
    throw invalidParams('vault additional data must be a buffer')
  }

  let ephemeralPrivate: Buffer | undefined
  let shared: Buffer | undefined
  let key: Buffer | undefined
  try {
    const pair = generateKeyPairSync('x25519')
    const epk = rawFromDer(pair.publicKey.export({ type: 'spki', format: 'der' }))
    ephemeralPrivate = rawFromDer(pair.privateKey.export({ type: 'pkcs8', format: 'der' }))
    shared = diffieHellman({
      privateKey: x25519PrivateKeyObject(ephemeralPrivate),
      publicKey: x25519PublicKeyObject(publicRaw),
    })
    key = hkdf(shared, Buffer.concat([epk, publicRaw]), WRITE_SEAL_INFO, KEY_BYTES)
    return { ...seal(key, plaintext, aad), epk }
  } catch (error) {
    if (error instanceof VaultCryptoError) throw error
    throw invalidParams('X25519 write sealing failed')
  } finally {
    zeroize(ephemeralPrivate)
    zeroize(shared)
    zeroize(key)
  }
}

/**
 * Open a blob produced by {@link sealToPublicKey} with the derived write key.
 *
 * @param privateRaw Raw 32-byte write private key derived from `MK`.
 * @param blob Sealed blob (ciphertext, nonce, tag).
 * @param epk Ephemeral public key returned when sealing.
 * @param aad The same additional data used when sealing.
 * @returns The recovered plaintext.
 * @throws {VaultCryptoError} `invalid-params` for malformed inputs,
 *   `auth-failed` when the keys or AAD do not match.
 */
export function openWithWriteKey(
  privateRaw: Buffer,
  blob: SealedBlob,
  epk: Buffer,
  aad?: Buffer,
): Buffer {
  assertRawX25519(privateRaw, 'private')
  assertRawX25519(epk, 'ephemeral public')
  let shared: Buffer | undefined
  let key: Buffer | undefined
  try {
    shared = diffieHellman({
      privateKey: x25519PrivateKeyObject(privateRaw),
      publicKey: x25519PublicKeyObject(epk),
    })
    const writePublic = writePublicKeyFromPrivate(privateRaw)
    key = hkdf(shared, Buffer.concat([epk, writePublic]), WRITE_SEAL_INFO, KEY_BYTES)
    return open(key, blob, aad)
  } catch (error) {
    if (error instanceof VaultCryptoError) throw error
    throw new VaultCryptoError('auth-failed')
  } finally {
    zeroize(shared)
    zeroize(key)
  }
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
