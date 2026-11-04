/**
 * Vault entry operations (design 搂11.3-搂11.5, T15).
 *
 * This module is the only writer of `{{vault:<id>}}` placeholders and the only
 * place a plaintext secret leaves the vault:
 *
 * - `createAutoCapture` moves a secret detected in a conversation into the vault
 *   and returns its placeholder, so extraction only ever sees the placeholder;
 * - `httpVaultUse` injects a secret into one allowlisted HTTP(S) request 鈥?no
 *   local command, no redirect, bounded time and body size 鈥?and returns a
 *   redacted summary;
 * - `revealVaultEntry` asks the DSH approval service on **every** call and only
 *   returns plaintext for the exact `allowed-once` grant;
 * - `exportVault`/`importVault` move entries between machines under a fresh
 *   passphrase-derived key.
 *
 * Plaintext values are kept in local variables only: no function here logs a
 * secret, puts one into an audit row, an error message or a returned summary.
 * `resolvePlaceholders` never expands anything: injection and tool results keep
 * the placeholder verbatim (R16d).
 */
import type { DatabaseSync } from 'node:sqlite'
import { recordAudit } from '../store/audit.ts'
import {
  addVaultEntry,
  findByFingerprint,
  getVaultEntry,
  listVaultEntries,
  touchVaultEntry,
  type VaultRow,
} from '../store/vault.ts'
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
} from './crypto.ts'
import { assertEntrySize, VaultError } from './keyguard.ts'
import { findPlaceholders, makePlaceholder } from './placeholders.ts'

export { fingerprintOf }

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

/** AAD of the encrypted export envelope (design 搂11.2 export form). */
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
   * Optional raw master key, for adapters (mostly tests) that can expose it.
   * The keyguard-backed runtime exposes {@link VaultRuntime.fingerprint} instead
   * so the master key never leaves the vault closure.
   */
  openRaw?(): Buffer | undefined
  /** Optional keyed fingerprint, matching `fingerprintOf` of the vault key. */
  fingerprint?(secret: string): string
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

/** Failure modes of one reveal approval. */
export type VaultApprovalErrorCode = 'approval-unavailable' | 'approval-denied'

/** Thrown when reveal approval is missing, withdrawn or refused. */
export class VaultApprovalError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultApprovalErrorCode

  constructor(code: VaultApprovalErrorCode) {
    super(`vault_reveal was not approved (${code})`)
    this.name = 'VaultApprovalError'
    this.code = code
  }
}

/** Failure modes of export/import. */
export type VaultExportErrorCode = 'wrong-export-passphrase' | 'corrupt-export'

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

/** Compute the vault fingerprint with whatever the runtime offers. */
export function fingerprintVaultSecret(
  runtime: VaultRuntime,
  secret: string,
): string | null {
  if (typeof runtime.fingerprint === 'function') return runtime.fingerprint(secret)
  const raw = runtime.openRaw?.()
  return Buffer.isBuffer(raw) ? fingerprintOf(raw, secret) : null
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
}

/**
 * Build the automatic capture hook (R16f).
 *
 * A captured secret is stored once: the same value (by keyed fingerprint, or by
 * plaintext comparison when the runtime cannot fingerprint) reuses its entry and
 * only counts as a use. Every capture 鈥?new or deduplicated 鈥?appends one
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
      requireUnlocked(deps.runtime)
      const value = requireString(secret?.value, 'value')
      const pattern = requireString(secret?.pattern, 'pattern')
      const fingerprint = fingerprintVaultSecret(deps.runtime, value)

      if (fingerprint !== null) {
        const existing = findByFingerprint(deps.db, fingerprint)
        if (existing !== null) return touchAndAudit(existing.id, pattern)
      } else if (!warnedNoFingerprint) {
        warnedNoFingerprint = true
        try {
          deps.logger?.warn(
            'vault capture cannot fingerprint secrets in this runtime; falling back to plaintext comparison',
          )
        } catch {
          // Logging must never become the failure it reports.
        }
      }

      // Fallback path (and a second chance for rows written before fingerprints
      // existed): compare plaintext of already stored entries.
      for (const row of listVaultEntries(deps.db)) {
        let stored: string
        try {
          stored = deps.runtime.openEntry(
            { ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag },
            vaultEntryAad(row.id),
          )
        } catch {
          continue
        }
        if (stored === value) return touchAndAudit(row.id, pattern)
      }

      assertEntrySize(value, deps.runtime.cfg.maxEntryBytes ?? 65536)
      const id = newVaultId()
      const blob = deps.runtime.sealEntry(value, vaultEntryAad(id))
      const meta: Record<string, unknown> = { source: 'auto-capture', pattern }
      if (typeof secret.context === 'string' && secret.context !== '') {
        meta.context = secret.context
      }
      addVaultEntry(deps.db, {
        id,
        name: `auto:${pattern}`,
        ciphertext: blob.ciphertext,
        nonce: blob.nonce,
        tag: blob.tag,
        allowlist: [],
        auto: true,
        fingerprint,
        meta,
        createdAt: now(),
        updatedAt: now(),
      })
      audit({
        action: 'vault_auto_capture',
        memoryId: id,
        at: now(),
        detail: { id, pattern, source: 'auto-capture', deduplicated: false },
      })
      return makePlaceholder(id)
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
 * @returns The decoded excerpt and whether more bytes existed.
 */
async function readBodyExcerpt(response: Response): Promise<{ body: string; truncated: boolean }> {
  const stream = response.body
  if (stream === null) return { body: '', truncated: false }
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  let truncated = false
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
    // the status is the caller's signal, not the body.
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The connection teardown is best effort.
    }
  }
  return { body: text, truncated }
}

/**
 * Send one allowlisted HTTP(S) request carrying a vault secret.
 *
 * Validation happens before decryption where possible: the URL must parse as
 * `http:`/`https:`, the method must be in the whitelist, and the target host
 * (including its port) must be listed on the entry. The secret is substituted
 * into the URL and header values in memory only; the response excerpt is
 * redacted, the redirect mode is `manual` (3xx never followed), the timeout is
 * bounded and at most {@link VAULT_USE_BODY_LIMIT} bytes of the body are read.
 * 3xx/4xx/5xx are returned as data; only transport failures throw. Every call
 * appends exactly one `vault_use` audit row without the secret.
 *
 * @param deps Database, runtime, fetch, clock and audit sink.
 * @param input Entry id, URL, method and headers.
 * @returns The response status, content type, redacted excerpt and host.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultUseError} for a rejected URL/host/method/headers or a transport failure.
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

  let secret: string
  try {
    secret = deps.runtime.openEntry(
      { ciphertext: entry.ciphertext, nonce: entry.nonce, tag: entry.tag },
      vaultEntryAad(entry.id),
    )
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

  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : VAULT_USE_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal =
    input.signal === undefined ? timeoutSignal : AbortSignal.any([input.signal, timeoutSignal])

  let response: Response
  try {
    response = await (deps.fetchImpl ?? fetch)(targetUrl, {
      method,
      headers,
      redirect: 'manual',
      signal,
    })
  } catch {
    const code: VaultUseErrorCode = input.signal?.aborted
      ? 'cancelled'
      : timeoutSignal.aborted
        ? 'timeout'
        : 'fetch-failed'
    deps.audit({
      action: 'vault_use',
      memoryId: entry.id,
      at: now(),
      detail: { id: entry.id, host, method, status: 0, ok: false, error: code },
    })
    throw new VaultUseError(code)
  }

  const { body, truncated } = await readBodyExcerpt(response)
  // A truthful service echoing the injected value must not hand it back to the
  // model through the tool result.
  const bodyExcerpt = secret === '' ? body : body.split(secret).join(RESPONSE_REDACTION)
  touchVaultEntry(deps.db, entry.id, now())
  const contentType = response.headers.get('content-type') ?? undefined
  deps.audit({
    action: 'vault_use',
    memoryId: entry.id,
    at: now(),
    detail: { id: entry.id, host, method, status: response.status, ok: response.ok },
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
  /** Clock override. */
  now?: () => number
  /** Audit sink; every attempt appends one `vault_reveal` row. */
  audit: VaultAuditSink
}

/**
 * Reveal one secret after a fresh DSH approval (R16c).
 *
 * Every call asks again 鈥?an entry's allowlist or automatic marker never skips
 * the prompt. The plaintext is opened only after an exact `allowed-once` answer;
 * `rejected`, `cancelled`, `unavailable`, a missing service or a throwing service
 * all fail closed and are audited (without the value).
 *
 * @param deps Database, runtime, approval service, agent, tool identity and audit sink.
 * @param id Entry id.
 * @returns The plaintext secret.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultEntryError} `not-found` for an unknown entry.
 * @throws {VaultApprovalError} `approval-unavailable` or `approval-denied`.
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

  if (deps.approval === undefined || deps.agent === undefined) {
    audit('unavailable', false, now())
    throw new VaultApprovalError('approval-unavailable')
  }

  let outcome: string
  try {
    outcome = await deps.approval.request({
      agent: deps.agent,
      toolName: deps.toolName,
      ...(deps.callId === undefined ? {} : { callId: deps.callId }),
      reason: `vault entry ${entryId} requested a plaintext reveal`,
    })
  } catch {
    audit('unavailable', false, now())
    throw new VaultApprovalError('approval-unavailable')
  }
  if (outcome !== 'allowed-once') {
    audit(outcome, false, now())
    throw new VaultApprovalError('approval-denied')
  }

  let secret: string
  try {
    secret = deps.runtime.openEntry(
      { ciphertext: entry.ciphertext, nonce: entry.nonce, tag: entry.tag },
      vaultEntryAad(entry.id),
    )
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
 * Both modes 鈥?`inject` for the system prompt and `tool` for tool results 鈥? * keep `{{vault:<id>}}` verbatim; only `vault_use` substitutes a secret, and only
 * inside its controlled request.
 *
 * @param text Text that may reference vault entries.
 * @param opts `mode` labels the caller (`inject` or `tool`); neither expands.
 * @returns The unchanged text and every placeholder id in order.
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
  return { text, ids: findPlaceholders(text) }
}

// ---------------------------------------------------------------------------
// Export / import
// ---------------------------------------------------------------------------

/** Optional seams shared by export and import. */
interface ExportSeams {
  /** Clock override. */
  now?: () => number
  /** Test-only scrypt cost override; import always reads the envelope's cost. */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
}

/** Collaborators of {@link exportVault}. */
export interface ExportDeps extends ExportSeams {
  db: DatabaseSync
  runtime: VaultRuntime
  /** Passphrase protecting the exported blob (fresh salt and key). */
  passphrase: string
}

/** Collaborators of {@link importVault}. */
export interface ImportDeps extends ExportSeams {
  db: DatabaseSync
  runtime: VaultRuntime
  /** Passphrase the blob was exported with. */
  passphrase: string
  /** The base64 export blob produced by {@link exportVault}. */
  blob: string
}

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
 * The document inside the envelope holds plaintext entries in memory only: it is
 * encrypted with AES-256-GCM under `scrypt(passphrase, random salt)`, with the
 * fixed AAD `vault-export:v1`, then base64-encoded together with its KDF
 * parameters. Nothing is logged and the blob is self-contained, so it can be
 * imported on another machine.
 *
 * @param deps Database, unlocked runtime, passphrase and seams.
 * @returns The base64 blob and the number of exported entries.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 */
export async function exportVault(deps: ExportDeps): Promise<{ blob: string; entries: number }> {
  requireUnlocked(deps.runtime)
  requireString(deps.passphrase, 'passphrase')
  const now = deps.now ?? nowMs
  const rows = listVaultEntries(deps.db)
  const entries: ExportEntry[] = rows.map((row) => {
    const secret = deps.runtime.openEntry(
      { ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag },
      vaultEntryAad(row.id),
    )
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
    vaultAuditSink(deps.db)({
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
 *   `wrong-export-passphrase` when the authenticated decryption fails.
 */
function openExportBlob(blob: string, passphrase: string): Record<string, unknown> {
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
  } catch (error) {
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
 * The blob is decrypted with the passphrase recorded in its envelope, then each
 * entry is sealed with this vault's master key and inserted with its allowlist,
 * `auto` marker and metadata. An entry is skipped when its id or its keyed
 * fingerprint already exists, so re-importing the same blob is a no-op. A wrong
 * passphrase and a structurally corrupt blob are reported separately; neither
 * carries a secret.
 *
 * @param deps Database, unlocked runtime, passphrase, blob and seams.
 * @returns How many entries were imported and skipped.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 * @throws {VaultExportError} `wrong-export-passphrase` or `corrupt-export`.
 */
export async function importVault(
  deps: ImportDeps,
): Promise<{ imported: number; skipped: number }> {
  requireUnlocked(deps.runtime)
  requireString(deps.passphrase, 'passphrase')
  const now = deps.now ?? nowMs
  const document = openExportBlob(deps.blob, deps.passphrase)
  const entries = (document.entries as unknown[]).map(parseExportEntry)

  let imported = 0
  let skipped = 0
  for (const entry of entries) {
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
  vaultAuditSink(deps.db)({
    action: 'vault_import',
    at: now(),
    detail: { imported, skipped },
  })
  return { imported, skipped }
}

