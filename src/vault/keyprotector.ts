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
 * The hierarchy is completed in `keyguard.ts`:
 * `KW = HKDF(R || P_key, salt = device binding, info = 'dsh-memory-pro/v1')`,
 * and `KW` wraps the master key that encrypts entries.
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
  $plain, [byte[]]@(), [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($sealed))
`

const DPAPI_UNPROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
${DPAPI_ADD_TYPES}
$sealed = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $sealed, [byte[]]@(), [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($plain))
`

/** Time one DPAPI helper process may take before it is treated as failed. */
const DPAPI_TIMEOUT_MS = 5000

/** Exit code the helper uses when the DPAPI type cannot be loaded. */
const DPAPI_UNAVAILABLE_EXIT = 3

/**
 * PowerShell executables tried in order. `pwsh` (PowerShell 7) is preferred,
 * while `powershell.exe` (Windows PowerShell 5.1) is present on every Windows
 * install, so DPAPI no longer needs PowerShell 7 just to be reachable.
 */
const DPAPI_HELPER_COMMANDS = ['pwsh', 'powershell.exe'] as const

/** Arguments shared by both PowerShell hosts. */
function dpapiArgs(script: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]
}

/** Failure code used when a helper ran but did not produce a protected blob. */
type DpapiFailureCode = 'protect-failed' | 'unprotect-failed'

/** The parts of an `execFile` failure the mapper inspects. */
interface HelperFailure {
  code?: string | number | null
  killed?: boolean
}

/**
 * One helper invocation: spawn `command`, feed raw `input` (the runner is
 * responsible for the base64 wire format) and resolve the raw helper output.
 * Tests inject a fake to assert command selection without real DPAPI.
 */
export type DpapiRunner = (command: string, args: string[], input: Buffer) => Promise<Buffer>

/** Options of {@link dpapiProtector}; the fields are test-only seams. */
export interface DpapiProtectorOptions {
  /** Platform override; defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Helper override; defaults to spawning the PowerShell process. */
  run?: DpapiRunner
}

/**
 * Map a helper-process failure onto a protector error without echoing any output.
 *
 * A missing executable, a missing `ProtectedData` type or an exit code 3 mean
 * "this device cannot use DPAPI" and become `unavailable`. A timeout or a
 * killed helper is different: the device may be overloaded or the child may
 * have been reclaimed, which is transient, so it maps to the retryable
 * `protect-failed`/`unprotect-failed` code and must not permanently downgrade a
 * vault to the passphrase protector.
 *
 * @param error `execFile` error (or the runner's proxy error).
 * @param failure Code to use when the failure is not environmental.
 */
function dpapiFailure(error: HelperFailure, failure: DpapiFailureCode): VaultProtectorError {
  if (
    error.code === 'ENOENT' ||
    error.code === 'EACCES' ||
    error.code === DPAPI_UNAVAILABLE_EXIT
  ) {
    return new VaultProtectorError(
      'unavailable',
      'DPAPI is unavailable: no PowerShell helper could load ProtectedData',
    )
  }
  const timedOut = error.killed === true || error.code === 'ETIMEDOUT'
  // Never include the child's stderr or stdout: either may quote the input.
  return new VaultProtectorError(
    failure,
    timedOut
      ? `DPAPI ${failure === 'protect-failed' ? 'protect' : 'unprotect'} timed out; retry`
      : `DPAPI ${failure === 'protect-failed' ? 'protect' : 'unprotect'} failed`,
  )
}

/**
 * Default runner: spawn one PowerShell host and decode its base64 stdout.
 *
 * @param command PowerShell executable.
 * @param args Arguments built by {@link dpapiArgs}.
 * @param input Raw bytes to protect or unprotect.
 * @returns The helper's decoded output.
 */
function spawnDpapiHelper(command: string, args: string[], input: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { timeout: DPAPI_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        const text = String(stdout).trim()
        const decoded = Buffer.from(text, 'base64')
        if (text === '' || decoded.length === 0) {
          // The mapper turns this into the caller's failure code; `code` is
          // deliberately not an `unavailable` classification.
          reject(Object.assign(new Error('DPAPI helper returned no usable output'), {
            code: 'EMPTY_OUTPUT',
          }))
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
 * Run one DPAPI operation, trying each PowerShell host in order.
 *
 * A helper that is missing, too slow or cannot load `ProtectedData` yields
 * `unavailable`; the next helper is still tried (a machine may have
 * `powershell.exe` only). A genuine DPAPI failure is remembered and reported
 * when no helper succeeds.
 *
 * @param script Helper script (protect or unprotect).
 * @param input Raw bytes to protect or unprotect.
 * @param failure Error code for a failed run.
 * @param options Platform and runner seams.
 * @returns The helper's decoded output.
 */
async function runDpapi(
  script: string,
  input: Buffer,
  failure: DpapiFailureCode,
  options: DpapiProtectorOptions,
): Promise<Buffer> {
  if ((options.platform ?? process.platform) !== 'win32') {
    throw new VaultProtectorError('unavailable', 'DPAPI is only available on Windows')
  }

  const run = options.run ?? spawnDpapiHelper
  let firstFailure: VaultProtectorError | undefined
  for (const command of DPAPI_HELPER_COMMANDS) {
    try {
      return await run(command, dpapiArgs(script), input)
    } catch (error) {
      const mapped =
        error instanceof VaultProtectorError
          ? error
          : dpapiFailure(error as HelperFailure, failure)
      if (mapped.code !== 'unavailable') firstFailure ??= mapped
    }
  }
  throw (
    firstFailure ??
    new VaultProtectorError(
      'unavailable',
      'DPAPI is unavailable: no PowerShell helper could load ProtectedData',
    )
  )
}

/**
 * DPAPI protector (Windows only): protects the key for the current Windows user
 * by calling `System.Security.Cryptography.ProtectedData` with
 * `DataProtectionScope.CurrentUser`.
 *
 * `pwsh` is tried first, then `powershell.exe`. The child receives base64 on
 * stdin and returns base64 on stdout; the raw key never appears in argv or in an
 * error message. Off Windows, or when neither host can load the DPAPI type, both
 * methods reject with `VaultProtectorError('unavailable')` so `createVault` can
 * fall back to the passphrase protector and expose that degradation (design
 * §19.1-1).
 *
 * @param options Platform and runner overrides, used by the unit tests.
 * @returns A DPAPI-backed key protector.
 */
export function dpapiProtector(options: DpapiProtectorOptions = {}): KeyProtector {
  return {
    kind: 'dpapi',
    protect(key: Buffer): Promise<Buffer> {
      if (!Buffer.isBuffer(key) || key.length === 0) {
        return Promise.reject(
          new VaultProtectorError('protect-failed', 'DPAPI needs a non-empty key'),
        )
      }
      return runDpapi(DPAPI_PROTECT_SCRIPT, key, 'protect-failed', options)
    },
    unprotect(blob: Buffer): Promise<Buffer> {
      if (!Buffer.isBuffer(blob) || blob.length === 0) {
        return Promise.reject(
          new VaultProtectorError('unprotect-failed', 'DPAPI needs a non-empty blob'),
        )
      }
      return runDpapi(DPAPI_UNPROTECT_SCRIPT, blob, 'unprotect-failed', options)
    },
  }
}
