/**
 * Vault key lifecycle: initialization, unlock, auto-lock and key-file format
 * (design §11.2, Q1=B "machine binding + passphrase").
 *
 * Key hierarchy:
 *
 * ```text
 * MK        random 32 B master key; encrypts every vault entry
 * R         random 32 B recovery key; wrapped by the KeyProtector
 * P_key     scrypt(passphrase, kdf_params)           (N=2^15, r=8, p=1)
 * KW        HKDF-SHA256(ikm = P_key, salt = R, info = 'dsh-memory-vault-v1')
 * MK_cipher seal(KW, MK, aad = 'mk:v1')
 * R_cipher  keyProtector.protect(R)                  (DPAPI ... or passphrase KEK)
 * ```
 *
 * `vault-key.json` stores only `R_cipher` and `MK_cipher`, the KDF parameters and
 * a device binding. Unlocking therefore needs both this machine (DPAPI unwrap or
 * the binding tag) and the passphrase; a stolen file or a swapped disk cannot be
 * decrypted on its own. `MK` lives only in this closure and is zeroized by
 * {@link Vault.lock}.
 *
 * The file also records the protector kind so a key file written with the
 * passphrase fallback is unlocked through the passphrase protector even when the
 * current configuration asks for DPAPI (and vice versa).
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AES_ALG,
  DEFAULT_SCRYPT_N,
  DEFAULT_SCRYPT_P,
  DEFAULT_SCRYPT_R,
  VaultCryptoError,
  deviceSecret,
  hkdf,
  open,
  randomBytes,
  scryptKey,
  seal,
  zeroize,
} from './crypto.ts'
import type { ScryptParams, SealedBlob } from './crypto.ts'
import {
  VaultProtectorError,
  dpapiProtector,
  memoryProtector,
  passphraseProtector,
  PROTECTED_BLOB_LAYOUT,
} from './keyprotector.ts'
import type { KeyProtector } from './keyprotector.ts'

/** Name of the vault key file inside the memory data directory. */
export const VAULT_KEY_FILE = 'vault-key.json'

/** On-disk format version of `vault-key.json`. */
const KEY_FILE_VERSION = 1

/** KDF name written to the key file. */
const KDF_NAME = 'scrypt'

/** HKDF domain separation label of the wrapping key. */
const KDF_INFO = 'dsh-memory-vault-v1'

/** AAD that binds the wrapped master key to its purpose. */
const MK_AAD = Buffer.from('mk:v1', 'utf8')

/** Default idle minutes before an unlocked vault locks itself. */
const DEFAULT_AUTO_LOCK_MINUTES = 15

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
  /** Idle minutes before the vault locks itself; 0 disables auto-lock. */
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
    default:
      return 'the vault key could not be protected'
  }
}

/**
 * The unlocked vault facade. Only `unlock` and `lock` change state.
 *
 * `sealEntry`/`openEntry` are the convenience layer T15 uses to encrypt stored
 * entries while `MK` never leaves this closure; when locked they throw
 * {@link VaultError} `locked` instead of touching a zeroized key.
 */
export interface Vault {
  /**
   * Unlock the vault, or initialize a new key file when none exists yet.
   *
   * With no `vault-key.json`, the passphrase initializes the vault: fresh `MK`,
   * `R`, salt and KDF parameters are generated, `R` is wrapped by the configured
   * protector and the key file is written. With an existing file, DPAPI (or the
   * passphrase protector) recovers `R`, the passphrase derives `KW` and `KW`
   * opens `MK`.
   *
   * @param passphrase User passphrase.
   * @throws {VaultError} `corrupt-keyfile`, `device-mismatch`, `wrong-passphrase`
   *   or `protector-failed`.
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
  /** Seal a vault entry secret with the in-memory master key. */
  sealEntry(secret: string, aad: Buffer): SealedBlob
  /** Open a sealed vault entry secret with the in-memory master key. */
  openEntry(blob: SealedBlob, aad: Buffer): string
}

/** Optional seams of {@link createVault}. */
export interface CreateVaultDeps {
  /** Machine identity override; defaults to `deviceSecret()`. */
  machineSecret?: Buffer
  /** Key protector override, mainly for tests and platform adapters. */
  protector?: KeyProtector
  /** Clock seam reserved for callers that schedule lock deadlines themselves. */
  now?: () => number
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
  device_binding: { kind: ProtectorKind; id: string }
}

/** A parsed, format-validated key file with its ciphertexts decoded. */
interface ParsedKeyFile {
  params: ScryptParams
  bindingKind: ProtectorKind
  bindingId: string
  /** Protector blob that wraps `R`, in the protector's own wire layout. */
  recoveryCipher: Buffer
  /** AES-256-GCM blob that wraps `MK` under `KW`. */
  masterCipher: SealedBlob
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
  if (typeof binding.id !== 'string' || !/^[0-9a-f]{16}$/.test(binding.id)) {
    throw corruptKeyFile()
  }

  return {
    params: parseScryptParams(parsed.kdf_params),
    bindingKind: kind,
    bindingId: binding.id,
    recoveryCipher: decodeProtected(kind, parsed.R_cipher),
    masterCipher: parseSealed(parsed.MK_cipher),
  }
}

/** Read and validate the key file; `undefined` when it does not exist yet. */
function readKeyFile(path: string): ParsedKeyFile | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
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
 * Seal a vault entry secret with the master key.
 *
 * @param mk 32-byte master key.
 * @param secret Plaintext secret.
 * @param aad Additional authenticated data, e.g. `vault:<entryId>:v1`.
 * @returns The sealed blob stored in `vault_entries`.
 */
export function sealEntry(mk: Buffer, secret: string, aad: Buffer): SealedBlob {
  return seal(mk, Buffer.from(secret, 'utf8'), aad)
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
  return open(mk, blob, aad).toString('utf8')
}

/**
 * Create the vault facade for one data directory.
 *
 * Nothing happens until {@link Vault.unlock} is called: initialization writes the
 * key file, unlocking reads it. A key file records the protector that wrapped
 * `R`, so later unlock attempts follow the file rather than the current
 * configuration; only initialization consults `cfg.keyProtector`.
 *
 * @param dataDir Directory that holds `vault-key.json` (the memory data directory).
 * @param cfg Protector and auto-lock configuration.
 * @param deps Optional machine-secret and protector overrides.
 * @returns The vault facade.
 */
export function createVault(dataDir: string, cfg: VaultConfig, deps: CreateVaultDeps = {}): Vault {
  const keyPath = join(dataDir, VAULT_KEY_FILE)
  const configuredAutoLock = cfg.autoLockMinutes
  const autoLockMinutes =
    typeof configuredAutoLock === 'number' && Number.isFinite(configuredAutoLock)
      ? configuredAutoLock
      : DEFAULT_AUTO_LOCK_MINUTES
  const autoLockMs = autoLockMinutes > 0 ? autoLockMinutes * 60_000 : 0

  let resolvedMachineSecret: Buffer | undefined =
    deps.machineSecret === undefined ? undefined : Buffer.from(deps.machineSecret)
  let masterKey: Buffer | undefined
  let activeProtector: KeyProtector | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let effectiveKind: ProtectorKind | undefined =
    cfg.keyProtector === 'passphrase' || cfg.keyProtector === 'memory'
      ? cfg.keyProtector
      : undefined

  function machineBinding(): string {
    resolvedMachineSecret ??= deviceSecret()
    return bindingId(resolvedMachineSecret)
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
    // R, KW and the derived KEK never outlive their use, so MK is the only
    // long-lived key material to clear here.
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

  function protectorFromConfig(passphrase: string, params: ScryptParams): KeyProtector {
    if (deps.protector !== undefined) return deps.protector
    if (cfg.keyProtector === 'passphrase') return passphraseProtector(passphrase, params)
    if (cfg.keyProtector === 'memory') return memoryProtector()
    return dpapiProtector()
  }

  function protectorForUnlock(
    kind: ProtectorKind,
    passphrase: string,
    params: ScryptParams,
  ): KeyProtector {
    if (kind === 'passphrase') return passphraseProtector(passphrase, params)
    if (deps.protector !== undefined && deps.protector.kind === kind) return deps.protector
    if (kind === 'dpapi') return dpapiProtector()
    // The test-only memory protector can only unwrap tokens of its own instance.
    return activeProtector?.kind === 'memory' ? activeProtector : memoryProtector()
  }

  async function initialize(passphrase: string): Promise<void> {
    const params: ScryptParams = {
      N: DEFAULT_SCRYPT_N,
      r: DEFAULT_SCRYPT_R,
      p: DEFAULT_SCRYPT_P,
      salt: randomBytes(32),
    }
    const mk = randomBytes(32)
    const recovery = randomBytes(32)
    const binding = machineBinding()
    let protector = protectorFromConfig(passphrase, params)
    if (
      protector.kind !== 'dpapi' &&
      protector.kind !== 'passphrase' &&
      protector.kind !== 'memory'
    ) {
      zeroize(mk)
      zeroize(recovery)
      throw new VaultError(
        'protector-failed',
        'this build supports the dpapi, passphrase and memory key protectors only',
      )
    }
    let kind: ProtectorKind = protector.kind

    let recoveryCipher: Buffer
    try {
      recoveryCipher = await protector.protect(recovery)
    } catch (error) {
      const unavailable =
        kind === 'dpapi' &&
        error instanceof VaultProtectorError &&
        error.code === 'unavailable'
      if (!unavailable) {
        zeroize(mk)
        zeroize(recovery)
        throw new VaultError('protector-failed')
      }
      // DPAPI is not usable here (not Windows, no pwsh, no ProtectedData):
      // degrade to the pure-JS passphrase protector and record that kind.
      protector = passphraseProtector(passphrase, params)
      kind = 'passphrase'
      try {
        recoveryCipher = await protector.protect(recovery)
      } catch {
        zeroize(mk)
        zeroize(recovery)
        throw new VaultError('protector-failed')
      }
    }

    let wrappingKey: Buffer | undefined
    try {
      wrappingKey = hkdf(scryptKey(passphrase, params), recovery, KDF_INFO)
      const masterCipher = seal(wrappingKey, mk, MK_AAD)
      const file: KeyFileJson = {
        version: KEY_FILE_VERSION,
        kdf: KDF_NAME,
        kdf_params: {
          N: params.N,
          r: params.r,
          p: params.p,
          salt: base64(params.salt),
        },
        R_cipher: encodeProtected(kind, recoveryCipher),
        MK_cipher: encodeSealed(masterCipher),
        device_binding: { kind, id: binding },
      }
      mkdirSync(dataDir, { recursive: true })
      writeKeyFile(keyPath, file)
    } catch (error) {
      zeroize(mk)
      zeroize(recovery)
      if (error instanceof VaultError) throw error
      throw new VaultError('protector-failed')
    } finally {
      zeroize(wrappingKey)
      zeroize(recovery)
    }

    masterKey = mk
    activeProtector = protector
    effectiveKind = kind
    armAutoLock()
  }

  async function unlock(passphrase: string): Promise<void> {
    lock()
    const file = readKeyFile(keyPath)
    if (file === undefined) {
      await initialize(passphrase)
      return
    }

    if (file.bindingId !== machineBinding()) {
      throw new VaultError('device-mismatch')
    }

    const protector = protectorForUnlock(file.bindingKind, passphrase, file.params)
    let recovery: Buffer
    try {
      recovery = await protector.unprotect(file.recoveryCipher)
    } catch {
      // The passphrase protector encodes the passphrase check itself, so a
      // failure there means a wrong passphrase. OS protectors fail when the
      // machine/user changed.
      if (file.bindingKind === 'passphrase') throw new VaultError('wrong-passphrase')
      throw new VaultError('device-mismatch')
    }

    let wrappingKey: Buffer | undefined
    let mk: Buffer
    try {
      wrappingKey = hkdf(scryptKey(passphrase, file.params), recovery, KDF_INFO)
      mk = open(wrappingKey, file.masterCipher, MK_AAD)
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
      zeroize(wrappingKey)
      zeroize(recovery)
    }

    masterKey = mk
    activeProtector = protector
    effectiveKind = file.bindingKind
    armAutoLock()
  }

  function requireMasterKey(): Buffer {
    if (masterKey === undefined) throw new VaultError('locked')
    return masterKey
  }

  return {
    unlock,
    lock,
    isUnlocked: () => masterKey !== undefined,
    isInitialized: () => existsSync(keyPath),
    get protectorKind() {
      return effectiveKind
    },
    sealEntry(secret: string, aad: Buffer): SealedBlob {
      return sealEntry(requireMasterKey(), secret, aad)
    },
    openEntry(blob: SealedBlob, aad: Buffer): string {
      return openEntry(requireMasterKey(), blob, aad)
    },
  }
}
