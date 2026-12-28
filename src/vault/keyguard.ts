/**
 * Vault key lifecycle: initialization, unlock, auto-lock and key-file format
 * (design §11.2, Q1=B "machine binding + passphrase"; R15b/R15d/R15e).
 *
 * Key hierarchy (key-file format `scrypt-hkdf-v1`):
 *
 * ```text
 * MK        random 32 B master key; encrypts every vault entry
 * R         random 32 B recovery key; wrapped by the KeyProtector
 * P_key     scrypt(passphrase, kdf_params)           (N=2^17, r=8, p=1)
 * KW        HKDF-SHA256(ikm = R || P_key,
 *                       salt = bytes('<device_binding.source>:<device_binding.id>'),
 *                       info = 'dsh-memory-pro/v1')
 * MK_cipher encryptMK(KW, MK)                        (AES-256-GCM, aad 'mk:v1')
 * R_cipher  keyProtector.protect(R)                  (DPAPI ... or passphrase KEK)
 * ```
 *
 * `vault-key.json` stores only `R_cipher` and `MK_cipher`, the KDF parameters and
 * a device binding. The binding records both the digest (`id`) and how it was
 * derived (`source`): a fallback initialization must be checked against the same
 * fallback later, otherwise a transient registry failure would make the vault
 * unreadable on its own machine.
 *
 * The file also records the protector kind so a key file written with the
 * passphrase fallback is unlocked through the passphrase protector even when the
 * current configuration asks for DPAPI (and vice versa). When DPAPI is requested
 * but unavailable, initialization degrades to the passphrase protector and
 * exposes that through {@link Vault.degradation} and one value-free log line.
 *
 * A missing key file is ambiguous: on a first run it means "initialize", but for
 * a vault that already holds entries it means the key file was lost and silent
 * re-initialization would make every stored secret undecryptable. `unlock`
 * therefore consults an injected {@link CreateVaultDeps.hasEntries} callback and
 * reports `not-initialized` when data exists; {@link Vault.initialize} is the
 * explicit, user-confirmed escape hatch. Concurrent first unlocks are serialized
 * with the cross-process file lock from `src/util/lock.ts`.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { Stats } from 'node:fs'
import { join } from 'node:path'
import { LockBusyError, acquireFileLock } from '../util/lock.ts'
import type { FileLock } from '../util/lock.ts'
import {
  AES_ALG,
  DEFAULT_SCRYPT_N,
  DEFAULT_SCRYPT_P,
  DEFAULT_SCRYPT_R,
  VaultCryptoError,
  deriveWriteKeyPair,
  deviceIdentity,
  deviceIdentityForSource,
  fingerprintOf,
  hkdf,
  open,
  openWithWriteKey,
  randomBytes,
  scryptKey,
  seal,
  sealToPublicKey,
  verifyWriteKeyGuardMac,
  verifyWriteKeyMac,
  writeKeyGuardMac,
  writeKeyMac,
  zeroize,
} from './crypto.ts'
import type {
  DeviceBindingSource,
  DeviceIdentity,
  ScryptParams,
  SealedBlob,
  WriteSealedBlob,
} from './crypto.ts'
import {
  PROTECTED_BLOB_LAYOUT,
  VaultProtectorError,
  dpapiProtector,
  memoryProtector,
  passphraseProtector,
} from './keyprotector.ts'
import type { KeyProtector } from './keyprotector.ts'

/** Name of the vault key file inside the memory data directory. */
export const VAULT_KEY_FILE = 'vault-key.json'

/** Name of the cross-process initialization lock inside the data directory. */
export const VAULT_KEY_LOCK_FILE = 'vault-key.lock'

/** On-disk format version of `vault-key.json`. */
const KEY_FILE_VERSION = 1

/** KDF construction written to the key file (R15b). */
const KDF_NAME = 'scrypt-hkdf-v1'

/** HKDF domain separation label of the wrapping key (design §11.2, R15b). */
const KDF_INFO = 'dsh-memory-pro/v1'

/** AAD that binds the wrapped master key to its purpose. */
const MK_AAD = Buffer.from('mk:v1', 'utf8')

/** Algorithm tag of the ready-write public key block (v0.8.1, design §3.2). */
const WRITE_KEY_ALG = 'x25519-hkdf-aes-256-gcm-v1'

/** Default idle minutes before an unlocked vault locks itself. */
const DEFAULT_AUTO_LOCK_MINUTES = 15

/** How long a first initialization waits for another process to finish. */
const INIT_LOCK_TIMEOUT_MS = 15_000

/** Delay between attempts while another process holds the initialization lock. */
const INIT_LOCK_RETRY_MS = 50

/** Operator-facing message emitted when DPAPI degrades to the passphrase. */
const DEGRADATION_MESSAGE =
  'vault key protection degraded: DPAPI is unavailable, so the passphrase protector is used instead'

/** Kinds of protector the key file can record. */
type ProtectorKind = 'dpapi' | 'passphrase' | 'memory'

/**
 * Vault configuration resolved by `createVault`.
 *
 * `auto` is not accepted here: the plugin config layer maps it to `dpapi` on
 * Windows and `passphrase` elsewhere before creating the vault.
 */
export interface VaultConfig {
  /** Protector to use when initializing a key file. */
  keyProtector: 'dpapi' | 'passphrase' | 'memory'
  /**
   * Idle minutes before the vault locks itself; 0 disables auto-lock. The timer
   * restarts whenever an entry is sealed or opened. Fractional values are valid
   * (tests use them to exercise the short-timeout path).
   */
  autoLockMinutes?: number
}

/** Failure modes of the vault key lifecycle. */
export type VaultErrorCode =
  | 'corrupt-keyfile'
  | 'wrong-passphrase'
  | 'device-mismatch'
  | 'not-initialized'
  | 'locked'
  | 'protector-failed'
  | 'write-unavailable'

/** Thrown for key-file, passphrase and locking failures. Never carries key bytes. */
export class VaultError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultErrorCode

  constructor(code: VaultErrorCode, message?: string) {
    super(message ?? defaultVaultMessage(code))
    this.name = 'VaultError'
    this.code = code
  }
}

function defaultVaultMessage(code: VaultErrorCode): string {
  switch (code) {
    case 'corrupt-keyfile':
      return 'the vault key file is unreadable or corrupt'
    case 'wrong-passphrase':
      return 'the vault passphrase is wrong'
    case 'device-mismatch':
      return 'the vault key file is bound to another device or its key protector is unavailable'
    case 'not-initialized':
      return 'the vault has not been initialized yet'
    case 'locked':
      return 'the vault is locked'
    case 'write-unavailable':
      return 'the vault key file has no write key yet; unlock the vault once to enable locked writes'
    default:
      return 'the vault key could not be protected'
  }
}

/**
 * A recorded, operator-visible safety downgrade of the effective key
 * protection. It never contains key material or the passphrase.
 */
export interface VaultDegradation {
  /** Classification of the downgrade. */
  code: 'protector-fallback'
  /** Protector the configuration asked for. */
  requested: 'dpapi'
  /** Protector actually in use after the fallback. */
  effective: 'passphrase'
  /** Value-free explanation suitable for a log line or a settings page. */
  message: string
}

/** Optional logger seam; the plugin passes `ctx.logger` (or a wrapper). */
export interface VaultLogger {
  /** Log one value-free warning. Implementations must not throw. */
  warn(message: string): void
}

/**
 * The unlocked vault facade.
 *
 * `sealEntry`/`openEntry` are the convenience layer T15 uses to encrypt stored
 * entries while `MK` never leaves this closure; when locked they throw
 * {@link VaultError} `locked` instead of touching a zeroized key.
 */
export interface Vault {
  /**
   * Explicitly initialize a new vault, or unlock an existing key file.
   *
   * This is the user-confirmed escape hatch after `unlock` reported
   * `not-initialized`. It is idempotent and safe: an existing `vault-key.json`
   * is unlocked, never overwritten.
   *
   * @param passphrase User passphrase for the new or existing key file.
   * @throws {VaultError} any unlock error, or `protector-failed` when the key
   *   file cannot be created.
   */
  initialize(passphrase: string): Promise<void>
  /**
   * Unlock the vault, initializing an empty one when no key file exists yet.
   *
   * With no `vault-key.json` and an empty vault (the injected
   * {@link CreateVaultDeps.hasEntries} reports false), the passphrase initializes
   * the vault: fresh `MK`, `R`, salt and KDF parameters are generated, `R` is
   * wrapped by the configured protector and the key file is written (with one log
   * line). With existing vault data the missing key file means the data cannot be
   * recovered silently, so `not-initialized` is reported and nothing is written.
   *
   * @param passphrase User passphrase.
   * @throws {VaultError} `corrupt-keyfile`, `device-mismatch`, `wrong-passphrase`,
   *   `not-initialized` or `protector-failed`.
   */
  unlock(passphrase: string): Promise<void>
  /** Drop the in-memory master key, zeroize it and cancel the auto-lock timer. */
  lock(): void
  /** Whether a master key is currently held in memory. */
  isUnlocked(): boolean
  /** Whether a `vault-key.json` exists (it may still be corrupt). */
  isInitialized(): boolean
  /** Effective protector kind, once known; `undefined` while unresolved. */
  readonly protectorKind?: 'dpapi' | 'passphrase' | 'memory'
  /** Init-time safety downgrade, if this instance recorded one. */
  readonly degradation?: VaultDegradation
  /**
   * Whether the key file carries a usable write public key (v0.8.1).
   *
   * A key file written before v0.8.1 has none until the next successful unlock
   * upgrades it; while it has none, locked writes are unavailable rather than
   * silently falling back to something weaker. The answer may be positive
   * before the asynchronous protector unwrap completes: the guarded key file
   * is the readable promise, and a transient unwrap failure is reported by the
   * write itself.
   */
  writeKeyAvailable(): boolean
  /**
   * Warm the protected write key without sealing anything (v0.8.1).
   *
   * Automatic capture calls this before opening its SQLite write transaction:
   * the first OS-protector unwrap spawns a helper process and can take
   * seconds, which must not be spent holding `BEGIN IMMEDIATE`. A failure is
   * absorbed; the following `sealEntryWhileLocked` reports
   * `write-unavailable` and the next write retries.
   */
  prepareLockedWrite(): Promise<void>
  /** Seal a vault entry secret with the in-memory master key. */
  sealEntry(secret: string, aad: Buffer): SealedBlob
  /** Open a sealed vault entry secret with the in-memory master key. */
  openEntry(blob: SealedBlob, aad: Buffer): string
  /**
   * Seal a new entry under the write public key; requires no unlock.
   *
   * The result is `seal_kind='write-key-v1'` and can only be opened after an
   * unlock, when the private half is derived from `MK`. The first call may wait
   * for the protected write key to be unwrapped by the OS protector.
   *
   * @throws {VaultError} `write-unavailable` when the key file has no usable
   *   write key in this process (passphrase-protected file, or no protected copy).
   */
  sealEntryWhileLocked(secret: string, aad: Buffer): Promise<WriteSealedBlob>
  /**
   * Open a write-key sealed entry; requires an unlocked vault.
   *
   * @throws {VaultError} `locked` when the master key is not held,
   *   `corrupt-keyfile` when the derived private key does not match.
   */
  openWriteSealedEntry(blob: SealedBlob, epk: Buffer, aad: Buffer): string
  /**
   * Keyed fingerprint of a secret, derived from the in-memory master key.
   *
   * Auto-capture uses it to recognize the same credential twice. It exposes a
   * digest, never key material: `MK` stays in this closure.
   *
   * @param secret Plaintext secret.
   * @returns 64 lowercase hex characters, stable for this vault.
   * @throws {VaultError} `locked` when the vault is not unlocked.
   */
  fingerprint(secret: string): string
}

/** Optional seams of {@link createVault}. */
export interface CreateVaultDeps {
  /**
   * Fixed machine identity (tests and platform adapters). Production code leaves
   * it unset so `deviceIdentity()`/`deviceIdentityForSource()` read the OS.
   */
  device?: DeviceIdentity
  /** Key protector override, mainly for tests and platform adapters. */
  protector?: KeyProtector
  /**
   * Test-only KDF cost override; the salt is always random. Production code
   * leaves it unset so the design default (N=2^17, r=8, p=1) is used.
   */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
  /**
   * Whether the database already owns vault entries. `unlock` refuses to
   * re-initialize a missing key file when this reports true. A throwing callback
   * is treated as "has entries" so uncertainty never destroys stored secrets.
   */
  hasEntries?: () => boolean
  /** Logger for the first-run initialization line and the DPAPI downgrade. */
  logger?: VaultLogger
}

/** JSON shape of one stored ciphertext section. */
interface CipherJson {
  alg: string
  nonce?: string
  tag?: string
  ciphertext: string
}

/** JSON shape of `vault-key.json` version 1. */
interface KeyFileJson {
  version: number
  kdf: string
  kdf_params: { N: number; r: number; p: number; salt: string }
  R_cipher: CipherJson
  MK_cipher: CipherJson
  device_binding: { kind: ProtectorKind; source: DeviceBindingSource; id: string }
  /**
   * Ready-write public key block (v0.8.1, optional for backward compatibility).
   *
   * `mac` binds `public` to the master key and is verified at unlock. Locked
   * writes cannot verify it (the master key is absent), so they trust `public`
   * only when `guard_mac` verifies under a KeyProtector-wrapped 32-byte guard
   * key. Without that anchor a file-level attacker could swap the public key
   * and read future locked captures from the database.
   */
  write_key?: {
    alg: string
    public: string
    mac: string
    /** Protector-wrapped 32-byte guard key; required for locked writes after restart. */
    guard?: CipherJson
    /** HMAC-SHA256(guard, public || mac), binding the public key to the guard. */
    guard_mac?: string
  }
}

/** A parsed, format-validated key file with its ciphertexts decoded. */
interface ParsedKeyFile {
  params: ScryptParams
  bindingKind: ProtectorKind
  bindingSource: DeviceBindingSource
  bindingId: string
  /** Protector blob that wraps `R`, in the protector's own wire layout. */
  recoveryCipher: Buffer
  /** AES-256-GCM blob that wraps `MK` under `KW`. */
  masterCipher: SealedBlob
  /** Ready-write public key, when the file carries a well-formed block. */
  writePublic?: Buffer
  /** MAC binding {@link ParsedKeyFile.writePublic} to `MK`. */
  writeMac?: Buffer
  /** Protector-wrapped 32-byte write-key guard, when the file carries one. */
  writeGuard?: Buffer
  /** HMAC(guard, public || mac), binding the public key to the guard. */
  writeGuardMac?: Buffer
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function corruptKeyFile(): VaultError {
  return new VaultError('corrupt-keyfile')
}

function base64(value: Buffer): string {
  return value.toString('base64')
}

function decodeBase64(value: unknown): Buffer {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw corruptKeyFile()
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length === 0) throw corruptKeyFile()
  return decoded
}

function encodeSealed(blob: SealedBlob): CipherJson {
  return {
    alg: AES_ALG,
    nonce: base64(blob.nonce),
    tag: base64(blob.tag),
    ciphertext: base64(blob.ciphertext),
  }
}

function parseSealed(value: unknown): SealedBlob {
  if (!isRecord(value) || value.alg !== AES_ALG) throw corruptKeyFile()
  const nonce = decodeBase64(value.nonce)
  const tag = decodeBase64(value.tag)
  if (nonce.length !== 12 || tag.length !== 16) throw corruptKeyFile()
  return { ciphertext: decodeBase64(value.ciphertext), nonce, tag }
}

/**
 * Serialize a protector blob into the key file's `R_cipher` object.
 *
 * The passphrase protector's blob is split into nonce/tag/ciphertext so the file
 * exposes the same AES-256-GCM shape as `MK_cipher`; opaque OS blobs are stored
 * as one base64 `ciphertext` tagged with the protector kind.
 */
function encodeProtected(kind: ProtectorKind, blob: Buffer): CipherJson {
  if (kind !== 'passphrase') {
    if (!Buffer.isBuffer(blob) || blob.length === 0) {
      throw new VaultError('protector-failed')
    }
    return { alg: kind, ciphertext: base64(blob) }
  }
  const headerBytes = PROTECTED_BLOB_LAYOUT.nonce + PROTECTED_BLOB_LAYOUT.tag
  if (blob.length <= headerBytes) throw new VaultError('protector-failed')
  return {
    alg: AES_ALG,
    nonce: base64(blob.subarray(0, PROTECTED_BLOB_LAYOUT.nonce)),
    tag: base64(blob.subarray(PROTECTED_BLOB_LAYOUT.nonce, headerBytes)),
    ciphertext: base64(blob.subarray(headerBytes)),
  }
}

/** Rebuild the protector's wire blob from `R_cipher`. */
function decodeProtected(kind: ProtectorKind, value: unknown): Buffer {
  if (kind === 'passphrase') {
    const sealed = parseSealed(value)
    return Buffer.concat([sealed.nonce, sealed.tag, sealed.ciphertext])
  }
  if (!isRecord(value) || value.alg !== kind) throw corruptKeyFile()
  return decodeBase64(value.ciphertext)
}

function parseScryptParams(value: unknown): ScryptParams {
  if (!isRecord(value)) throw corruptKeyFile()
  const { N, r, p } = value
  if (
    !Number.isInteger(N) ||
    (N as number) < 2 ||
    (N as number) > 1_048_576 ||
    ((N as number) & ((N as number) - 1)) !== 0 ||
    !Number.isInteger(r) ||
    (r as number) < 1 ||
    !Number.isInteger(p) ||
    (p as number) < 1
  ) {
    throw corruptKeyFile()
  }
  const salt = decodeBase64(value.salt)
  if (salt.length < 8) throw corruptKeyFile()
  return { N: N as number, r: r as number, p: p as number, salt }
}

/**
 * Rebuild a key file from its parsed form plus a freshly derived write key.
 *
 * Used when unlocking a pre-v0.8.1 file: every stored field is reproduced
 * byte-for-byte (the protector blob is re-encoded in its own wire layout) and
 * only `write_key` is added.
 */
function keyFileJsonFromParsed(
  file: ParsedKeyFile,
  writePublicRaw: Buffer,
  writeMacBytes: Buffer,
  writeGuardBlob?: Buffer,
  writeGuardMacBytes?: Buffer,
): KeyFileJson {
  return {
    version: KEY_FILE_VERSION,
    kdf: KDF_NAME,
    kdf_params: {
      N: file.params.N,
      r: file.params.r,
      p: file.params.p,
      salt: base64(file.params.salt),
    },
    R_cipher: encodeProtected(file.bindingKind, file.recoveryCipher),
    MK_cipher: encodeSealed(file.masterCipher),
    device_binding: { kind: file.bindingKind, source: file.bindingSource, id: file.bindingId },
    write_key: {
      alg: WRITE_KEY_ALG,
      public: base64(writePublicRaw),
      mac: base64(writeMacBytes),
      ...(writeGuardBlob === undefined || writeGuardMacBytes === undefined
        ? {}
        : {
            guard: encodeProtected(file.bindingKind, writeGuardBlob),
            guard_mac: base64(writeGuardMacBytes),
          }),
    },
  }
}

function parseKeyFile(raw: string): ParsedKeyFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw corruptKeyFile()
  }
  if (!isRecord(parsed) || parsed.version !== KEY_FILE_VERSION || parsed.kdf !== KDF_NAME) {
    throw corruptKeyFile()
  }

  const binding = parsed.device_binding
  if (!isRecord(binding)) throw corruptKeyFile()
  const kind = binding.kind
  if (kind !== 'dpapi' && kind !== 'passphrase' && kind !== 'memory') throw corruptKeyFile()
  const source = binding.source
  if (source !== 'machine-guid' && source !== 'host-fallback') throw corruptKeyFile()
  if (typeof binding.id !== 'string' || !/^[0-9a-f]{16}$/.test(binding.id)) {
    throw corruptKeyFile()
  }

  let writePublic: Buffer | undefined
  let writeMac: Buffer | undefined
  let writeGuard: Buffer | undefined
  let writeGuardMac: Buffer | undefined
  if (parsed.write_key !== undefined) {
    const writeKey = parsed.write_key
    if (!isRecord(writeKey) || writeKey.alg !== WRITE_KEY_ALG) throw corruptKeyFile()
    writePublic = decodeBase64(writeKey.public)
    writeMac = decodeBase64(writeKey.mac)
    if (writePublic.length !== 32 || writeMac.length !== 32) throw corruptKeyFile()
    if (writeKey.guard !== undefined) {
      writeGuard = decodeProtected(kind, writeKey.guard)
      writeGuardMac = decodeBase64(writeKey.guard_mac)
      if (writeGuardMac.length !== 32) throw corruptKeyFile()
    }
  }

  return {
    params: parseScryptParams(parsed.kdf_params),
    bindingKind: kind,
    bindingSource: source,
    bindingId: binding.id,
    recoveryCipher: decodeProtected(kind, parsed.R_cipher),
    masterCipher: parseSealed(parsed.MK_cipher),
    ...(writePublic === undefined ? {} : { writePublic, writeMac }),
    ...(writeGuard === undefined ? {} : { writeGuard, writeGuardMac }),
  }
}

/**
 * Read and validate the key file; `undefined` when it does not exist yet.
 *
 * A key path that exists but is not a regular file — a directory, a device, or
 * a path whose parent is a regular file — is an unusable vault location, not a
 * corrupt key file: report `protector-failed`. Only readable content that is not
 * a valid key file is `corrupt-keyfile`. The distinction has to be made with
 * `stat` rather than the read error code, because reading a directory reports
 * `EISDIR` on POSIX, `EPERM` on Windows, and a parent that is a file reports
 * `ENOTDIR` on POSIX but `ENOENT` on Windows.
 */
function readKeyFile(path: string): ParsedKeyFile | undefined {
  let stats: Stats | undefined
  try {
    stats = statSync(path, { throwIfNoEntry: false })
  } catch {
    // A key path whose parent is a regular file fails here on POSIX; Windows
    // reports that state as a missing file and `ensureDataDir` rejects it later.
    throw new VaultError('protector-failed', 'the vault key file path is unusable')
  }
  if (stats === undefined) return undefined
  if (!stats.isFile()) {
    throw new VaultError('protector-failed', 'the vault key file path is not a regular file')
  }

  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // The file can disappear between the stat and the read; that is still the
    // "not initialized yet" state rather than corruption.
    if (code === 'ENOENT') return undefined
    if (code === 'EISDIR' || code === 'ENOTDIR') {
      throw new VaultError('protector-failed', 'the vault key file path is unusable')
    }
    throw new VaultError('corrupt-keyfile', 'the vault key file cannot be read')
  }
  return parseKeyFile(raw)
}

/** Write the key file atomically with an owner-only mode where supported. */
function writeKeyFile(path: string, file: KeyFileJson): void {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  } catch {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file may never have been created; nothing to clean up.
    }
    throw new VaultError('protector-failed', 'the vault key file could not be written')
  }
}

/** Short, non-secret device binding tag stored in the key file. */
function bindingId(machineSecret: Buffer): string {
  return createHash('sha256').update(machineSecret).digest('hex').slice(0, 16)
}

/**
 * HKDF salt of the documented v1 formula: the persisted binding source and id as
 * bytes. Keeping the source in the salt is what makes the binding reproducible.
 */
function bindingBytes(source: DeviceBindingSource, id: string): Buffer {
  return Buffer.from(`${source}:${id}`, 'utf8')
}

/**
 * Wrap the master key under the wrapping key (internal use only).
 *
 * Thin, named wrapper around the AEAD call so the key-file formula is readable
 * and reviewable. T15 needs only `Vault.sealEntry/openEntry`; this export exists
 * to match the task interface and to make the wrapping step testable.
 *
 * @param wrappingKey 32-byte `KW` derived from the passphrase, `R` and binding.
 * @param masterKey 32-byte vault master key.
 * @returns The sealed master key stored as `MK_cipher`.
 */
export function encryptMK(wrappingKey: Buffer, masterKey: Buffer): SealedBlob {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new VaultCryptoError('invalid-params', 'the vault master key must be a 32-byte buffer')
  }
  return seal(wrappingKey, masterKey, MK_AAD)
}

/**
 * Open the wrapped master key (internal use only).
 *
 * @param wrappingKey 32-byte `KW`.
 * @param blob `MK_cipher` from the key file.
 * @returns The 32-byte master key.
 * @throws {VaultCryptoError} `auth-failed` on a wrong wrapping key.
 */
export function decryptMK(wrappingKey: Buffer, blob: SealedBlob): Buffer {
  const masterKey = open(wrappingKey, blob, MK_AAD)
  if (masterKey.length !== 32) {
    zeroize(masterKey)
    throw new VaultCryptoError('invalid-params', 'the sealed vault master key has the wrong size')
  }
  return masterKey
}

/**
 * Seal a vault entry secret with the master key.
 *
 * @param mk 32-byte master key.
 * @param secret Plaintext secret.
 * @param aad Additional authenticated data, e.g. `vault:<entryId>:v1`.
 * @returns The sealed blob stored in `vault_entries`.
 */
export function sealEntry(mk: Buffer, secret: string, aad: Buffer): SealedBlob {
  const plaintext = Buffer.from(secret, 'utf8')
  try {
    return seal(mk, plaintext, aad)
  } finally {
    zeroize(plaintext)
  }
}

/**
 * Open a sealed vault entry secret.
 *
 * @param mk 32-byte master key.
 * @param blob Blob returned by {@link sealEntry}.
 * @param aad The same additional data used when sealing.
 * @returns The plaintext secret.
 * @throws {VaultCryptoError} `auth-failed` when the key or AAD does not match.
 */
export function openEntry(mk: Buffer, blob: SealedBlob, aad: Buffer): string {
  const plaintext = open(mk, blob, aad)
  try {
    return plaintext.toString('utf8')
  } finally {
    zeroize(plaintext)
  }
}

/**
 * Validate one secret against the configured size ceiling.
 *
 * T15 calls this before `sealEntry` so an oversized `vault_add` fails with a
 * readable error instead of filling a row with an unbounded blob.
 *
 * @param secret Secret text or bytes about to be sealed.
 * @param maxEntryBytes Configured maximum (`config.vault.maxEntryBytes`).
 * @returns The secret's UTF-8 byte length.
 * @throws {TypeError} when `secret` is neither a string nor a buffer.
 * @throws {RangeError} when the maximum is invalid or the secret exceeds it.
 */
export function assertEntrySize(secret: string | Buffer, maxEntryBytes: number): number {
  if (typeof secret !== 'string' && !Buffer.isBuffer(secret)) {
    throw new TypeError('a vault entry must be a string or a buffer')
  }
  if (!Number.isInteger(maxEntryBytes) || maxEntryBytes < 0) {
    throw new RangeError('maxEntryBytes must be a non-negative integer')
  }
  const bytes = typeof secret === 'string' ? Buffer.byteLength(secret, 'utf8') : secret.length
  if (bytes > maxEntryBytes) {
    throw new RangeError(
      `the vault entry is ${bytes} bytes, exceeding the configured maximum of ${maxEntryBytes} bytes`,
    )
  }
  return bytes
}

/**
 * Cheap synchronous probe of a key file for the first status render.
 *
 * Before the asynchronous protector unwrap finishes, a vault instance has no
 * write public key in memory; the guarded blocks on disk are what make a
 * locked write possible. The guard MAC is not verified here (that needs the
 * protector), so this answers "a locked write may work", not "it is ready".
 * A corrupt guard is reported by the write path and by `writeKeyAvailable`
 * once `writeKeyFailed` is set.
 *
 * @param dataDir Directory holding `vault-key.json`.
 * @returns `true` when the file carries a non-passphrase guarded write key.
 */
export function writeKeyAvailableInKeyFile(dataDir: string): boolean {
  try {
    const file = readKeyFile(join(dataDir, VAULT_KEY_FILE))
    return (
      file !== undefined &&
      file.bindingKind !== 'passphrase' &&
      file.writePublic !== undefined &&
      file.writeMac !== undefined &&
      file.writeGuard !== undefined &&
      file.writeGuardMac !== undefined
    )
  } catch {
    return false
  }
}

/**
 * Create the vault facade for one data directory.
 *
 * Nothing happens until {@link Vault.unlock}/{@link Vault.initialize} is called.
 * A key file records the protector and the machine-binding source, so later
 * unlock attempts follow the file rather than the current configuration; only
 * initialization consults `cfg.keyProtector` and `deps.device`.
 *
 * @param dataDir Directory that holds `vault-key.json` (the memory data directory).
 * @param cfg Protector and auto-lock configuration.
 * @param deps Optional machine-identity, protector, size-guard and log seams.
 * @returns The vault facade.
 */
export function createVault(dataDir: string, cfg: VaultConfig, deps: CreateVaultDeps = {}): Vault {
  const keyPath = join(dataDir, VAULT_KEY_FILE)
  const lockPath = join(dataDir, VAULT_KEY_LOCK_FILE)
  const configuredAutoLock = cfg.autoLockMinutes
  const autoLockMinutes =
    typeof configuredAutoLock === 'number' && Number.isFinite(configuredAutoLock)
      ? configuredAutoLock
      : DEFAULT_AUTO_LOCK_MINUTES
  const autoLockMs = autoLockMinutes > 0 ? autoLockMinutes * 60_000 : 0

  /** Fixed identity for tests/adapters; production resolves the OS identity. */
  const fixedDevice: DeviceIdentity | undefined =
    deps.device === undefined
      ? undefined
      : { source: deps.device.source, secret: Buffer.from(deps.device.secret) }

  /**
   * The protector object reused across lock/unlock. Only needed for injected
   * protectors and the test-only memory protector (its token map lives in the
   * instance); passphrase/DPAPI protectors are recreated from the file each time.
   */
  const configuredProtector: KeyProtector | undefined =
    deps.protector ?? (cfg.keyProtector === 'memory' ? memoryProtector() : undefined)

  let masterKey: Buffer | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let effectiveKind: ProtectorKind | undefined =
    cfg.keyProtector === 'passphrase' || cfg.keyProtector === 'memory'
      ? cfg.keyProtector
      : undefined
  let degradation: VaultDegradation | undefined
  /**
   * Write public key of this vault, once the key file carries one.
   *
   * Not secret and deliberately retained across lock(): locked writes need it,
   * and dropping it would make `writeKeyAvailable()` flap for no security gain.
   */
  let writePublic: Buffer | undefined
  /**
   * One-shot load of the protector-wrapped write key while locked (v0.8.1 audit fix).
   *
   * The OS protector (DPAPI) unwraps without the master key, which is what makes
   * locked writes survive a restart. A passphrase-protected file cannot be
   * unwrapped while locked, so it stays `write-unavailable` until an unlock.
   */
  let writeKeyReady: Promise<void> | undefined
  /**
   * Whether the latest prime attempt failed rather than merely finding no key.
   *
   * Kept apart from `writeKeyReady` so the status probe can answer `false`
   * after a failed unwrap instead of trusting the guarded file on disk; the
   * next locked write clears both and retries, because the OS protector may
   * have been transiently unavailable (v0.8.1 re-audit).
   */
  let writeKeyFailed = false

  function warn(message: string): void {
    try {
      deps.logger?.warn(message)
    } catch {
      // Logging must never become the failure it reports.
    }
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function lock(): void {
    clearTimer()
    zeroize(masterKey)
    masterKey = undefined
    // The protector (and, for the passphrase protector, its passphrase closure)
    // is local to initialize/unlock and is not retained after the master key is
    // derived, so this drops the only long-lived secret state. Callers that
    // injected `deps.protector` own that object themselves.
  }

  function armAutoLock(): void {
    clearTimer()
    if (autoLockMs <= 0) return
    const pending = setTimeout(() => {
      timer = undefined
      lock()
    }, autoLockMs)
    // A pending auto-lock must never keep the DSH process alive on shutdown.
    pending.unref()
    timer = pending
  }

  /** Entry activity counts as vault activity: restart the idle countdown. */
  function touch(): void {
    if (masterKey === undefined) return
    armAutoLock()
  }

  function ensureDataDir(): void {
    try {
      mkdirSync(dataDir, { recursive: true })
    } catch {
      throw new VaultError('protector-failed', 'the vault data directory cannot be created')
    }
  }

  async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms)
    })
  }

  /**
   * Serialize first-time initialization across processes with the shared file
   * lock. A concurrent initializer that loses the race re-reads the key file and
   * unlocks it instead of writing a second one.
   */
  async function withInitLock<T>(task: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + INIT_LOCK_TIMEOUT_MS
    for (;;) {
      let handle: FileLock
      try {
        handle = await acquireFileLock(lockPath)
      } catch (error) {
        if (error instanceof LockBusyError && Date.now() < deadline) {
          await delay(INIT_LOCK_RETRY_MS)
          continue
        }
        throw new VaultError(
          'protector-failed',
          'the vault initialization lock could not be acquired',
        )
      }
      try {
        return await task()
      } finally {
        try {
          await handle.release()
        } catch {
          // Stale reclamation (pid/mtime) cleans up a lock release we could not do.
        }
      }
    }
  }

  function initIdentity(): DeviceIdentity {
    if (fixedDevice !== undefined) {
      return { source: fixedDevice.source, secret: Buffer.from(fixedDevice.secret) }
    }
    return deviceIdentity()
  }

  function unlockIdentity(file: ParsedKeyFile): DeviceIdentity {
    if (fixedDevice !== undefined) {
      return { source: fixedDevice.source, secret: Buffer.from(fixedDevice.secret) }
    }
    const identity = deviceIdentityForSource(file.bindingSource)
    if (identity === undefined) {
      throw new VaultError(
        'device-mismatch',
        "the vault key file is bound to this machine's MachineGuid, which cannot be read right now; retry when the registry is available",
      )
    }
    return identity
  }

  function hasExistingEntries(): boolean {
    if (deps.hasEntries === undefined) return false
    try {
      return deps.hasEntries() === true
    } catch {
      // Uncertainty must not trigger a silent re-initialization.
      return true
    }
  }

  function initialParams(): ScryptParams {
    return {
      N: deps.scrypt?.N ?? DEFAULT_SCRYPT_N,
      r: deps.scrypt?.r ?? DEFAULT_SCRYPT_R,
      p: deps.scrypt?.p ?? DEFAULT_SCRYPT_P,
      salt: randomBytes(32),
    }
  }

  function protectorFromConfig(passphrase: string, params: ScryptParams): KeyProtector {
    if (configuredProtector !== undefined) return configuredProtector
    if (cfg.keyProtector === 'passphrase') return passphraseProtector(passphrase, params)
    return dpapiProtector()
  }

  function protectorForUnlock(
    kind: ProtectorKind,
    passphrase: string,
    params: ScryptParams,
  ): KeyProtector {
    if (kind === 'passphrase') return passphraseProtector(passphrase, params)
    if (configuredProtector !== undefined && configuredProtector.kind === kind) {
      return configuredProtector
    }
    if (kind === 'dpapi') return dpapiProtector()
    // The test-only memory protector can only unwrap tokens of its own instance.
    return memoryProtector()
  }

  /** Write a fresh key file; caller holds the initialization lock. */
  async function createKeyFile(passphrase: string): Promise<void> {
    const params = initialParams()
    const identity = initIdentity()
    const id = bindingId(identity.secret)
    const mk = randomBytes(32)
    const recovery = randomBytes(32)
    let degraded = false

    try {
      const chosen = protectorFromConfig(passphrase, params)
      if (chosen.kind !== 'dpapi' && chosen.kind !== 'passphrase' && chosen.kind !== 'memory') {
        throw new VaultError(
          'protector-failed',
          'this build supports the dpapi, passphrase and memory key protectors only',
        )
      }
      let protector: KeyProtector = chosen
      let protectorKind: ProtectorKind = chosen.kind
      let recoveryCipher: Buffer
      try {
        recoveryCipher = await chosen.protect(recovery)
      } catch (error) {
        const unavailable =
          chosen.kind === 'dpapi' &&
          error instanceof VaultProtectorError &&
          error.code === 'unavailable'
        if (!unavailable) {
          // `protect-failed` is retryable (a transient DPAPI helper failure):
          // fail initialization with a readable error instead of silently
          // writing a passphrase-only key file the user never chose.
          throw new VaultError(
            'protector-failed',
            error instanceof VaultProtectorError && error.code === 'protect-failed'
              ? 'the vault recovery key could not be protected by the operating-system protector; retry when it is available'
              : undefined,
          )
        }
        // DPAPI is not usable here (no PowerShell helper, no ProtectedData):
        // degrade to the pure-JS passphrase protector, record that kind and
        // expose the downgrade instead of pretending OS protection happened.
        protector = passphraseProtector(passphrase, params)
        protectorKind = 'passphrase'
        degraded = true
        try {
          recoveryCipher = await protector.protect(recovery)
        } catch {
          throw new VaultError('protector-failed')
        }
      }

      let pKey: Buffer | undefined
      let ikm: Buffer | undefined
      let wrappingKey: Buffer | undefined
      try {
        pKey = scryptKey(passphrase, params)
        ikm = Buffer.concat([recovery, pKey])
        wrappingKey = hkdf(ikm, bindingBytes(identity.source, id), KDF_INFO)
        const masterCipher = encryptMK(wrappingKey, mk)
        // v0.8.1: derive the ready-write public key now so a fresh vault can
        // accept locked writes from its first lock.
        const writePair = deriveWriteKeyPair(mk)
        let writeMacBytes: Buffer
        try {
          writeMacBytes = writeKeyMac(mk, writePair.publicRaw)
        } finally {
          zeroize(writePair.privateRaw)
        }
        // The guard is a random 32-byte key wrapped by the KeyProtector. Locked
        // code unwraps it through the OS protector, then verifies guard_mac
        // before trusting the public key (the MK MAC cannot be checked while
        // locked). This is what makes locked writes survive a restart safely.
        let writeGuard: Buffer | undefined
        let writeGuardMacBytes: Buffer | undefined
        const guardKey = randomBytes(32)
        try {
          writeGuard = await protector.protect(guardKey)
          writeGuardMacBytes = writeKeyGuardMac(guardKey, writePair.publicRaw, writeMacBytes)
        } catch {
          // Without it the vault still unlocks; locked writes are then only
          // available in the process that performed the unlock.
        } finally {
          zeroize(guardKey)
        }
        const file: KeyFileJson = {
          version: KEY_FILE_VERSION,
          kdf: KDF_NAME,
          kdf_params: {
            N: params.N,
            r: params.r,
            p: params.p,
            salt: base64(params.salt),
          },
          R_cipher: encodeProtected(protectorKind, recoveryCipher),
          MK_cipher: encodeSealed(masterCipher),
          device_binding: { kind: protectorKind, source: identity.source, id },
          write_key: {
            alg: WRITE_KEY_ALG,
            public: base64(writePair.publicRaw),
            mac: base64(writeMacBytes),
            ...(writeGuard === undefined || writeGuardMacBytes === undefined
              ? {}
              : {
                  guard: encodeProtected(protectorKind, writeGuard),
                  guard_mac: base64(writeGuardMacBytes),
                }),
          },
        }
        writeKeyFile(keyPath, file)
        writePublic = writePair.publicRaw
      } catch (error) {
        if (error instanceof VaultError) throw error
        if (error instanceof VaultCryptoError && error.code === 'invalid-params') {
          throw new VaultError(
            'protector-failed',
            'the configured scrypt parameters are invalid for this platform',
          )
        }
        throw new VaultError('protector-failed')
      } finally {
        zeroize(pKey)
        zeroize(ikm)
        zeroize(wrappingKey)
      }

      // Ownership of mk moves into the closure; everything else is zeroized.
      masterKey = mk
      effectiveKind = protectorKind
      if (degraded) {
        degradation = {
          code: 'protector-fallback',
          requested: 'dpapi',
          effective: 'passphrase',
          message: DEGRADATION_MESSAGE,
        }
        warn(DEGRADATION_MESSAGE)
      }
      armAutoLock()
    } catch (error) {
      zeroize(mk)
      throw error instanceof VaultError ? error : new VaultError('protector-failed')
    } finally {
      zeroize(recovery)
    }
  }

  /**
   * Initialize while holding the cross-process lock. Returns `true` when this
   * call wrote the key file, `false` when another process (or an earlier call)
   * already had one, which is then unlocked with the same passphrase.
   */
  async function initializeInternal(passphrase: string): Promise<boolean> {
    lock()
    ensureDataDir()
    return withInitLock(async () => {
      const existing = readKeyFile(keyPath)
      if (existing !== undefined) {
        await unlockFile(existing, passphrase)
        return false
      }
      await createKeyFile(passphrase)
      return true
    })
  }

  /**
   * Adopt the write key of a just-unlocked key file.
   *
   * A key file written before v0.8.1 has none: derive it now and persist it, so
   * the next lock still accepts new entries. A persistence failure does not
   * fail the unlock; it only leaves locked writes unavailable until a later
   * unlock can write the file. A MAC that does not match the master key means
   * the public key was replaced: refuse the unlock rather than trust it.
   */
  async function applyWriteKey(
    file: ParsedKeyFile,
    mk: Buffer,
    protector: KeyProtector,
  ): Promise<void> {
    if (file.writePublic !== undefined && file.writeMac !== undefined) {
      if (!verifyWriteKeyMac(mk, file.writePublic, file.writeMac)) {
        masterKey = undefined
        zeroize(mk)
        throw new VaultError(
          'corrupt-keyfile',
          'the vault write key is not bound to this master key',
        )
      }
      writePublic = file.writePublic
      writeKeyFailed = false
      if (file.writeGuard !== undefined && file.writeGuardMac !== undefined) {
        try {
          const guard = await protector.unprotect(file.writeGuard)
          try {
            if (
              guard.length === 32 &&
              verifyWriteKeyGuardMac(guard, file.writePublic, file.writeMac, file.writeGuardMac)
            ) {
              return
            }
          } finally {
            zeroize(guard)
          }
        } catch {
          // Fall through and rewrite a usable guarded copy.
        }
      }
      await persistWriteKey(file, file.writePublic, file.writeMac, protector)
      return
    }
    const pair = deriveWriteKeyPair(mk)
    let mac: Buffer
    try {
      mac = writeKeyMac(mk, pair.publicRaw)
    } finally {
      zeroize(pair.privateRaw)
    }
    writePublic = pair.publicRaw
    await persistWriteKey(file, pair.publicRaw, mac, protector)
  }

  /**
   * Load the write public key from the protected copy.
   *
   * One attempt is memoized while it runs, but a failure is not permanent:
   * {@link ensureWriteKey} drops the memo so the next write retries. A
   * transient DPAPI timeout, a key file another process just repaired, or a
   * helper that was briefly unavailable must not disable locked writes for the
   * lifetime of this process (v0.8.1 re-audit).
   */
  function primeWriteKey(): Promise<void> {
    if (writeKeyReady !== undefined) return writeKeyReady
    writeKeyFailed = false
    writeKeyReady = (async () => {
      if (writePublic !== undefined || masterKey !== undefined) return
      let file: ParsedKeyFile | undefined
      try {
        file = readKeyFile(keyPath)
      } catch {
        writeKeyFailed = true
        return
      }
      if (
        file === undefined ||
        file.writeGuard === undefined ||
        file.writeGuardMac === undefined ||
        file.writePublic === undefined ||
        file.writeMac === undefined
      ) {
        return
      }
      // The passphrase protector needs the passphrase, which by definition is
      // absent while locked. Only OS-bound protectors can prime.
      if (file.bindingKind === 'passphrase') return
      try {
        const protector = protectorForUnlock(file.bindingKind, '', file.params)
        const guard = await protector.unprotect(file.writeGuard)
        try {
          if (
            guard.length !== 32 ||
            !verifyWriteKeyGuardMac(guard, file.writePublic, file.writeMac, file.writeGuardMac)
          ) {
            // A swapped or corrupt guard is unusable until an unlock rewrites
            // it; report unavailable rather than trusting the file on disk.
            writeKeyFailed = true
            return
          }
          // The MK-bound MAC is verified at the next unlock; here the guard MAC
          // proves the public key was not swapped (see `KeyFileJson.write_key`).
          writePublic = Buffer.from(file.writePublic)
        } finally {
          zeroize(guard)
        }
      } catch {
        // Stay unavailable for this attempt; `ensureWriteKey` retries later.
        writeKeyFailed = true
      }
    })()
    return writeKeyReady
  }

  /**
   * Await the protected write key, retrying an attempt that already failed.
   *
   * The memoized promise is kept on success and on the two permanent-while-
   * locked cases (a passphrase-protected file and a file without a guarded
   * write key). A failed unwrap is cleared so the next write tries again.
   */
  async function ensureWriteKey(): Promise<void> {
    if (writePublic !== undefined || masterKey !== undefined) return
    if (writeKeyFailed) {
      writeKeyReady = undefined
      writeKeyFailed = false
    }
    await primeWriteKey()
    if (writePublic === undefined) {
      // No key was found, or the attempt failed. Do not memoize the failure:
      // the key file may gain a guard (another process unlocked), or the OS
      // protector may recover.
      writeKeyReady = undefined
    }
  }

  /**
   * Persist the write key block, including its protector-wrapped copy.
   *
   * Best effort: a failed write never fails the unlock. Without the protected
   * copy locked writes work only in this process; the next unlock retries.
   */
  async function persistWriteKey(
    file: ParsedKeyFile,
    publicRaw: Buffer,
    mac: Buffer,
    protector: KeyProtector,
  ): Promise<void> {
    let guardBlob: Buffer | undefined
    let guardMacBytes: Buffer | undefined
    const guardKey = randomBytes(32)
    try {
      guardBlob = await protector.protect(guardKey)
      guardMacBytes = writeKeyGuardMac(guardKey, publicRaw, mac)
    } catch {
      // Locked writes stay unavailable after a restart until a later unlock.
    } finally {
      zeroize(guardKey)
    }
    try {
      writeKeyFile(
        keyPath,
        keyFileJsonFromParsed(file, publicRaw, mac, guardBlob, guardMacBytes),
      )
    } catch {
      // Unlock stays valid; locked writes report write-unavailable instead.
    }
  }

  /** Unlock from an already parsed key file; the in-memory state is replaced. */
  async function unlockFile(file: ParsedKeyFile, passphrase: string): Promise<void> {
    const identity = unlockIdentity(file)
    if (bindingId(identity.secret) !== file.bindingId) {
      throw new VaultError('device-mismatch')
    }

    const protector = protectorForUnlock(file.bindingKind, passphrase, file.params)
    let recovery: Buffer | undefined
    try {
      recovery = await protector.unprotect(file.recoveryCipher)
    } catch {
      // The passphrase protector encodes the passphrase check itself, so a
      // failure there means a wrong passphrase. OS protectors fail when the
      // machine/user changed or the OS key store is unavailable.
      if (file.bindingKind === 'passphrase') throw new VaultError('wrong-passphrase')
      throw new VaultError(
        'device-mismatch',
        'the operating-system key protector could not unwrap the vault recovery key',
      )
    }
    if (recovery === undefined) throw new VaultError('device-mismatch')

    let mk: Buffer | undefined
    let pKey: Buffer | undefined
    let ikm: Buffer | undefined
    let wrappingKey: Buffer | undefined
    try {
      pKey = scryptKey(passphrase, file.params)
      ikm = Buffer.concat([recovery, pKey])
      wrappingKey = hkdf(ikm, bindingBytes(file.bindingSource, file.bindingId), KDF_INFO)
      mk = decryptMK(wrappingKey, file.masterCipher)
    } catch (error) {
      if (error instanceof VaultError) throw error
      // The file's KDF parameters were validated when parsed, so an invalid
      // parameter failure means the file disagrees with itself: corrupt, not a
      // wrong passphrase.
      if (error instanceof VaultCryptoError && error.code === 'invalid-params') {
        throw new VaultError('corrupt-keyfile')
      }
      throw new VaultError('wrong-passphrase')
    } finally {
      zeroize(pKey)
      zeroize(ikm)
      zeroize(wrappingKey)
      zeroize(recovery)
    }
    if (mk === undefined) throw new VaultError('wrong-passphrase')

    masterKey = mk
    effectiveKind = file.bindingKind
    await applyWriteKey(file, mk, protector)
    armAutoLock()
  }

  async function initialize(passphrase: string): Promise<void> {
    await initializeInternal(passphrase)
  }

  async function unlock(passphrase: string): Promise<void> {
    lock()
    const file = readKeyFile(keyPath)
    if (file !== undefined) {
      await unlockFile(file, passphrase)
      return
    }

    if (hasExistingEntries()) {
      // Another process may have initialized between our read and this check;
      // re-read once before declaring the vault uninitialized.
      const appeared = readKeyFile(keyPath)
      if (appeared !== undefined) {
        await unlockFile(appeared, passphrase)
        return
      }
      throw new VaultError(
        'not-initialized',
        'the vault key file is missing but the vault already holds entries; restore the key file or initialize explicitly',
      )
    }

    const created = await initializeInternal(passphrase)
    if (created) {
      warn(
        'the vault key file was missing and the vault was empty; a new empty vault was initialized',
      )
    }
  }

  function requireMasterKey(): Buffer {
    if (masterKey === undefined) throw new VaultError('locked')
    return masterKey
  }

  return {
    initialize,
    unlock,
    lock,
    isUnlocked: () => masterKey !== undefined,
    isInitialized: () => existsSync(keyPath),
    get protectorKind() {
      return effectiveKind
    },
    get degradation() {
      return degradation
    },
    writeKeyAvailable: () => {
      if (writePublic !== undefined) return true
      // A failed unwrap is a definite no until the next write retries it; a
      // guarded file that has not been unwrapped yet is a "yes, in a moment".
      if (writeKeyFailed) return false
      void primeWriteKey()
      return writeKeyAvailableInKeyFile(dataDir)
    },
    async prepareLockedWrite(): Promise<void> {
      await ensureWriteKey()
    },
    sealEntry(secret: string, aad: Buffer): SealedBlob {
      const blob = sealEntry(requireMasterKey(), secret, aad)
      touch()
      return blob
    },
    openEntry(blob: SealedBlob, aad: Buffer): string {
      const secret = openEntry(requireMasterKey(), blob, aad)
      touch()
      return secret
    },
    fingerprint(secret: string): string {
      return fingerprintOf(requireMasterKey(), secret)
    },
    async sealEntryWhileLocked(secret: string, aad: Buffer): Promise<WriteSealedBlob> {
      if (writePublic === undefined) await ensureWriteKey()
      if (writePublic === undefined && masterKey !== undefined) {
        // An unlocked vault can always derive the public half; a key file from
        // an older build may not have persisted it yet.
        const pair = deriveWriteKeyPair(masterKey)
        zeroize(pair.privateRaw)
        writePublic = pair.publicRaw
      }
      if (writePublic === undefined) throw new VaultError('write-unavailable')
      const plaintext = Buffer.from(secret, 'utf8')
      try {
        return sealToPublicKey(writePublic, plaintext, aad)
      } finally {
        zeroize(plaintext)
      }
    },
    openWriteSealedEntry(blob: SealedBlob, epk: Buffer, aad: Buffer): string {
      const pair = deriveWriteKeyPair(requireMasterKey())
      try {
        const plaintext = openWithWriteKey(pair.privateRaw, blob, epk, aad)
        try {
          return plaintext.toString('utf8')
        } finally {
          zeroize(plaintext)
        }
      } finally {
        zeroize(pair.privateRaw)
      }
    },
  }
}
