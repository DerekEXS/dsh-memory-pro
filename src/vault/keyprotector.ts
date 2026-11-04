/**
 * Key protectors: the pluggable device boundary of the vault (design §11.2,
 * §19.1-1).
 *
 * A key protector wraps the random recovery key `R` (and unwraps it later) so
 * the vault key file never contains `R` in the clear. Implementations exist for
 * the operating system (DPAPI on Windows) and for a user passphrase (pure
 * `node:crypto` scrypt + AES-256-GCM). A test-only in-memory protector keeps the
 * unit suite free of OS calls.
 *
 * The hierarchy is completed in `keyguard.ts`: `KW = HKDF(scrypt(passphrase),
 * R)`, and `KW` wraps the master key that encrypts entries.
 *
 * No protector ever returns or logs key material; every failure is reported as a
 * {@link VaultProtectorError} whose message is a static description.
 */
import { execFile } from 'node:child_process'
import { open, randomBytes, scryptKey, seal, zeroize } from './crypto.ts'
import type { ScryptParams } from './crypto.ts'

/** Failure modes of a key protector. */
export type VaultProtectorErrorCode = 'unavailable' | 'protect-failed' | 'unprotect-failed'

/** Thrown when a protector is unavailable or cannot wrap/unwrap a key. */
export class VaultProtectorError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultProtectorErrorCode

  constructor(code: VaultProtectorErrorCode, message?: string) {
    super(message ?? defaultProtectorMessage(code))
    this.name = 'VaultProtectorError'
    this.code = code
  }
}

function defaultProtectorMessage(code: VaultProtectorErrorCode): string {
  if (code === 'unavailable') return 'the operating system key protector is unavailable'
  if (code === 'protect-failed') return 'the vault key could not be protected'
  return 'the vault key could not be unprotected'
}

/**
 * One platform key protector. `kind` names the mechanism for the key file's
 * `device_binding`; `protect` and `unprotect` are asynchronous because the OS
 * implementations spawn a helper process.
 */
export interface KeyProtector {
  readonly kind: 'dpapi' | 'keychain' | 'secret-tool' | 'passphrase' | 'memory'
  /** Wrap a 32-byte key; the returned blob must not contain the key in clear. */
  protect(key: Buffer): Promise<Buffer>
  /** Recover the key wrapped by {@link KeyProtector.protect}. */
  unprotect(blob: Buffer): Promise<Buffer>
}

/**
 * Wire layout of the buffer a {@link passphraseProtector} returns:
 * `nonce (12 bytes) || tag (16 bytes) || ciphertext`. The key file splits these
 * three parts into its `R_cipher` JSON object so the file format stays uniform
 * with the AES-256-GCM master-key wrapper.
 */
export const PROTECTED_BLOB_LAYOUT = { nonce: 12, tag: 16 } as const

/** Size of a vault key wrapped by a protector. */
const WRAPPED_KEY_BYTES = 32

/** Passphrase length ceiling; a longer input is a configuration error. */
const MAX_PASSPHRASE_BYTES = 1024

/**
 * Passphrase protector: derive a KEK from the passphrase with scrypt and wrap
 * the key with AES-256-GCM.
 *
 * The params (including the salt) come from the vault key file, so the same
 * passphrase and params always reproduce the same KEK. Nothing derived from the
 * passphrase is stored; a wrong passphrase simply fails authentication.
 *
 * @param passphrase User passphrase.
 * @param params scrypt parameters from the key file.
 * @returns A protector whose blob layout is documented by {@link PROTECTED_BLOB_LAYOUT}.
 */
export function passphraseProtector(passphrase: string, params: ScryptParams): KeyProtector {
  if (typeof passphrase !== 'string') {
    throw new VaultProtectorError('protect-failed', 'the vault passphrase must be a string')
  }
  if (Buffer.byteLength(passphrase, 'utf8') > MAX_PASSPHRASE_BYTES) {
    throw new VaultProtectorError('protect-failed', 'the vault passphrase is too long')
  }

  function derive(): Buffer {
    return scryptKey(passphrase, params)
  }

  return {
    kind: 'passphrase',
    async protect(key: Buffer): Promise<Buffer> {
      if (!Buffer.isBuffer(key) || key.length !== WRAPPED_KEY_BYTES) {
        throw new VaultProtectorError('protect-failed', 'only 32-byte vault keys can be protected')
      }
      let kek: Buffer | undefined
      try {
        kek = derive()
        const blob = seal(kek, key)
        return Buffer.concat([blob.nonce, blob.tag, blob.ciphertext])
      } catch (error) {
        if (error instanceof VaultProtectorError) throw error
        throw new VaultProtectorError('protect-failed', 'the vault key could not be protected')
      } finally {
        zeroize(kek)
      }
    },
    async unprotect(blob: Buffer): Promise<Buffer> {
      const headerBytes = PROTECTED_BLOB_LAYOUT.nonce + PROTECTED_BLOB_LAYOUT.tag
      if (!Buffer.isBuffer(blob) || blob.length <= headerBytes) {
        throw new VaultProtectorError(
          'unprotect-failed',
          'the protected vault key blob is malformed',
        )
      }
      let kek: Buffer | undefined
      try {
        kek = derive()
        return open(kek, {
          nonce: blob.subarray(0, PROTECTED_BLOB_LAYOUT.nonce),
          tag: blob.subarray(PROTECTED_BLOB_LAYOUT.nonce, headerBytes),
          ciphertext: blob.subarray(headerBytes),
        })
      } catch (error) {
        if (error instanceof VaultProtectorError) throw error
        throw new VaultProtectorError(
          'unprotect-failed',
          'the vault key could not be unprotected: wrong passphrase or corrupt blob',
        )
      } finally {
        zeroize(kek)
      }
    },
  }
}

/**
 * Test-only protector: keeps a per-instance token → key map in process memory.
 *
 * `unprotect` succeeds only on the same instance that called `protect`, so the
 * unit suite can exercise the full vault without touching the OS key store.
 * Never configure it in production; a restart (or a new instance) loses the map.
 */
export function memoryProtector(): KeyProtector {
  const keys = new Map<string, Buffer>()
  return {
    kind: 'memory',
    async protect(key: Buffer): Promise<Buffer> {
      if (!Buffer.isBuffer(key) || key.length === 0) {
        throw new VaultProtectorError('protect-failed', 'the memory protector needs a key')
      }
      const token = randomBytes(16).toString('hex')
      keys.set(token, Buffer.from(key))
      return Buffer.from(token, 'utf8')
    },
    async unprotect(blob: Buffer): Promise<Buffer> {
      const key = Buffer.isBuffer(blob) ? keys.get(blob.toString('utf8')) : undefined
      if (key === undefined) {
        throw new VaultProtectorError(
          'unprotect-failed',
          'the memory protector does not know this key (different instance or restart)',
        )
      }
      return Buffer.from(key)
    },
  }
}

/**
 * PowerShell scripts used by {@link dpapiProtector}.
 *
 * stdin carries one base64 blob and stdout carries exactly one base64 blob, so
 * the key never appears in argv, environment or error text. Exit code 3 means the
 * `ProtectedData` type could not be loaded, which the caller reports as
 * "unavailable" so the vault can fall back to the passphrase protector.
 */
const DPAPI_ADD_TYPES = `
try { Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue } catch { }
try {
  Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction SilentlyContinue
} catch { }
if (-not ('System.Security.Cryptography.ProtectedData' -as [type])) { exit 3 }
`

const DPAPI_PROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
${DPAPI_ADD_TYPES}
$plain = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$sealed = [System.Security.Cryptography.ProtectedData]::Protect(
  $plain, [byte[]]::new(0), [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($sealed))
`

const DPAPI_UNPROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
${DPAPI_ADD_TYPES}
$sealed = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $sealed, [byte[]]::new(0), [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($plain))
`

/** Time a DPAPI helper process may take before it is treated as failed. */
const DPAPI_TIMEOUT_MS = 5000

/** Exit code the helper uses when the DPAPI type cannot be loaded. */
const DPAPI_UNAVAILABLE_EXIT = 3

/** The parts of an `execFile` failure the mapper inspects. */
interface HelperFailure {
  code?: string | number | null
  killed?: boolean
}

/**
 * Map a helper-process failure onto a protector error without echoing any output.
 *
 * @param error `execFile` error.
 * @param failure Code to use when the failure is not environmental.
 */
function dpapiFailure(
  error: HelperFailure,
  failure: 'protect-failed' | 'unprotect-failed',
): VaultProtectorError {
  if (
    error.code === 'ENOENT' ||
    error.code === 'EACCES' ||
    error.code === DPAPI_UNAVAILABLE_EXIT
  ) {
    return new VaultProtectorError(
      'unavailable',
      'DPAPI is unavailable: pwsh or the ProtectedData type could not be loaded',
    )
  }
  // Never include the child's stderr or stdout: either may quote the input.
  return new VaultProtectorError(
    failure,
    `DPAPI ${failure === 'protect-failed' ? 'protect' : 'unprotect'} failed`,
  )
}

/**
 * Run one DPAPI helper and decode its base64 stdout.
 *
 * @param script Helper script (protect or unprotect).
 * @param input Raw bytes to protect or unprotect.
 * @param failure Error code for a failed run.
 * @returns The helper's decoded output.
 */
function runDpapi(
  script: string,
  input: Buffer,
  failure: 'protect-failed' | 'unprotect-failed',
): Promise<Buffer> {
  if (process.platform !== 'win32') {
    return Promise.reject(
      new VaultProtectorError('unavailable', 'DPAPI is only available on Windows'),
    )
  }

  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      'pwsh',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: DPAPI_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(dpapiFailure(error, failure))
          return
        }
        const text = String(stdout).trim()
        const decoded = Buffer.from(text, 'base64')
        if (text === '' || decoded.length === 0) {
          reject(new VaultProtectorError(failure, 'DPAPI returned no usable output'))
          return
        }
        resolve(decoded)
      },
    )
    // The child may exit before reading stdin; that failure already surfaces
    // through the callback, so EPIPE here must not crash the process.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input.toString('base64'))
  })
}

/**
 * DPAPI protector (Windows only): protects the key for the current Windows user
 * by spawning `pwsh` and calling `System.Security.Cryptography.ProtectedData`
 * with `DataProtectionScope.CurrentUser`.
 *
 * The child receives base64 on stdin and returns base64 on stdout; the raw key
 * never appears in argv or in an error message. Off Windows, or when `pwsh` or
 * the `ProtectedData` type is missing, both methods reject with
 * `VaultProtectorError('unavailable')` so `createVault` can fall back to the
 * passphrase protector (design §19.1-1).
 *
 * @returns A DPAPI-backed key protector.
 */
export function dpapiProtector(): KeyProtector {
  return {
    kind: 'dpapi',
    protect(key: Buffer): Promise<Buffer> {
      if (!Buffer.isBuffer(key) || key.length === 0) {
        return Promise.reject(
          new VaultProtectorError('protect-failed', 'DPAPI needs a non-empty key'),
        )
      }
      return runDpapi(DPAPI_PROTECT_SCRIPT, key, 'protect-failed')
    },
    unprotect(blob: Buffer): Promise<Buffer> {
      if (!Buffer.isBuffer(blob) || blob.length === 0) {
        return Promise.reject(
          new VaultProtectorError('unprotect-failed', 'DPAPI needs a non-empty blob'),
        )
      }
      return runDpapi(DPAPI_UNPROTECT_SCRIPT, blob, 'unprotect-failed')
    },
  }
}
