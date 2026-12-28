/**
 * Vault entry operations (design sections 11.3-11.5, T15).
 *
 * This module is the only writer of `{{vault:<id>}}` placeholders and the only
 * place a plaintext secret leaves the vault:
 *
 * - `createAutoCapture` moves a secret detected in a conversation into the vault
 *   and returns its placeholder, so extraction only ever sees the placeholder;
 * - `httpVaultUse` injects a secret into one allowlisted HTTP(S) request - no
 *   local command, no redirect, bounded time and body size - and returns a
 *   redacted summary;
 * - `revealVaultEntry` asks the DSH approval service on **every** call and only
 *   returns plaintext for the exact `allowed-once` grant;
 * - `exportVault`/`importVault` move entries between machines under a fresh
 *   passphrase-derived key; the model-callable export and delete tools are
 *   approval-gated exactly like reveal (R17a), while the settings UI calls the
 *   internal operations of this module directly (the user is acting).
 *
 * Plaintext values are kept in local variables only: no function here logs a
 * secret, puts one into an audit row, an error message or a returned summary.
 * `resolvePlaceholders` never expands anything: injection and tool results keep
 * the placeholder verbatim (R16d).
 */
import type { DatabaseSync } from 'node:sqlite'
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { recordAudit } from '../store/audit.ts'
import {
  addVaultEntry,
  deleteVaultEntry,
  findByFingerprint,
  getVaultEntry,
  listVaultEntries,
  listVaultEntriesWithNullFingerprint,
  setVaultAllowlist,
  setVaultCommandAllowlist,
  touchVaultEntry,
  updateVaultEntry,
  type VaultCommandGrant,
  type VaultRow,
} from '../store/vault.ts'
import { redactSecrets } from '../util/redact.ts'
import { nowMs } from '../util/time.ts'
import {
  DEFAULT_SCRYPT_N,
  DEFAULT_SCRYPT_P,
  DEFAULT_SCRYPT_R,
  VaultCryptoError,
  open as openSealed,
  randomBytes,
  scryptKey,
  seal as sealBuffer,
  zeroize,
  fingerprintOf,
  type ScryptParams,
  type SealedBlob,
  type WriteSealedBlob,
} from './crypto.ts'
import { assertEntrySize, VaultError } from './keyguard.ts'
import { findPlaceholders, makePlaceholder } from './placeholders.ts'

export { fingerprintOf }
// The user-authoritative allowlist writer lives in the store; re-exported here so
// the T16 UI (and the tests) can reach it beside the rest of the vault API (R17b).
export { setVaultAllowlist, setVaultCommandAllowlist }
export type { VaultCommandGrant }

/** Default request timeout of `vault_use`, in milliseconds (R16b). */
export const VAULT_USE_TIMEOUT_MS = 10_000

/** Largest response body snippet `vault_use` reads, in bytes (R16b). */
export const VAULT_USE_BODY_LIMIT = 64 * 1024

/** HTTP methods `vault_use` may send. */
export const VAULT_USE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

/** User agent sent when the caller supplies none. */
export const VAULT_USE_USER_AGENT = 'dsh-memory-pro-vault/1'

/** Placeholder token `vault_use` substitutes inside the URL and header values. */
const SECRET_TOKEN = '{{secret}}'

/** Text that replaces an echoed secret in a response excerpt. */
const RESPONSE_REDACTION = '[REDACTED:vault]'

/** AAD of every entry secret; the entry id binds the ciphertext to its row. */
export function vaultEntryAad(id: string): Buffer {
  return Buffer.from(`vault:${id}:v1`, 'utf8')
}

/** AAD of the encrypted export envelope (design section 11.2 export form). */
const EXPORT_AAD = Buffer.from('vault-export:v1', 'utf8')

/** Version of the plaintext document inside an export blob. */
const EXPORT_VERSION = 1

/** Smallest accepted scrypt salt in an export envelope. */
const EXPORT_MIN_SALT_BYTES = 8

/**
 * A runtime that can seal and open vault entries.
 *
 * Production builds this around the keyguard `Vault`; tests and future UI
 * adapters can provide their own. `fingerprint` (or, failing that, `openRaw`) is
 * what automatic capture uses to recognize the same secret twice; a runtime that
 * offers neither still works, with plaintext comparison as the fallback.
 */
export interface VaultRuntime {
  /** Resolved vault configuration; only `maxEntryBytes` is read here. */
  cfg: { maxEntryBytes?: number }
  /** Directory holding `vault-key.json`. */
  dataDir: string
  isUnlocked(): boolean
  lock(): void
  sealEntry(secret: string, aad: Buffer): SealedBlob
  openEntry(blob: SealedBlob, aad: Buffer): string
  /**
   * Whether a write public key is available for locked writes (v0.8.1).
   *
   * Optional so adapters written before v0.8.1 keep working: without it the
   * runtime behaves exactly as before (locked capture degrades to redaction).
   */
  writeKeyAvailable?(): boolean
  /**
   * Warm the protected write key before a locked capture opens a transaction.
   *
   * The first OS-protector unwrap can spawn a helper process and take seconds;
   * doing it after `BEGIN IMMEDIATE` would hold the cross-process SQLite write
   * lock for that whole time. Optional for the same reason as
   * {@link VaultRuntime.writeKeyAvailable}; a failure is absorbed and reported
   * by the following `sealWhileLocked`.
   */
  prepareLockedWrite?(): Promise<void>
  /**
   * Seal a new entry under the write public key; requires no unlock.
   *
   * Optional for the same reason as {@link VaultRuntime.writeKeyAvailable}.
   */
  sealWhileLocked?(secret: string, aad: Buffer): Promise<WriteSealedBlob>
  /**
   * Open an entry sealed under the write public key; requires an unlock.
   *
   * Optional for the same reason as {@link VaultRuntime.writeKeyAvailable}.
   */
  openWriteSealedEntry?(blob: SealedBlob, epk: Buffer, aad: Buffer): string
  /**
   * Optional raw master key, for adapters (mostly tests) that can expose it.
   * The keyguard-backed runtime exposes {@link VaultRuntime.fingerprint} instead
   * so the master key never leaves the vault closure.
   */
  openRaw?(): Buffer | undefined
  /** Optional keyed fingerprint, matching `fingerprintOf` of the vault key. */
  fingerprint?(secret: string): string | null
}

/** One approval ask, structurally equal to the DSH approval request subset used. */
export interface VaultApprovalRequest {
  /** Agent on whose behalf the question is asked. */
  agent: unknown
  /** Tool the question is about. */
  toolName: string
  /** Exact tool call, when the asker has one. */
  callId?: string
  /** Value-free explanation for the prompt. */
  reason?: string
  /** Withdraws the question when aborted. */
  signal?: AbortSignal
}

/** The DSH approval service as this module uses it (fail closed when absent). */
export interface VaultApproval {
  request(req: VaultApprovalRequest): Promise<string>
}

/** One audit row the vault writes; `detail` never carries a secret. */
export interface VaultAuditEntry {
  action: string
  detail?: unknown
  memoryId?: string | null
  at?: number
}

/** Sink that appends a vault audit row. */
export type VaultAuditSink = (entry: VaultAuditEntry) => void

/**
 * Default audit sink: `audit_log` with `actor='vault'`.
 *
 * @param db Open memory database.
 * @returns A sink usable by every vault operation.
 */
export function vaultAuditSink(db: DatabaseSync): VaultAuditSink {
  return (entry) => {
    recordAudit(db, {
      actor: 'vault',
      action: entry.action,
      memoryId: entry.memoryId ?? null,
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
      ...(entry.at === undefined ? {} : { at: entry.at }),
    })
  }
}

/** Failure modes of one `vault_use` call. */
export type VaultUseErrorCode =
  | 'invalid-url'
  | 'unsupported-protocol'
  | 'host-not-allowed'
  | 'invalid-network-options'
  | 'dns-failed'
  | 'address-not-allowed'
  | 'invalid-method'
  | 'invalid-headers'
  | 'fetch-failed'
  | 'timeout'
  | 'cancelled'
  | 'not-found'

/** Thrown when a `vault_use` request is rejected; no message carries a secret. */
export class VaultUseError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultUseErrorCode

  constructor(code: VaultUseErrorCode) {
    super(`vault_use rejected the request (${code})`)
    this.name = 'VaultUseError'
    this.code = code
  }
}

/** Failure modes of one approval ask. */
export type VaultApprovalErrorCode = 'approval-unavailable' | 'approval-denied' | 'cancelled'

/** Thrown when an approval is missing, withdrawn or refused. */
export class VaultApprovalError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultApprovalErrorCode

  constructor(code: VaultApprovalErrorCode) {
    super(
      code === 'cancelled'
        ? 'the vault operation was cancelled'
        : `the vault operation was not approved (${code})`,
    )
    this.name = 'VaultApprovalError'
    this.code = code
  }
}

/** One approval ask of a sensitive vault operation. */
export interface VaultApprovalAsk {
  /** DSH approval service; absent fails closed (`approval-unavailable`). */
  approval?: VaultApproval
  /** Calling agent, required by the approval service. */
  agent?: unknown
  /** Tool name presented in the prompt and the session audit. */
  toolName: string
  /** Exact tool call, when the caller has one. */
  callId?: string
  /** Value-free explanation for the prompt. */
  reason?: string
  /** Tool execution signal; aborting settles the prompt `cancelled`. */
  signal?: AbortSignal
}

/**
 * Ask the DSH approval service exactly once (R17a/R17d).
 *
 * A grant is the single exact value `allowed-once`; a missing service or agent,
 * a throwing service, any other answer, and an already-aborted signal all fail
 * closed. The signal is forwarded so an aborted tool call withdraws the prompt
 * instead of leaving it pending (R17d).
 *
 * @param ask Approval service, agent, tool identity, reason and signal.
 * @returns The grant (`allowed-once`).
 * @throws {VaultApprovalError} `cancelled` when the call was aborted,
 *   `approval-unavailable` without an answerer, `approval-denied` otherwise.
 */
export async function requestVaultApproval(ask: VaultApprovalAsk): Promise<string> {
  if (isAborted(ask.signal)) throw new VaultApprovalError('cancelled')
  if (ask.approval === undefined || ask.agent === undefined) {
    throw new VaultApprovalError('approval-unavailable')
  }
  let outcome: string
  try {
    outcome = await ask.approval.request({
      agent: ask.agent,
      toolName: ask.toolName,
      ...(ask.callId === undefined ? {} : { callId: ask.callId }),
      ...(ask.reason === undefined ? {} : { reason: ask.reason }),
      ...(ask.signal === undefined ? {} : { signal: ask.signal }),
    })
  } catch {
    throw new VaultApprovalError(
      isAborted(ask.signal) ? 'cancelled' : 'approval-unavailable',
    )
  }
  if (outcome !== 'allowed-once') throw new VaultApprovalError('approval-denied')
  return outcome
}

/** Failure modes of export/import. */
export type VaultExportErrorCode =
  | 'wrong-export-passphrase'
  | 'corrupt-export'
  | 'import-limit-exceeded'
  | 'invalid-import-limits'
  | 'cancelled'

/** Thrown when an export blob cannot be opened or is structurally invalid. */
export class VaultExportError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultExportErrorCode

  constructor(code: VaultExportErrorCode) {
    super(`vault export failed (${code})`)
    this.name = 'VaultExportError'
    this.code = code
  }
}

/** Failure modes of entry-level operations. */
export type VaultEntryErrorCode = 'not-found' | 'entry-unreadable' | 'invalid-argument'

/** Thrown for a missing entry or an unreadable one; carries no ciphertext. */
export class VaultEntryError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultEntryErrorCode

  constructor(code: VaultEntryErrorCode) {
    super(`vault entry unavailable (${code})`)
    this.name = 'VaultEntryError'
    this.code = code
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new VaultEntryError('invalid-argument')
  }
  return value
}

function requireUnlocked(runtime: VaultRuntime): void {
  if (!runtime.isUnlocked()) throw new VaultError('locked')
}

/**
 * Whether this runtime might seal new entries without an unlock (v0.8.1).
 *
 * Deliberately does not consult `writeKeyAvailable()`: the protected write key
 * may still be unwrapping on the first call, and a missing key is reported by
 * `sealWhileLocked` itself (`write-unavailable`), which callers translate into
 * the old redaction degradation.
 */
function lockedWriteAvailable(runtime: VaultRuntime): boolean {
  return !runtime.isUnlocked() && typeof runtime.sealWhileLocked === 'function'
}

/**
 * Open one stored entry with the right key for its `seal_kind`.
 *
 * `mk` rows use the master key; `write-key-v1` rows use the write private key,
 * which only exists after an unlock. A runtime that cannot open a write-key row
 * reports `entry-unreadable` rather than pretending the row is corrupt.
 */
export function openEntryForRow(runtime: VaultRuntime, row: VaultRow): string {
  const blob: SealedBlob = {
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    tag: row.tag,
  }
  const aad = vaultEntryAad(row.id)
  if (row.sealKind === 'write-key-v1') {
    if (row.epk === null || typeof runtime.openWriteSealedEntry !== 'function') {
      throw new VaultEntryError('entry-unreadable')
    }
    return runtime.openWriteSealedEntry(blob, row.epk, aad)
  }
  return runtime.openEntry(blob, aad)
}

/**
 * Whether an optional signal is currently aborted.
 *
 * The read goes through a call so TypeScript's control-flow narrowing of a
 * `readonly aborted` property cannot leak across an `await`: a signal can be
 * aborted while a request is in flight, which the narrowed literal type would
 * otherwise reject as impossible.
 *
 * @param signal Signal to inspect.
 * @returns `true` when it exists and is aborted.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted
}

/** Load one entry or fail with the code every tool maps to `not-found`. */
function requireEntry(db: DatabaseSync, id: string): VaultRow {
  const row = getVaultEntry(db, id)
  if (row === null) throw new VaultEntryError('not-found')
  return row
}

/** Map a keyguard crypto failure to a readable entry error without the blob. */
function asEntryError(error: unknown): unknown {
  if (error instanceof VaultError) return error
  if (error instanceof VaultCryptoError) return new VaultEntryError('entry-unreadable')
  return error
}

/**
 * Generate a fresh vault entry id: 16 random bytes in URL-safe base64.
 *
 * @returns 22 characters of `[A-Za-z0-9_-]`, a valid placeholder id.
 */
export function newVaultId(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * Compute the vault fingerprint with whatever the runtime offers.
 *
 * A runtime that cannot fingerprint returns `null`; an empty string is treated
 * the same way, because an empty fingerprint would collide with every other
 * entry that also carries one.
 */
export function fingerprintVaultSecret(
  runtime: VaultRuntime,
  secret: string,
): string | null {
  if (typeof runtime.fingerprint === 'function') {
    const value = runtime.fingerprint(secret)
    return typeof value === 'string' && value !== '' ? value : null
  }
  const raw = runtime.openRaw?.()
  return Buffer.isBuffer(raw) ? fingerprintOf(raw, secret) : null
}

/** Per-runtime promise chain used to serialize automatic capture. */
const autoCaptureMutexes = new WeakMap<VaultRuntime, Promise<void>>()

async function withAutoCaptureLock<T>(
  runtime: VaultRuntime,
  body: () => T | Promise<T>,
): Promise<T> {
  const previous = autoCaptureMutexes.get(runtime) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  autoCaptureMutexes.set(runtime, current)
  await previous
  try {
    return await body()
  } finally {
    release()
  }
}

// ---------------------------------------------------------------------------
// Automatic capture
// ---------------------------------------------------------------------------

/** Automatic vault capture handed to the T10 extraction pipeline. */
export interface AutoCapture {
  capture(secret: { value: string; pattern: string; context?: string }): Promise<string>
}

/** Optional collaborators of {@link createAutoCapture}. */
export interface AutoCaptureDeps {
  db: DatabaseSync
  runtime: VaultRuntime
  /** Clock override; defaults to the wall clock. */
  now?: () => number
  /** Value-free logger, used when the runtime cannot fingerprint. */
  logger?: { warn(message: string): void }
  /** Audit sink override (tests); defaults to the `audit_log` table. */
  audit?: VaultAuditSink
  /**
   * Whether a locked vault may capture (v0.8.1; default true).
   *
   * The `vault.writeWhileLocked` switch maps here; `false` restores the
   * pre-0.8.1 behaviour where locked capture degrades to redaction.
   */
  allowLockedWrite?: boolean
}

/**
 * Build the automatic capture hook (R16f).
 *
 * A captured secret is stored once: the same value (by keyed fingerprint, or by
 * plaintext comparison when the runtime cannot fingerprint) reuses its entry and
 * only counts as a use. Every capture - new or deduplicated - appends one
 * `vault_auto_capture` audit row without the value. A locked vault throws
 * {@link VaultError} `locked`, which makes the extraction pipeline fall back to
 * `[REDACTED:<pattern>]`.
 *
 * @param deps Database, unlocked runtime, clock, logger and audit overrides.
 * @returns A hook that maps a secret to its `{{vault:<id>}}` placeholder.
 */
export function createAutoCapture(deps: AutoCaptureDeps): AutoCapture {
  const now = deps.now ?? nowMs
  const audit = deps.audit ?? vaultAuditSink(deps.db)
  let warnedNoFingerprint = false

  const touchAndAudit = (id: string, pattern: string): string => {
    touchVaultEntry(deps.db, id, now())
    audit({
      action: 'vault_auto_capture',
      memoryId: id,
      at: now(),
      detail: { id, pattern, source: 'auto-capture', deduplicated: true },
    })
    return makePlaceholder(id)
  }

  return {
    async capture(secret): Promise<string> {
      const value = requireString(secret?.value, 'value')
      const pattern = requireString(secret?.pattern, 'pattern')
      const unlocked = deps.runtime.isUnlocked()
      const allowLocked = deps.allowLockedWrite !== false
      // A locked vault with a write key captures; one without keeps the old
      // behaviour and throws `locked`, which the pipeline degrades to redaction.
      if (!unlocked && !(allowLocked && lockedWriteAvailable(deps.runtime))) {
        requireUnlocked(deps.runtime)
      }
      // A locked vault cannot derive the fingerprint key (it is HKDF(MK)), so
      // rows written now stay `fingerprint IS NULL` and are deduplicated by the
      // plaintext fallback at the first unlocked capture.
      const fingerprint = unlocked ? fingerprintVaultSecret(deps.runtime, value) : null

      if (unlocked && fingerprint === null && !warnedNoFingerprint) {
        warnedNoFingerprint = true
        try {
          deps.logger?.warn(
            'vault capture cannot fingerprint secrets in this runtime; falling back to plaintext comparison',
          )
        } catch {
          // Logging must never become the failure it reports.
        }
      }

      return withAutoCaptureLock(deps.runtime, async () => {
        // The vault may have locked or been unlocked while this caller waited.
        const nowUnlocked = deps.runtime.isUnlocked()
        if (!nowUnlocked && !(allowLocked && lockedWriteAvailable(deps.runtime))) {
          requireUnlocked(deps.runtime)
        }
        // Identity, AAD and metadata do not depend on the transaction; build
        // them first so a locked entry can be sealed before the write lock is
        // taken.
        const id = newVaultId()
        const aad = vaultEntryAad(id)
        const meta: Record<string, unknown> = { source: 'auto-capture', pattern }
        if (typeof secret.context === 'string' && secret.context !== '') {
          meta.context = secret.context
        }

        // A locked write may need the OS protector before it can seal. Warm it
        // and seal before `BEGIN IMMEDIATE`: the first DPAPI call spawns a
        // helper process that can take seconds, and every other process would
        // spend its busy_timeout waiting for that write lock (v0.8.1 re-audit).
        let lockedBlob: WriteSealedBlob | undefined
        if (!nowUnlocked) {
          assertEntrySize(value, deps.runtime.cfg.maxEntryBytes ?? 65536)
          try {
            await deps.runtime.prepareLockedWrite?.()
          } catch {
            // `sealWhileLocked` below reports the real failure.
          }
          try {
            lockedBlob = await deps.runtime.sealWhileLocked!(value, aad)
          } catch (error) {
            // No usable write key in this process (passphrase protector, or a
            // pre-protected key file): keep the pre-0.8.1 redaction path.
            if (error instanceof VaultError && error.code === 'write-unavailable') {
              throw new VaultError('locked')
            }
            throw error
          }
          meta.capture = 'locked'
        }

        deps.db.exec('BEGIN IMMEDIATE')
        try {
          // Deduplication needs decryption, so it only runs while unlocked. A
          // locked capture cannot compare ciphertexts: each occurrence becomes a
          // new entry, by design (see §3.5, the first unlock backfills the
          // fingerprint when the same secret is captured again).
          if (nowUnlocked) {
            // Another capture (or process) may have inserted this secret while this
            // caller waited for the mutex. The write lock makes this recheck atomic
            // with the insert below.
            if (fingerprint !== null) {
              const existing = findByFingerprint(deps.db, fingerprint)
              if (existing !== null) {
                const placeholder = touchAndAudit(existing.id, pattern)
                deps.db.exec('COMMIT')
                return placeholder
              }
            }

            // Fallback path. When the runtime can fingerprint, only rows written
            // before fingerprints existed (`fingerprint IS NULL`) are decrypted, and a
            // match backfills the fingerprint so this row never needs the slow path
            // again. A runtime without fingerprinting has no better option than
            // comparing every stored entry.
            const pending =
              fingerprint === null
                ? listVaultEntries(deps.db)
                : listVaultEntriesWithNullFingerprint(deps.db)
            for (const row of pending) {
              let stored: string
              try {
                stored = openEntryForRow(deps.runtime, row)
              } catch {
                continue
              }
              if (stored === value) {
                if (fingerprint !== null) {
                  try {
                    updateVaultEntry(deps.db, row.id, { fingerprint, updatedAt: now() })
                  } catch {
                    // The deduplication is still correct without the backfill.
                  }
                }
                const placeholder = touchAndAudit(row.id, pattern)
                deps.db.exec('COMMIT')
                return placeholder
              }
            }
          }

          assertEntrySize(value, deps.runtime.cfg.maxEntryBytes ?? 65536)
          if (nowUnlocked) {
            const blob = deps.runtime.sealEntry(value, aad)
            addVaultEntry(deps.db, {
              id,
              name: `auto:${pattern}`,
              ciphertext: blob.ciphertext,
              nonce: blob.nonce,
              tag: blob.tag,
              allowlist: [],
              auto: true,
              fingerprint,
              sealKind: 'mk',
              meta,
              createdAt: now(),
              updatedAt: now(),
            })
          } else {
            if (lockedBlob === undefined) {
              // Unreachable: the locked branch above either sealed or threw.
              throw new VaultError('write-unavailable')
            }
            addVaultEntry(deps.db, {
              id,
              name: `auto:${pattern}`,
              ciphertext: lockedBlob.ciphertext,
              nonce: lockedBlob.nonce,
              tag: lockedBlob.tag,
              allowlist: [],
              auto: true,
              fingerprint: null,
              sealKind: 'write-key-v1',
              epk: lockedBlob.epk,
              meta,
              createdAt: now(),
              updatedAt: now(),
            })
          }
          audit({
            action: 'vault_auto_capture',
            memoryId: id,
            at: now(),
            detail: {
              id,
              pattern,
              source: 'auto-capture',
              deduplicated: false,
              sealed: nowUnlocked ? 'mk' : 'write-key-v1',
            },
          })
          deps.db.exec('COMMIT')
          return makePlaceholder(id)
        } catch (error) {
          try {
            deps.db.exec('ROLLBACK')
          } catch {
            // The original failure is the one worth reporting.
          }
          throw error
        }
      })
    },
  }
}

// ---------------------------------------------------------------------------
// HTTP-only vault_use
// ---------------------------------------------------------------------------

/** Where one `vault_use` request goes. */
export interface VaultUseInput {
  /** Entry id holding the secret. */
  id: string
  /** Absolute http(s) URL; `{{secret}}` is substituted after validation. */
  url: string
  /** One of {@link VAULT_USE_METHODS}; defaults to `GET`. */
  method?: string
  /** Additional request headers; `{{secret}}` is substituted in values. */
  headers?: Record<string, string>
  /** Caller cancellation. */
  signal?: AbortSignal
}

/** DNS resolver seam; production uses `node:dns/promises.lookup`. */
export type VaultDnsLookup = (
  hostname: string,
  options: { all: true; verbatim: true; signal: AbortSignal },
) => Promise<LookupAddress[]>

/** Network policy for one `vault_use` call. */
export interface VaultUseOptions {
  /** Allow only RFC1918 and unique-local addresses; every other exception needs a CIDR. */
  allowPrivateNetworks?: boolean
  /** Explicit CIDR exceptions, including loopback or link-local ranges when required. */
  allowedCidrs?: readonly string[]
  /** DNS resolver override; tests and custom hosts can pin validated addresses. */
  lookup?: VaultDnsLookup
}

interface ParsedIp {
  version: 4 | 6
  value: bigint
}

interface ParsedCidr {
  version: 4 | 6
  value: bigint
  prefix: number
}

type IpClass = 'public' | 'private' | 'loopback' | 'link-local' | 'non-global'

function ipv4Value(address: string): bigint | null {
  if (isIP(address) !== 4) return null
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null
    value = (value << 8n) | BigInt(octet)
  }
  return value
}

function ipv6Value(address: string): bigint | null {
  if (isIP(address) !== 6) return null
  const zoneless = address.split('%')[0]
  const halves = zoneless.split('::')
  if (halves.length > 2) return null
  const groupsOf = (part: string): number[] | null => {
    if (part === '') return []
    const groups: number[] = []
    for (const piece of part.split(':')) {
      if (piece === '') return null
      if (piece.includes('.')) {
        const ipv4 = ipv4Value(piece)
        if (ipv4 === null) return null
        groups.push(Number((ipv4 >> 16n) & 0xffffn), Number(ipv4 & 0xffffn))
      } else {
        if (!/^[0-9A-Fa-f]{1,4}$/.test(piece)) return null
        groups.push(Number.parseInt(piece, 16))
      }
    }
    return groups
  }
  const left = groupsOf(halves[0])
  const right = groupsOf(halves[1] ?? '')
  if (left === null || right === null) return null
  const missing = 8 - left.length - right.length
  if (halves.length === 1 && missing !== 0) return null
  if (missing < 0) return null
  const groups = [...left, ...Array<number>(missing).fill(0), ...right]
  if (groups.length !== 8) return null
  return groups.reduce((value, group) => (value << 16n) | BigInt(group), 0n)
}

function parseIp(address: string): ParsedIp | null {
  const version = isIP(address)
  if (version === 4) {
    const value = ipv4Value(address)
    return value === null ? null : { version, value }
  }
  if (version === 6) {
    const value = ipv6Value(address)
    return value === null ? null : { version, value }
  }
  return null
}

function embeddedIpv4(ip: ParsedIp): bigint | null {
  if (ip.version === 4) return ip.value
  // NAT64 prefixes carry an IPv4 target in the low 32 bits (RFC 6052/8215).
  if (NAT64_CIDRS.some((cidr) => cidrContains(cidr, ip))) return ip.value & 0xffffffffn
  if (ip.value >> 32n === 0xffffn) return ip.value & 0xffffffffn
  // IPv4-compatible addresses (except :: and ::1) are routed as IPv4 by common
  // stacks, so they must not bypass the IPv4 checks.
  if (ip.value > 1n && ip.value >> 32n === 0n) return ip.value & 0xffffffffn
  return null
}

function classifyIp(ip: ParsedIp): IpClass {
  // NAT64 is never implicitly public, even when its embedded IPv4 is public.
  if (ip.version === 6 && NAT64_CIDRS.some((cidr) => cidrContains(cidr, ip))) {
    return 'non-global'
  }
  if (ip.version === 6 && ip.value > 1n && ip.value >> 32n === 0n) return 'non-global'
  const ipv4 = embeddedIpv4(ip)
  if (ipv4 !== null) {
    const first = Number((ipv4 >> 24n) & 0xffn)
    const second = Number((ipv4 >> 16n) & 0xffn)
    const third = Number((ipv4 >> 8n) & 0xffn)
    if (first === 0 || first === 127) return 'loopback'
    if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) {
      return 'private'
    }
    if (first === 169 && second === 254) return 'link-local'
    if (first === 100 && second >= 64 && second <= 127) return 'non-global' // 100.64/10 CGNAT
    if (first >= 224) return 'non-global' // multicast, reserved and limited broadcast
    if (first === 192 && second === 0 && (third === 0 || third === 2)) return 'non-global'
    if (first === 192 && second === 88 && third === 99) return 'non-global'
    if (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) {
      return 'non-global'
    }
    if (first === 203 && second === 0 && third === 113) return 'non-global'
    return 'public'
  }
  if (ip.value === 0n || ip.value === 1n) return 'loopback'
  const firstGroup = Number(ip.value >> 112n)
  if (firstGroup >= 0xfc00 && firstGroup <= 0xfdff) return 'private'
  if ((firstGroup & 0xffc0) === 0xfe80) return 'link-local'
  // Only 2000::/3 is global unicast. IETF protocol assignments, documentation
  // and deprecated 6to4 blocks inside it are still not public request targets.
  if (firstGroup < 0x2000 || firstGroup > 0x3fff) return 'non-global'
  if (
    ip.value >> 105n === 0x2001n << 7n || // 2001::/23
    ip.value >> 108n === 0x3fffn << 4n || // 3fff::/20
    ip.value >> 96n === 0x20010db8n || // 2001:db8::/32
    ip.value >> 112n === 0x2002n // 2002::/16
  ) {
    return 'non-global'
  }
  return 'public'
}

function parseCidr(value: string): ParsedCidr | null {
  const slash = value.lastIndexOf('/')
  if (slash <= 0 || slash === value.length - 1) return null
  const ip = parseIp(value.slice(0, slash))
  const prefixText = value.slice(slash + 1)
  if (ip === null || !/^\d+$/.test(prefixText)) return null
  const prefix = Number(prefixText)
  const bits = ip.version === 4 ? 32 : 128
  if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > bits) return null
  return { ...ip, prefix }
}

function cidrContains(cidr: ParsedCidr, ip: ParsedIp): boolean {
  if (cidr.version === ip.version) {
    const shift = BigInt((cidr.version === 4 ? 32 : 128) - cidr.prefix)
    return cidr.value >> shift === ip.value >> shift
  }
  const ipv4 = embeddedIpv4(ip)
  if (cidr.version === 4 && ipv4 !== null) {
    const shift = BigInt(32 - cidr.prefix)
    return cidr.value >> shift === ipv4 >> shift
  }
  return false
}

const NAT64_CIDRS: readonly ParsedCidr[] = [
  parseCidr('64:ff9b::/96')!,
  parseCidr('64:ff9b:1::/48')!,
]

function urlHostname(url: URL): string {
  return url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname
}

const defaultDnsLookup: VaultDnsLookup = (hostname, options) => lookup(hostname, options)

/** Collaborators of one `httpVaultUse` call. */
export interface VaultUseDeps {
  db: DatabaseSync
  runtime: VaultRuntime
  /** Fetch implementation; tests inject a fake, production uses the global. */
  fetchImpl?: typeof fetch
  /** Clock override. */
  now?: () => number
  /** Audit sink; every call appends one `vault_use` row. */
  audit: VaultAuditSink
  /** Request timeout override, in milliseconds; defaults to {@link VAULT_USE_TIMEOUT_MS}. */
  timeoutMs?: number
  /** SSRF policy and DNS resolver override. */
  options?: VaultUseOptions
}

/** Result of one controlled HTTP request. */
export interface VaultUseResult {
  status: number
  contentType?: string
  bodyExcerpt: string
  truncated: boolean
  host: string
}

/** Whether `value` is a plain string map with non-empty values. */
function stringHeaders(value: unknown): Record<string, string> | null {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const headers: Record<string, string> = {}
  for (const [name, headerValue] of Object.entries(value)) {
    if (name.trim() === '' || typeof headerValue !== 'string') return null
    headers[name] = headerValue
  }
  return headers
}

/**
 * Read at most {@link VAULT_USE_BODY_LIMIT} bytes of a response body.
 *
 * @param response Fetch response.
 * @returns The decoded excerpt, whether more bytes existed and whether the
 *   stream failed before it ended (an abort turns that into a failed call).
 */
async function readBodyExcerpt(
  response: Response,
): Promise<{ body: string; truncated: boolean; failed: boolean }> {
  const stream = response.body
  if (stream === null) return { body: '', truncated: false, failed: false }
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  let truncated = false
  let failed = false
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (chunk.value === undefined) continue
      const remaining = VAULT_USE_BODY_LIMIT - bytes
      if (remaining <= 0) {
        truncated = true
        break
      }
      if (chunk.value.byteLength >= remaining) {
        const slice = chunk.value.subarray(0, remaining)
        text += decoder.decode(slice, { stream: true })
        bytes += slice.byteLength
        if (chunk.value.byteLength > remaining) {
          truncated = true
        } else {
          // The chunk ends exactly at the limit: only a further chunk tells us
          // whether the response was merely that size or larger.
          const next = await reader.read()
          if (!next.done) truncated = true
        }
        break
      }
      text += decoder.decode(chunk.value, { stream: true })
      bytes += chunk.value.byteLength
    }
    text += decoder.decode()
  } catch {
    // A body stream that fails after a status arrived still yields its prefix;
    // whether that is acceptable is the caller's decision (an abort is not).
    failed = true
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The connection teardown is best effort.
    }
  }
  return { body: text, truncated, failed }
}

/** Largest response content type echoed back to the model, in characters. */
const VAULT_USE_CONTENT_TYPE_LIMIT = 200

/**
 * Make one response header value safe to return without changing its meaning.
 *
 * A server controls this header, so it may carry C0 control characters or be
 * arbitrarily long. Newlines are the dangerous case (they could reflow a tool
 * result), so every control character is replaced by a space and the value is
 * length-capped. An empty result means the header is simply omitted.
 *
 * @param value Raw `content-type` header, or `null` when absent.
 * @returns A printable, bounded content type, or `undefined`.
 */
function sanitizeContentType(value: string | null): string | undefined {
  if (typeof value !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (cleaned === '') return undefined
  return cleaned.length <= VAULT_USE_CONTENT_TYPE_LIMIT
    ? cleaned
    : `${cleaned.slice(0, VAULT_USE_CONTENT_TYPE_LIMIT - 3)}...`
}

/**
 * Redact every secret-shaped span of a response excerpt.
 *
 * The exact injected value is removed first (a truthful echo), and the shared
 * scanner then removes anything else that looks like a credential, so a tool
 * result is never a path for a third-party secret into the model context. The
 * scan runs synchronously and without a capture hook: response text is never
 * vaulted, only redacted.
 *
 * @param body Raw excerpt.
 * @param secret Value injected into the request.
 * @returns The excerpt with the injected value and detected secrets redacted.
 */
function redactResponseBody(body: string, secret: string): string {
  const withoutSecret = secret === '' ? body : body.split(secret).join(RESPONSE_REDACTION)
  return redactSecrets(withoutSecret)
}

function ipAllowedByPolicy(
  ip: ParsedIp,
  cidrs: readonly ParsedCidr[],
  allowPrivateNetworks: boolean,
): boolean {
  if (cidrs.some((cidr) => cidrContains(cidr, ip))) return true
  const classification = classifyIp(ip)
  return classification === 'public' || (classification === 'private' && allowPrivateNetworks)
}

/** Validate a literal or every DNS answer before any secret is opened. */
async function validateNetworkTarget(
  hostname: string,
  options: VaultUseOptions | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<VaultUseErrorCode | null> {
  if (signal.aborted) return 'dns-failed'
  const configuredCidrs = options?.allowedCidrs ?? []
  if (!Array.isArray(configuredCidrs)) return 'invalid-network-options'
  const cidrs: ParsedCidr[] = []
  for (const value of configuredCidrs) {
    if (typeof value !== 'string') return 'invalid-network-options'
    const cidr = parseCidr(value)
    if (cidr === null) return 'invalid-network-options'
    cidrs.push(cidr)
  }
  const allowPrivateNetworks = options?.allowPrivateNetworks === true
  const literal = parseIp(hostname)
  if (literal !== null) {
    return ipAllowedByPolicy(literal, cidrs, allowPrivateNetworks) ? null : 'address-not-allowed'
  }

  // dns.lookup does not reliably honor AbortSignal, so the deadline is enforced
  // by racing the resolver. A late answer cannot reach decryption or fetch.
  const dnsSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => reject(new Error('DNS preflight aborted'))
    if (dnsSignal.aborted) onAbort()
    else dnsSignal.addEventListener('abort', onAbort, { once: true })
  })
  let answers: LookupAddress[]
  try {
    const pending = (options?.lookup ?? defaultDnsLookup)(hostname, {
      all: true,
      verbatim: true,
      signal: dnsSignal,
    })
    answers = await Promise.race([pending, aborted])
  } catch {
    return dnsSignal.aborted && !signal.aborted ? 'timeout' : 'dns-failed'
  } finally {
    dnsSignal.removeEventListener('abort', onAbort)
  }
  if (dnsSignal.aborted) return signal.aborted ? 'dns-failed' : 'timeout'
  if (!Array.isArray(answers) || answers.length === 0) return 'dns-failed'
  for (const answer of answers) {
    if (typeof answer?.address !== 'string') return 'dns-failed'
    const ip = parseIp(answer.address)
    if (ip === null) return 'dns-failed'
    if (!ipAllowedByPolicy(ip, cidrs, allowPrivateNetworks)) return 'address-not-allowed'
  }
  return null
}

/**
 * Send one allowlisted HTTP(S) request carrying a vault secret.
 *
 * Validation happens before decryption where possible: the URL must parse as
 * `http:`/`https:`, the method must be in the whitelist, and the target host
 * (including its port) must be listed on the entry. Literal addresses and every
 * DNS answer are checked against the global-unicast network policy before the
 * secret is opened. The secret is substituted into the URL and header values in memory
 * only, and the **substituted** URL is parsed again and must keep the same
 * protocol and host, carry no userinfo and match the allowlisted host (R17c).
 * The response excerpt is redacted (exact value plus scanner hits) and its
 * content type sanitized, the redirect mode is `manual` (3xx never followed),
 * the timeout is bounded and at most {@link VAULT_USE_BODY_LIMIT} bytes of the
 * body are read. 3xx/4xx/5xx are returned as data; only transport failures and
 * an aborted read throw. Every call appends exactly one `vault_use` audit row
 * without the secret. Because global `fetch` resolves DNS again after preflight,
 * successful network attempts record `dnsRebindingResidual: true`.
 *
 * @param deps Database, runtime, fetch, clock and audit sink.
 * @param input Entry id, URL, method and headers.
 * @returns The response status, sanitized content type, redacted excerpt and host.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultUseError} for a rejected URL/host/method/headers, an aborted
 *   read or a transport failure.
 */
export async function httpVaultUse(
  deps: VaultUseDeps,
  input: VaultUseInput,
): Promise<VaultUseResult> {
  requireUnlocked(deps.runtime)
  const now = deps.now ?? nowMs
  const id = typeof input?.id === 'string' ? input.id : ''
  const method = typeof input?.method === 'string' && input.method !== ''
    ? input.method.toUpperCase()
    : 'GET'
  const reject = (detail: Record<string, unknown>, code: VaultUseErrorCode): VaultUseError => {
    deps.audit({
      action: 'vault_use',
      memoryId: id,
      at: now(),
      detail: { id, method, status: 0, ok: false, error: code, ...detail },
    })
    return new VaultUseError(code)
  }

  const entry = getVaultEntry(deps.db, id)
  if (entry === null) throw reject({}, 'not-found')

  if (!(VAULT_USE_METHODS as readonly string[]).includes(method)) {
    throw reject({}, 'invalid-method')
  }

  const rawUrl = typeof input.url === 'string' ? input.url : ''
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw reject({}, 'invalid-url')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw reject({ host: parsed.host }, 'unsupported-protocol')
  }
  const host = parsed.host.toLowerCase()
  const allowed = entry.allowlist.some((candidate) => candidate.trim().toLowerCase() === host)
  if (!allowed) throw reject({ host }, 'host-not-allowed')

  const suppliedHeaders = stringHeaders(input.headers)
  if (suppliedHeaders === null) throw reject({ host }, 'invalid-headers')
  // An already-aborted call must not prompt a fetch or open a secret (R17d).
  if (isAborted(input.signal)) throw reject({ host }, 'cancelled')

  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : VAULT_USE_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal =
    input.signal === undefined ? timeoutSignal : AbortSignal.any([input.signal, timeoutSignal])

  const networkError = await validateNetworkTarget(
    urlHostname(parsed),
    deps.options,
    signal,
    timeoutMs,
  )
  if (networkError !== null) {
    const code: VaultUseErrorCode =
      networkError === 'dns-failed' && isAborted(input.signal)
        ? 'cancelled'
        : networkError === 'dns-failed' && isAborted(timeoutSignal)
          ? 'timeout'
          : networkError
    throw reject({ host }, code)
  }

  let secret: string
  try {
    secret = openEntryForRow(deps.runtime, entry)
  } catch (error) {
    deps.audit({
      action: 'vault_use',
      memoryId: entry.id,
      at: now(),
      detail: { id: entry.id, host, method, status: 0, ok: false, error: 'entry-unreadable' },
    })
    throw asEntryError(error)
  }

  const headers: Record<string, string> = { ...suppliedHeaders }
  if (!Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')) {
    headers['user-agent'] = VAULT_USE_USER_AGENT
  }
  for (const [name, value] of Object.entries(headers)) {
    headers[name] = value.split(SECRET_TOKEN).join(secret)
  }
  const targetUrl = rawUrl.split(SECRET_TOKEN).join(secret)
  // R17c: a secret may expand into URL syntax (`@`, `/`, `:`), so the template
  // that passed the allowlist is not proof of where the request actually goes.
  // Re-parse the substituted URL and require the same protocol and host, no
  // userinfo, and therefore the same allowlisted destination.
  let finalUrl: URL
  try {
    finalUrl = new URL(targetUrl)
  } catch {
    throw reject({ host }, 'invalid-url')
  }
  if (finalUrl.username !== '' || finalUrl.password !== '') {
    throw reject({ host }, 'invalid-url')
  }
  if (finalUrl.protocol !== parsed.protocol || finalUrl.host.toLowerCase() !== host) {
    throw reject({ host }, 'host-not-allowed')
  }

  let response: Response
  try {
    response = await (deps.fetchImpl ?? fetch)(targetUrl, {
      method,
      headers,
      redirect: 'manual',
      signal,
    })
  } catch {
    const code: VaultUseErrorCode = isAborted(input.signal)
      ? 'cancelled'
      : isAborted(timeoutSignal)
        ? 'timeout'
        : 'fetch-failed'
    deps.audit({
      action: 'vault_use',
      memoryId: entry.id,
      at: now(),
      detail: {
        id: entry.id,
        host,
        method,
        status: 0,
        ok: false,
        error: code,
        dnsRebindingResidual: true,
      },
    })
    throw new VaultUseError(code)
  }

  const { body, truncated, failed } = await readBodyExcerpt(response)
  // A read cut short by the abort is a failed call, not a partial success: the
  // status may have arrived, but the caller asked to stop and must learn it
  // (minor fix: an aborted body never masquerades as a complete response). Only
  // an actually interrupted stream counts, so a timeout that fires just after a
  // complete body does not turn a real response into an error.
  if (failed && (isAborted(timeoutSignal) || isAborted(input.signal))) {
    const code: VaultUseErrorCode = isAborted(input.signal) ? 'cancelled' : 'timeout'
    deps.audit({
      action: 'vault_use',
      memoryId: entry.id,
      at: now(),
      detail: {
        id: entry.id,
        host,
        method,
        status: 0,
        ok: false,
        error: code,
        dnsRebindingResidual: true,
      },
    })
    throw new VaultUseError(code)
  }
  // Neither a truthful echo of the injected value nor a third-party credential
  // in the body may reach the model through the tool result.
  const bodyExcerpt = redactResponseBody(body, secret)
  touchVaultEntry(deps.db, entry.id, now())
  const contentType = sanitizeContentType(response.headers.get('content-type'))
  deps.audit({
    action: 'vault_use',
    memoryId: entry.id,
    at: now(),
    detail: {
      id: entry.id,
      host,
      method,
      status: response.status,
      ok: response.ok,
      // fetch resolves the hostname again after this preflight; pinning the
      // validated address requires a custom dispatcher/lookup (v0.8.0 residual).
      dnsRebindingResidual: true,
    },
  })
  return {
    status: response.status,
    ...(contentType === undefined ? {} : { contentType }),
    bodyExcerpt,
    truncated,
    host,
  }
}

// ---------------------------------------------------------------------------
// Reveal approval
// ---------------------------------------------------------------------------

/** Collaborators of {@link revealVaultEntry}. */
export interface RevealDeps {
  db: DatabaseSync
  runtime: VaultRuntime
  /** DSH approval service; absent means reveal is unavailable (fail closed). */
  approval?: VaultApproval
  /** Calling agent, required by the approval service. */
  agent?: unknown
  /** Tool name presented in the approval prompt. */
  toolName: string
  /** Exact tool call, when the caller has one. */
  callId?: string
  /** Tool execution signal; aborts the pending prompt (R17d). */
  signal?: AbortSignal
  /** Clock override. */
  now?: () => number
  /** Audit sink; every attempt appends one `vault_reveal` row. */
  audit: VaultAuditSink
}

/**
 * Reveal one secret after a fresh DSH approval (R16c/R17d).
 *
 * Every call asks again - an entry's allowlist or automatic marker never skips
 * the prompt. The plaintext is opened only after an exact `allowed-once` answer;
 * `rejected`, `cancelled`, `unavailable`, a missing service or a throwing service
 * all fail closed and are audited (without the value). The tool execution signal
 * is forwarded to the approval service, so an aborted reveal withdraws the
 * pending prompt and reports `cancelled` instead of waiting for an answer.
 *
 * @param deps Database, runtime, approval service, agent, tool identity and audit sink.
 * @param id Entry id.
 * @returns The plaintext secret.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultEntryError} `not-found` for an unknown entry.
 * @throws {VaultApprovalError} `approval-unavailable`, `approval-denied` or `cancelled`.
 */
export async function revealVaultEntry(deps: RevealDeps, id: string): Promise<string> {
  requireUnlocked(deps.runtime)
  const now = deps.now ?? nowMs
  const entryId = requireString(id, 'id')
  const audit = (outcome: string, ok: boolean, at: number): void => {
    deps.audit({
      action: 'vault_reveal',
      memoryId: entryId,
      at,
      detail: { id: entryId, outcome, ok },
    })
  }
  const entry = getVaultEntry(deps.db, entryId)
  if (entry === null) {
    audit('not-found', false, now())
    throw new VaultEntryError('not-found')
  }

  try {
    await requestVaultApproval({
      ...(deps.approval === undefined ? {} : { approval: deps.approval }),
      agent: deps.agent,
      toolName: deps.toolName,
      ...(deps.callId === undefined ? {} : { callId: deps.callId }),
      reason: `vault entry ${entryId} requested a plaintext reveal`,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    })
  } catch (error) {
    if (error instanceof VaultApprovalError) {
      audit(error.code, false, now())
    }
    throw error
  }

  let secret: string
  try {
    secret = openEntryForRow(deps.runtime, entry)
  } catch (error) {
    audit('entry-unreadable', false, now())
    throw asEntryError(error)
  }
  touchVaultEntry(deps.db, entry.id, now())
  audit('allowed-once', true, now())
  return secret
}

// ---------------------------------------------------------------------------
// Placeholders
// ---------------------------------------------------------------------------

/**
 * Report the placeholder ids in `text` without ever expanding them (R16d).
 *
 * Both modes - `inject` for the system prompt and `tool` for tool results - keep `{{vault:<id>}}` verbatim; only `vault_use` substitutes a secret, and only
 * inside its controlled request.
 *
 * @param text Text that may reference vault entries.
 * @param opts `mode` labels the caller (`inject` or `tool`); neither expands.
 * @returns The unchanged text and every distinct placeholder id in first-use order.
 * @throws {TypeError} on a non-string text.
 */
export function resolvePlaceholders(
  text: string,
  opts: { mode?: 'inject' | 'tool' } = {},
): { text: string; ids: string[] } {
  if (typeof text !== 'string') throw new TypeError('vault placeholder text must be a string')
  if (opts.mode !== undefined && opts.mode !== 'inject' && opts.mode !== 'tool') {
    throw new TypeError('vault placeholder mode must be "inject" or "tool"')
  }
  // A text that references the same entry twice is one reference for every
  // caller that loads records by id: report each id once, in first-use order.
  return { text, ids: [...new Set(findPlaceholders(text))] }
}

// ---------------------------------------------------------------------------
// Internal (non-tool) entry operations for the T16 UI
// ---------------------------------------------------------------------------

/** Collaborators of {@link removeVaultEntry}. */
export interface RemoveEntryDeps {
  db: DatabaseSync
  /** Audit sink override; defaults to `audit_log` with `actor='vault'`. */
  audit?: VaultAuditSink
  /** Clock override. */
  now?: () => number
}

/**
 * Delete one entry as the user, without an approval prompt (T16 UI API).
 *
 * The model-callable `vault_delete` tool wraps this **after** its own DSH
 * approval (R17a). A settings page deleting an entry the user explicitly picked
 * is acting for the user, so asking the user to approve their own action would
 * be a prompt no one can answer; the settings UI calls this directly. The
 * result and the audit row never carry a secret.
 *
 * @param deps Database, audit sink and clock.
 * @param id Entry id.
 * @returns The id and whether an entry was removed.
 */
export function removeVaultEntry(
  deps: RemoveEntryDeps,
  id: string,
): { id: string; deleted: boolean } {
  const now = deps.now ?? nowMs
  const audit = deps.audit ?? vaultAuditSink(deps.db)
  const entryId = typeof id === 'string' ? id : ''
  const deleted = entryId === '' ? false : deleteVaultEntry(deps.db, entryId)
  audit({
    action: 'vault_delete',
    memoryId: entryId === '' ? null : entryId,
    at: now(),
    detail: { id: entryId, deleted },
  })
  return { id: entryId, deleted }
}

// ---------------------------------------------------------------------------
// Export / import
// ---------------------------------------------------------------------------

/** Optional seams shared by export and import. */
interface ExportSeams {
  /** Clock override. */
  now?: () => number
  /** Audit sink override; defaults to `audit_log` with `actor='vault'`. */
  audit?: VaultAuditSink
  /** Tool execution signal; an aborted call reports `cancelled` (R17d). */
  signal?: AbortSignal
}

/** Collaborators of {@link exportVault}. */
export interface ExportDeps extends ExportSeams {
  db: DatabaseSync
  runtime: VaultRuntime
  /** Passphrase protecting the exported blob (fresh salt and key). */
  passphrase: string
  /** Test-only scrypt cost override; the envelope records the cost it used. */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
}

/** Collaborators of {@link importVault}. */
export interface ImportDeps extends ExportSeams {
  db: DatabaseSync
  runtime: VaultRuntime
  /** Passphrase the blob was exported with. */
  passphrase: string
  /** The base64 export blob produced by {@link exportVault}. */
  blob: string
  /** Resource ceilings applied before decryption and per-entry sealing. */
  limits?: Partial<VaultImportLimits>
}

/** Hard ceilings for an untrusted vault import envelope. */
export interface VaultImportLimits {
  maxBlobBytes: number
  maxEntries: number
  maxPlaintextBytes: number
  maxScryptN: number
  maxScryptR: number
  maxScryptP: number
}

/** Conservative defaults; callers may lower them through {@link ImportDeps.limits}. */
export const DEFAULT_VAULT_IMPORT_LIMITS: Readonly<VaultImportLimits> = Object.freeze({
  maxBlobBytes: 16 * 1024 * 1024,
  maxEntries: 10_000,
  maxPlaintextBytes: 64 * 1024 * 1024,
  maxScryptN: DEFAULT_SCRYPT_N,
  maxScryptR: 16,
  maxScryptP: 4,
})

/** One entry inside the encrypted export document. */
interface ExportEntry {
  id: string
  name: string
  secret: string
  allowlist: string[]
  auto: boolean
  meta: unknown
  fingerprint?: string
}

/** The base64 envelope that wraps the encrypted export document. */
interface ExportEnvelope {
  salt: string
  N: number
  r: number
  p: number
  nonce: string
  tag: string
  ciphertext: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveImportLimits(limits: Partial<VaultImportLimits> | undefined): VaultImportLimits {
  const resolved: VaultImportLimits = {
    maxBlobBytes: limits?.maxBlobBytes ?? DEFAULT_VAULT_IMPORT_LIMITS.maxBlobBytes,
    maxEntries: limits?.maxEntries ?? DEFAULT_VAULT_IMPORT_LIMITS.maxEntries,
    maxPlaintextBytes: limits?.maxPlaintextBytes ?? DEFAULT_VAULT_IMPORT_LIMITS.maxPlaintextBytes,
    maxScryptN: limits?.maxScryptN ?? DEFAULT_VAULT_IMPORT_LIMITS.maxScryptN,
    maxScryptR: limits?.maxScryptR ?? DEFAULT_VAULT_IMPORT_LIMITS.maxScryptR,
    maxScryptP: limits?.maxScryptP ?? DEFAULT_VAULT_IMPORT_LIMITS.maxScryptP,
  }
  if (
    !Object.values(resolved).every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    )
  ) {
    throw new VaultExportError('invalid-import-limits')
  }
  return resolved
}

function base64Of(value: Buffer): string {
  return value.toString('base64')
}

/** Strict base64 decode; `null` when the value cannot be a binary blob. */
function base64Buffer(value: unknown): Buffer | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return null
  }
  const decoded = Buffer.from(value, 'base64')
  return decoded.length === 0 ? null : decoded
}

function validScryptCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 2
}

function validScryptFactor(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

/**
 * Export every vault entry under a fresh passphrase-derived key.
 *
 * This is the internal operation: the model-callable `vault_export` tool asks
 * for approval first (R17a), while the T16 settings UI may call this directly
 * because the user is exporting their own vault. The document inside the
 * envelope holds plaintext entries in memory only: it is encrypted with
 * AES-256-GCM under `scrypt(passphrase, random salt)`, with the fixed AAD
 * `vault-export:v1`, then base64-encoded together with its KDF parameters.
 * Nothing is logged and the blob is self-contained, so it can be imported on
 * another machine.
 *
 * @param deps Database, unlocked runtime, passphrase and seams.
 * @returns The base64 blob and the number of exported entries.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultExportError} `cancelled` when the caller aborted.
 */
export async function exportVault(deps: ExportDeps): Promise<{ blob: string; entries: number }> {
  requireUnlocked(deps.runtime)
  requireString(deps.passphrase, 'passphrase')
  if (isAborted(deps.signal)) throw new VaultExportError('cancelled')
  const now = deps.now ?? nowMs
  const audit = deps.audit ?? vaultAuditSink(deps.db)
  const rows = listVaultEntries(deps.db)
  const entries: ExportEntry[] = rows.map((row) => {
    const secret = openEntryForRow(deps.runtime, row)
    return {
      id: row.id,
      name: row.name,
      secret,
      allowlist: [...row.allowlist],
      auto: row.auto,
      meta: row.meta,
      ...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }),
    }
  })
  const document = { version: EXPORT_VERSION, createdAt: now(), entries }
  const params: ScryptParams = {
    N: deps.scrypt?.N ?? DEFAULT_SCRYPT_N,
    r: deps.scrypt?.r ?? DEFAULT_SCRYPT_R,
    p: deps.scrypt?.p ?? DEFAULT_SCRYPT_P,
    salt: randomBytes(32),
  }
  let key: Buffer | undefined
  try {
    key = scryptKey(deps.passphrase, params)
    const sealed = sealBuffer(key, Buffer.from(JSON.stringify(document), 'utf8'), EXPORT_AAD)
    const envelope: ExportEnvelope = {
      salt: base64Of(params.salt),
      N: params.N,
      r: params.r,
      p: params.p,
      nonce: base64Of(sealed.nonce),
      tag: base64Of(sealed.tag),
      ciphertext: base64Of(sealed.ciphertext),
    }
    if (isAborted(deps.signal)) throw new VaultExportError('cancelled')
    audit({
      action: 'vault_export',
      at: now(),
      detail: { entries: entries.length },
    })
    return {
      blob: Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64'),
      entries: entries.length,
    }
  } finally {
    zeroize(key)
  }
}

/**
 * Decode and open one export blob.
 *
 * @throws {VaultExportError} `corrupt-export` for a malformed envelope or document,
 *   `wrong-export-passphrase` when authenticated decryption fails, and
 *   `import-limit-exceeded` before any over-budget KDF or entry sealing work.
 */
function openExportBlob(
  blob: string,
  passphrase: string,
  limits: VaultImportLimits,
): Record<string, unknown> {
  if (typeof blob !== 'string' || Buffer.byteLength(blob, 'utf8') > limits.maxBlobBytes) {
    if (typeof blob === 'string') throw new VaultExportError('import-limit-exceeded')
    throw new VaultExportError('corrupt-export')
  }
  const envelopeBytes = base64Buffer(blob)
  if (envelopeBytes === null) throw new VaultExportError('corrupt-export')
  let envelope: unknown
  try {
    envelope = JSON.parse(envelopeBytes.toString('utf8'))
  } catch {
    throw new VaultExportError('corrupt-export')
  }
  if (!isRecord(envelope)) throw new VaultExportError('corrupt-export')
  const salt = base64Buffer(envelope.salt)
  const nonce = base64Buffer(envelope.nonce)
  const tag = base64Buffer(envelope.tag)
  const ciphertext = base64Buffer(envelope.ciphertext)
  if (
    salt === null ||
    salt.length < EXPORT_MIN_SALT_BYTES ||
    nonce === null ||
    nonce.length !== 12 ||
    tag === null ||
    tag.length !== 16 ||
    ciphertext === null ||
    !validScryptCost(envelope.N) ||
    !validScryptFactor(envelope.r) ||
    !validScryptFactor(envelope.p)
  ) {
    throw new VaultExportError('corrupt-export')
  }
  if (
    envelope.N > limits.maxScryptN ||
    envelope.r > limits.maxScryptR ||
    envelope.p > limits.maxScryptP ||
    // AES-GCM does not expand plaintext, so an oversized document can be
    // rejected before the expensive scrypt derivation.
    ciphertext.byteLength > limits.maxPlaintextBytes
  ) {
    throw new VaultExportError('import-limit-exceeded')
  }

  let key: Buffer | undefined
  let plaintext: Buffer
  try {
    key = scryptKey(passphrase, {
      N: envelope.N,
      r: envelope.r,
      p: envelope.p,
      salt,
    })
    plaintext = openSealed(key, { ciphertext, nonce, tag }, EXPORT_AAD)
    if (plaintext.byteLength > limits.maxPlaintextBytes) {
      throw new VaultExportError('import-limit-exceeded')
    }
  } catch (error) {
    if (error instanceof VaultExportError) throw error
    if (error instanceof VaultCryptoError) {
      throw new VaultExportError(
        error.code === 'auth-failed' ? 'wrong-export-passphrase' : 'corrupt-export',
      )
    }
    throw new VaultExportError('corrupt-export')
  } finally {
    zeroize(key)
  }

  let document: unknown
  try {
    document = JSON.parse(plaintext.toString('utf8'))
  } catch {
    throw new VaultExportError('corrupt-export')
  } finally {
    zeroize(plaintext)
  }
  if (!isRecord(document) || document.version !== EXPORT_VERSION || !Array.isArray(document.entries)) {
    throw new VaultExportError('corrupt-export')
  }
  if (document.entries.length > limits.maxEntries) {
    throw new VaultExportError('import-limit-exceeded')
  }
  return document
}

/** Validate one exported entry; throws `corrupt-export` on any malformed field. */
function parseExportEntry(value: unknown): ExportEntry {
  if (!isRecord(value)) throw new VaultExportError('corrupt-export')
  const { id, name, secret } = value
  if (
    typeof id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
    typeof name !== 'string' ||
    name.trim() === '' ||
    typeof secret !== 'string'
  ) {
    throw new VaultExportError('corrupt-export')
  }
  let allowlist: string[] = []
  if (value.allowlist !== undefined) {
    if (!Array.isArray(value.allowlist) || value.allowlist.some((host) => typeof host !== 'string')) {
      throw new VaultExportError('corrupt-export')
    }
    allowlist = value.allowlist as string[]
  }
  if (value.auto !== undefined && typeof value.auto !== 'boolean') {
    throw new VaultExportError('corrupt-export')
  }
  if (value.fingerprint !== undefined && typeof value.fingerprint !== 'string') {
    throw new VaultExportError('corrupt-export')
  }
  return {
    id,
    name,
    secret,
    allowlist,
    auto: value.auto === true,
    meta: value.meta ?? null,
    ...(typeof value.fingerprint === 'string' ? { fingerprint: value.fingerprint } : {}),
  }
}

/**
 * Import an export blob into this vault (same machine or a new one).
 *
 * This is the internal operation: the model-callable `vault_import` tool calls
 * it directly (import cannot disclose a secret, so it needs no approval) and
 * the T16 settings UI may call it for the user. The blob is decrypted with the
 * passphrase recorded in its envelope, then each entry is sealed with this
 * vault's master key and inserted with its allowlist, `auto` marker and
 * metadata. An entry is skipped when its id or its keyed fingerprint already
 * exists, so re-importing the same blob is a no-op. The whole import and its
 * audit row run in one transaction: a failure halfway (or an aborted call)
 * rolls back instead of leaving a partially imported vault. A wrong passphrase
 * and a structurally corrupt blob are reported separately; neither carries a
 * secret.
 *
 * @param deps Database, unlocked runtime, passphrase, blob and seams.
 * @returns How many entries were imported and skipped.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultExportError} `wrong-export-passphrase`, `corrupt-export`,
 *   `import-limit-exceeded`, `invalid-import-limits` or `cancelled`.
 */
export async function importVault(
  deps: ImportDeps,
): Promise<{ imported: number; skipped: number }> {
  requireUnlocked(deps.runtime)
  requireString(deps.passphrase, 'passphrase')
  if (isAborted(deps.signal)) throw new VaultExportError('cancelled')
  const now = deps.now ?? nowMs
  const audit = deps.audit ?? vaultAuditSink(deps.db)
  const limits = resolveImportLimits(deps.limits)
  const document = openExportBlob(deps.blob, deps.passphrase, limits)
  const entries = (document.entries as unknown[]).map(parseExportEntry)

  let imported = 0
  let skipped = 0
  // One transaction for the whole import: either every accepted entry and its
  // audit row commit, or the database is left exactly as it was.
  deps.db.exec('BEGIN IMMEDIATE')
  try {
    for (const entry of entries) {
      if (isAborted(deps.signal)) throw new VaultExportError('cancelled')
      if (getVaultEntry(deps.db, entry.id) !== null) {
        skipped += 1
        continue
      }
      const fingerprint = fingerprintVaultSecret(deps.runtime, entry.secret)
      const alreadyKnown =
        (fingerprint !== null && findByFingerprint(deps.db, fingerprint) !== null) ||
        (entry.fingerprint !== undefined && findByFingerprint(deps.db, entry.fingerprint) !== null)
      if (alreadyKnown) {
        skipped += 1
        continue
      }
      assertEntrySize(entry.secret, deps.runtime.cfg.maxEntryBytes ?? 65536)
      const blob = deps.runtime.sealEntry(entry.secret, vaultEntryAad(entry.id))
      addVaultEntry(deps.db, {
        id: entry.id,
        name: entry.name,
        ciphertext: blob.ciphertext,
        nonce: blob.nonce,
        tag: blob.tag,
        allowlist: entry.allowlist,
        auto: entry.auto,
        fingerprint: fingerprint ?? entry.fingerprint ?? null,
        meta: entry.meta,
        createdAt: now(),
        updatedAt: now(),
      })
      imported += 1
    }
    // The audit row commits with the entries, so the log can never claim an
    // import that was rolled back (or miss one that committed).
    audit({
      action: 'vault_import',
      at: now(),
      detail: { imported, skipped },
    })
    deps.db.exec('COMMIT')
  } catch (error) {
    try {
      deps.db.exec('ROLLBACK')
    } catch {
      // The original failure is the one worth reporting.
    }
    throw error
  }
  return { imported, skipped }
}

