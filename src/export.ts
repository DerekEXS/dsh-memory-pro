/**
 * Whole-store import/export (design §14.7, Task 18).
 *
 * Two directions, one self-describing JSON document:
 *
 * - `exportJson` reads every memory text column and every link, plus the vault
 *   entry **metadata** (never ciphertext, a nonce, a tag, a fingerprint or a
 *   secret). Embeddings are deliberately excluded: a vector is derived data that
 *   can be rebuilt, and shipping it would bind a backup to one embedding model.
 * - `importJson` validates the document strictly, then applies it with one of two
 *   strategies. `replace` clears `memories`, `memory_links` and `memory_hits` in
 *   one transaction before inserting (the vault is never cleared by a memory
 *   import). `merge` upserts by id, with the imported file authoritative for the
 *   text columns and `updatedAt` kept at the newer of the two sides.
 *
 * Vault secrets are the only payload that needs a passphrase:
 *
 * - [`exportVault`](./vault/use.ts) already produces an AES-256-GCM blob under a
 *   fresh scrypt key. With `includeVault` + `passphrase` + an unlocked runtime,
 *   that blob is embedded as `vault.secretsCipher`; the passphrase also wraps
 *   the whole document, so the memory text is never left readable next to an
 *   encrypted secrets blob.
 * - A whole-document envelope (`{encrypted:true, kdf, nonce, tag, ciphertext}`)
 *   is written whenever `passphrase` is set, and `importJson` detects and opens
 *   it automatically.
 *
 * Vault metadata is informational when no secrets blob accompanies it. Writing a
 * `vault_entries` row from metadata alone would create an entry whose ciphertext
 * does not exist - permanently unreadable and a false "lost key file" signal - so
 * a metadata-only import never touches the vault table.
 *
 * The runtime seam is a third, optional argument rather than part of
 * {@link ExportOptions}: the documented `exportJson(db, opts)` / `importJson(db,
 * text, opts)` calls keep working for memory-only documents, and only a caller
 * that exports or restores vault secrets supplies the unlocked {@link VaultRuntime}.
 */
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite'
import { isDecisionId, isEvidenceId } from './model/evidence.ts'
import { ftsDriftDetected, rebuildFts } from './store/fts.ts'
import {
  MEMORY_KINDS,
  MEMORY_ROLES,
  MEMORY_SCOPES,
  buildSearchText,
  type MemoryKind,
  type MemoryRole,
  type MemoryScope,
} from './store/memories.ts'
import { listVaultEntries } from './store/vault.ts'
import { redactSecrets } from './util/redact.ts'
import { nowMs } from './util/time.ts'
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
  type ScryptParams,
} from './vault/crypto.ts'
import { VaultError } from './vault/keyguard.ts'
import { VaultExportError, exportVault, importVault, type VaultRuntime } from './vault/use.ts'

/** Version of the document format this module writes and accepts. */
export const EXPORT_VERSION = 1

/** Marker that identifies this plugin's documents. */
export const EXPORT_PLUGIN = 'dsh-memory-pro'

/** Largest document `importJson` accepts, in bytes (50 MiB). */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024

/** AAD of the whole-document encryption envelope. */
const ENVELOPE_AAD = Buffer.from('dsh-memory-export:v1', 'utf8')

/** Smallest accepted scrypt salt in an envelope, in bytes. */
const MIN_SALT_BYTES = 8

/** Field limits applied by {@link validateExportDocument}. */
const MAX_ID_CHARS = 128
const MAX_L0_CHARS = 4000
const MAX_L1_CHARS = 100_000
const MAX_L2_CHARS = 1_000_000
const MAX_TAGS = 64
const MAX_TAG_CHARS = 128
/** Largest serialized `provenance` value an import accepts or an export writes. */
const MAX_PROVENANCE_CHARS = 16_384
const MAX_MEMORIES = 200_000
const MAX_LINKS = 200_000
const MAX_VAULT_ENTRIES = 10_000
const MAX_VAULT_ID_CHARS = 64
const MAX_VAULT_NAME_CHARS = 256
const MAX_ALLOWLIST_HOSTS = 256
/** Largest allowlist host an import accepts (DNS presentation maximum). */
const MAX_ALLOWLIST_HOST_CHARS = 255
/** Largest serialized vault `meta` value an import accepts or an export writes. */
const MAX_VAULT_META_CHARS = 16_384

/**
 * Fallback text lengths used when a document does not fit the import size cap
 * even after every `l2` was dropped. They are far below the import bounds, so
 * the second reduction always removes a meaningful amount of data.
 */
const SIZE_LIMIT_L1_CHARS = 8_000
const SIZE_LIMIT_L0_CHARS = 500

/** Options of {@link exportJson}. */
export interface ExportOptions {
  /** Protects vault secrets; without vault secrets it encrypts the whole file. */
  passphrase?: string
  /** Include the vault secrets blob (needs `passphrase` and an unlocked vault). */
  includeVault?: boolean
  /** Indent the JSON output for a human-readable backup. */
  pretty?: boolean
  /**
   * Test-only override of {@link MAX_IMPORT_BYTES} for the exported document.
   *
   * Production callers omit it: the size guard exists so the document this
   * module writes is always importable, and a test can exercise the reduction
   * path without building a 50 MiB store. The value is the import cap the
   * result must respect.
   */
  maxBytes?: number
  /** Event time written to `exportedAt`; defaults to the wall clock. */
  now?: number
}

/** Options of {@link importJson}. */
export interface ImportOptions {
  /** Passphrase of the whole-document envelope or of the vault secrets blob. */
  passphrase?: string
  /** `replace` swaps the store; `merge` upserts by id. */
  strategy: 'merge' | 'replace'
  /** Redact secrets recursively from memory text, tags and provenance; defaults to false for compatibility. */
  redactSecrets?: boolean
  /** Event time used for rows without timestamps; defaults to the wall clock. */
  now?: number
  /**
   * Test-only override of {@link MAX_IMPORT_BYTES}.
   *
   * Production callers omit it: the cap exists so an accidental or hostile file
   * is rejected before it is parsed, and a test can exercise that path without
   * allocating 50 MiB.
   */
  maxBytes?: number
}

/** Optional collaborators of an export/import that touches vault secrets. */
export interface ExportSeams {
  /** Unlocked vault runtime; required for `includeVault` and for `secretsCipher`. */
  vault?: VaultRuntime
  /** Test-only scrypt cost override for the whole-document envelope. */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
  /**
   * FTS repair action of `importJson`; defaults to {@link rebuildFts}.
   *
   * The import writes `search_text` for every row it inserts or updates, and the
   * store triggers keep `memories_fts` current, so a consistent database needs no
   * rebuild. `importJson` runs a cheap drift probe and calls this action only
   * when a content/index row mismatch is detected. The action is injectable so a
   * test can prove a healthy import never rebuilds.
   */
  repairFts?: (db: DatabaseSync) => void
}

/** One memory as the document stores it: every text column, no vector. */
export interface ExportMemory {
  id: string
  scope: string
  kind: string
  tier: number
  status: string
  l0: string
  l1: string
  l2: string | null
  tags: string[]
  importance: number
  confidence: number
  category: string | null
  projectKey: string | null
  pinned: boolean
  /** Retrieval role; `null` when a legacy document predates the field. */
  role: MemoryRole | null
  /**
   * Whose words this row rests on: user / assistant / manual.
   *
   * `null` when the document predates the field, or when the evidence was never recorded.
   * Without it a round-trip would silently drop the verdict the injection gate reads.
   */
  basis?: 'user' | 'assistant' | 'manual' | null
  /**
   * Who may see this memory: project / shared / global.
   *
   * `null` when a document predates the field; the importer then leaves the stored value
   * alone instead of resetting it to the column default.
   */
  visibility: 'project' | 'shared' | 'global' | null
  /** Pin lifetime; `null` when the row carries no pin mode. */
  pinMode: 'permanent' | 'decaying' | null
  /** Explicit pin expiry in epoch milliseconds; `null` when there is none. */
  coreUntil: number | null
  promoteScore: number
  hitCount: number
  provenance: unknown
  createdAt: number
  updatedAt: number
  lastHitAt: number | null
  lastInjectedAt: number | null
  summarizedAt: number | null
}

/** One stored memory edge. */
export interface ExportLink {
  from: string
  to: string
  rel: string
  createdAt: number
}

/** One vault entry as metadata only; the secret is never part of this shape. */
export interface ExportVaultEntry {
  id: string
  name: string
  allowlist: string[]
  auto: boolean
  meta: unknown
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
  uses: number
}

/** The vault section of a document. */
export interface ExportVault {
  /** Metadata rows, safe to read and display. */
  entries: ExportVaultEntry[]
  /** AES-256-GCM blob from `exportVault`, present only in a secrets export. */
  secretsCipher?: string
  /** Number of entries described by `entries`, always equal to its length. */
  count: number
}

/** The validated, plaintext document shape. */
export interface ExportDocument {
  version: 1
  plugin: 'dsh-memory-pro'
  exportedAt: number
  encrypted?: false
  memories: ExportMemory[]
  links: ExportLink[]
  vault?: ExportVault
}

/** One whole-document encryption envelope. Every binary field is base64. */
export interface EncryptedExportEnvelope {
  version: 1
  encrypted: true
  kdf: { N: number; r: number; p: number; salt: string }
  nonce: string
  tag: string
  ciphertext: string
}

/** What {@link exportJson} produced. */
export interface ExportResult {
  /** Serialized document (or envelope), ready to write to disk. */
  text: string
  /** Byte length of `text` in UTF-8. */
  bytes: number
  memories: number
  links: number
  vaultEntries: number
  /** `true` only when the whole document is encrypted. */
  encrypted: boolean
  /**
   * Value-free notes about content dropped to fit the import limits.
   *
   * An export always applies the same bounds an import enforces, so a document
   * this module wrote can always be imported again; a truncation is reported
   * here rather than silently losing data.
   */
  warnings: string[]
}

/** What {@link importJson} changed. */
export interface ImportResult {
  imported: number
  updated: number
  skipped: number
  links: number
  vaultImported: number
  /**
   * Value-free notes about work that did not happen, for example vault secrets
   * that could not be imported. Never silent: a partial import is reported.
   */
  warnings: string[]
}

/** Failure modes of the document layer. */
export type ExportErrorCode =
  | 'invalid-document'
  | 'unsupported-version'
  | 'corrupt-payload'
  | 'invalid-passphrase'
  | 'vault-locked'
  | 'vault-passphrase-required'
  | 'wrong-passphrase'
  | 'export-too-large'

/** Thrown when a document or an envelope cannot be used. Carries no payload. */
export class ExportError extends Error {
  /** Machine-readable failure classification. */
  readonly code: ExportErrorCode

  constructor(code: ExportErrorCode, message?: string) {
    super(message ?? defaultExportMessage(code))
    this.name = 'ExportError'
    this.code = code
  }
}

function defaultExportMessage(code: ExportErrorCode): string {
  switch (code) {
    case 'invalid-document':
      return 'the import document is not a valid dsh-memory-pro export'
    case 'unsupported-version':
      return 'the import document was written by an unsupported export version'
    case 'corrupt-payload':
      return 'the import document is corrupt'
    case 'invalid-passphrase':
      return 'the passphrase must be a non-empty string'
    case 'vault-locked':
      return 'the vault must be unlocked to export or import its secrets'
    case 'vault-passphrase-required':
      return 'exporting vault secrets requires a passphrase'
    case 'wrong-passphrase':
      return 'the passphrase does not open this document'
    case 'export-too-large':
      return 'the store does not fit the import size limit even after dropping full text'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Redact every string leaf except format-validated provenance identifiers. */
function redactStringLeaves(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key === 'evidenceId' || key === 'summaryOf') {
      return isEvidenceId(value) ? value : redactSecrets(value)
    }
    if (key === 'decisionId') return isDecisionId(value) ? value : redactSecrets(value)
    if (key === 'summaryPreviousHash' && /^sha256:[0-9a-f]{64}$/u.test(value)) return value
    if (key === 'speaker' && (value === 'user' || value === 'assistant')) return value
    return redactSecrets(value)
  }
  if (Array.isArray(value)) return value.map((item) => redactStringLeaves(item))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, item]) => [childKey, redactStringLeaves(item, childKey)]),
    )
  }
  return value
}

/** Apply the optional UI restore redaction to every user-controlled memory field. */
function redactMemorySecrets(memory: ExportMemory): ExportMemory {
  return {
    ...memory,
    l0: redactSecrets(memory.l0),
    l1: redactSecrets(memory.l1),
    l2: memory.l2 === null ? null : redactSecrets(memory.l2),
    tags: memory.tags.map((tag) => redactSecrets(tag)),
    provenance: redactStringLeaves(memory.provenance),
  }
}

function asText(value: SQLOutputValue): string {
  return typeof value === 'string' ? value : ''
}

function asNullableText(value: SQLOutputValue): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: SQLOutputValue, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asNullableNumber(value: SQLOutputValue): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Read a stored retrieval role; a hand-edited value falls back to `broad`. */
function roleFromRow(value: SQLOutputValue): MemoryRole {
  return typeof value === 'string' && (MEMORY_ROLES as readonly string[]).includes(value)
    ? (value as MemoryRole)
    : 'broad'
}

/** Decode a JSON column, tolerating a hand-edited value. */
function jsonOf(value: SQLOutputValue, fallback: unknown): unknown {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function tagsOf(value: SQLOutputValue): string[] {
  const parsed = jsonOf(value, [])
  return Array.isArray(parsed)
    ? parsed.filter((tag): tag is string => typeof tag === 'string')
    : []
}

function invalid(message?: string): ExportError {
  return new ExportError('invalid-document', message)
}

/**
 * Non-fatal repairs the validator applies while reading a document.
 *
 * A backup written by an older build (or by a third-party tool) is not rejected
 * because one optional field exceeds a newer bound: the field is dropped or cut
 * and the count becomes a warning on the import result.
 */
interface ValidationNotes {
  /** Memories whose oversized `provenance` was dropped. */
  provenanceDropped: number
  /** Vault entry names cut to the import bound. */
  vaultNamesTruncated: number
  /** Vault allowlist hosts dropped as blank, over-long or over the count cap. */
  allowlistHostsDropped: number
  /** Vault entries whose oversized `meta` was dropped. */
  vaultMetaDropped: number
}

/** Fresh validation counters. */
function noValidationNotes(): ValidationNotes {
  return { provenanceDropped: 0, vaultNamesTruncated: 0, allowlistHostsDropped: 0, vaultMetaDropped: 0 }
}

/**
 * Bound one provenance value by its serialized size.
 *
 * Provenance is free-form JSON, so unlike the text columns it has no natural
 * character limit. An oversized value is dropped (never truncated: half a JSON
 * document is not provenance) and counted, so an old backup still imports.
 */
function provenanceOf(value: unknown, notes: ValidationNotes | null): unknown {
  if (value === undefined) return null
  const text = JSON.stringify(value)
  if (typeof text !== 'string' || text.length > MAX_PROVENANCE_CHARS) {
    if (notes !== null) notes.provenanceDropped += 1
    return null
  }
  return value
}

/** Require a plain object field. */
function objectField(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`"${name}" must be an object`)
  return value
}

/** Require an array field, bounded. */
function arrayField(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw invalid(`"${name}" must be an array`)
  if (value.length > max) throw invalid(`"${name}" has too many entries`)
  return value
}

/** Require a non-empty string of bounded length. */
function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`"${name}" must be a non-empty string`)
  }
  if (value.length > max) throw invalid(`"${name}" is longer than ${max} characters`)
  return value
}

/** Require an optional string; `null` is accepted when `nullable`. */
function optionalText(value: unknown, name: string, max: number, nullable: boolean): string | null {
  if (value === undefined || (nullable && value === null)) return null
  if (typeof value !== 'string') throw invalid(`"${name}" must be a string`)
  if (value.length > max) throw invalid(`"${name}" is longer than ${max} characters`)
  return value
}

/** Require a finite number, optionally clamped onto a range. */
function numberField(
  value: unknown,
  name: string,
  options: { fallback?: number; min?: number; max?: number } = {},
): number {
  if (value === undefined && options.fallback !== undefined) return options.fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalid(`"${name}" must be a finite number`)
  }
  const min = options.min ?? Number.NEGATIVE_INFINITY
  const max = options.max ?? Number.POSITIVE_INFINITY
  return Math.min(max, Math.max(min, value))
}

/** Require an optional finite number, preserving `null`. */
function optionalNumber(value: unknown, name: string, fallback: number | null): number | null {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalid(`"${name}" must be a non-negative finite number`)
  }
  return value
}

/** Require a non-negative integer field. */
function integerField(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalid(`"${name}" must be a finite number`)
  }
  return Math.max(0, Math.trunc(value))
}

/** Normalize a memory kind, tolerating only the documented set. */
function memoryKindOf(value: unknown): MemoryKind {
  if (typeof value !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(value)) {
    throw invalid(`"kind" must be one of ${MEMORY_KINDS.join(', ')}`)
  }
  return value as MemoryKind
}

/** Normalize a memory scope, tolerating only the documented set. */
function memoryScopeOf(value: unknown): MemoryScope {
  if (typeof value !== 'string' || !(MEMORY_SCOPES as readonly string[]).includes(value)) {
    throw invalid(`"scope" must be one of ${MEMORY_SCOPES.join(', ')}`)
  }
  return value as MemoryScope
}

/** Normalize a retrieval role, tolerating only the documented set. */
function memoryRoleOf(value: unknown): MemoryRole {
  if (typeof value !== 'string' || !(MEMORY_ROLES as readonly string[]).includes(value)) {
    throw invalid(`"role" must be one of ${MEMORY_ROLES.join(', ')}`)
  }
  return value as MemoryRole
}

/** Normalize a pin lifetime; `null` is a valid value meaning no pin mode. */
function pinModeOf(value: unknown): 'permanent' | 'decaying' | null {
  if (value === null) return null
  if (value === 'permanent' || value === 'decaying') return value
  throw invalid('"pinMode" must be "permanent", "decaying" or null')
}

/** Require an optional finite integer expiry in epoch milliseconds. */
function coreUntilOf(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw invalid('"coreUntil" must be a finite integer or null')
  }
  return value
}

/** Normalize one imported memory; fills defaults and clamps numeric ranges. */
function memoryOf(value: unknown, at: number, notes: ValidationNotes | null): ExportMemory {
  if (!isRecord(value)) throw invalid('every "memories" entry must be an object')
  const id = requiredText(value.id, 'id', MAX_ID_CHARS)
  const scope = memoryScopeOf(value.scope)
  const kind = memoryKindOf(value.kind)
  const l0 = requiredText(value.l0, 'l0', MAX_L0_CHARS)
  const l1 = requiredText(value.l1, 'l1', MAX_L1_CHARS)
  const projectKey = optionalText(value.projectKey, 'projectKey', MAX_ID_CHARS, true)
  if (scope === 'project' && (projectKey === null || projectKey.trim() === '')) {
    throw invalid('a project-scoped memory needs a projectKey')
  }
  const tags = arrayField(value.tags ?? [], 'tags', MAX_TAGS).map((tag) => {
    if (typeof tag !== 'string' || tag.trim() === '') {
      throw invalid('every tag must be a non-empty string')
    }
    if (tag.length > MAX_TAG_CHARS) throw invalid(`a tag is longer than ${MAX_TAG_CHARS} characters`)
    return tag
  })
  const status = value.status ?? 'active'
  if (status !== 'active' && status !== 'archived') {
    throw invalid('"status" must be active or archived')
  }
  const pinned = value.pinned ?? false
  if (typeof pinned !== 'boolean') throw invalid('"pinned" must be a boolean')
  // A document written before these fields existed omits them; absence is not
  // an error, it means the import has to derive or default the pin state.
  const role = value.role === undefined ? null : memoryRoleOf(value.role)
  // Absent in a document written before the field existed; `null` then means "leave the
  // stored value alone", not "reset to the default".
  const visibilityValue = value.visibility
  if (
    visibilityValue !== undefined &&
    visibilityValue !== 'project' &&
    visibilityValue !== 'shared' &&
    visibilityValue !== 'global'
  ) {
    throw invalid('"visibility" must be project, shared or global')
  }
  const visibility = visibilityValue === undefined ? null : visibilityValue
  // Absence preserves the stored verdict on merge; an explicit null clears it.
  const basisValue = value.basis
  if (basisValue !== undefined && basisValue !== null && basisValue !== 'user' && basisValue !== 'assistant' && basisValue !== 'manual') {
    throw invalid('"basis" must be user, assistant, manual or null')
  }
  const basis = basisValue === undefined ? undefined : basisValue
  const pinMode = value.pinMode === undefined ? null : pinModeOf(value.pinMode)
  const coreUntil = coreUntilOf(value.coreUntil)
  return {
    id,
    scope,
    kind,
    tier: Math.min(3, Math.max(1, Math.trunc(numberField(value.tier, 'tier', { fallback: 2 })))),
    status,
    l0,
    l1,
    l2: optionalText(value.l2, 'l2', MAX_L2_CHARS, true),
    tags,
    importance: numberField(value.importance, 'importance', { fallback: 0.5, min: 0, max: 1 }),
    confidence: numberField(value.confidence, 'confidence', { fallback: 0.5, min: 0, max: 1 }),
    category: optionalText(value.category, 'category', MAX_ID_CHARS, true),
    projectKey,
    pinned,
    basis,
    role,
    visibility,
    pinMode,
    coreUntil,
    promoteScore: numberField(value.promoteScore, 'promoteScore', { fallback: 0 }),
    hitCount: integerField(value.hitCount, 'hitCount', 0),
    provenance: provenanceOf(value.provenance, notes),
    createdAt: numberField(value.createdAt, 'createdAt', { fallback: at, min: 0 }),
    updatedAt: numberField(value.updatedAt, 'updatedAt', { fallback: at, min: 0 }),
    lastHitAt: optionalNumber(value.lastHitAt, 'lastHitAt', null),
    lastInjectedAt: optionalNumber(value.lastInjectedAt, 'lastInjectedAt', null),
    summarizedAt: optionalNumber(value.summarizedAt, 'summarizedAt', null),
  }
}

/** Normalize one imported link. */
function linkOf(value: unknown, at: number): ExportLink {
  if (!isRecord(value)) throw invalid('every "links" entry must be an object')
  return {
    from: requiredText(value.from, 'from', MAX_ID_CHARS),
    to: requiredText(value.to, 'to', MAX_ID_CHARS),
    rel: requiredText(value.rel, 'rel', MAX_TAG_CHARS * 4),
    createdAt: numberField(value.createdAt, 'createdAt', { fallback: at, min: 0 }),
  }
}

/**
 * Normalize a document allowlist the way an import accepts it.
 *
 * Hosts are trimmed; blank, over-long and hosts past the count cap are dropped
 * and counted, duplicates collapse. Rejecting the whole document for one junk
 * host would make an old backup unusable, so the repair is reported instead.
 */
function importAllowlist(value: unknown, notes: ValidationNotes | null): string[] {
  if (!Array.isArray(value)) throw invalid('"allowlist" must be an array')
  const hosts: string[] = []
  const seen = new Set<string>()
  for (const host of value) {
    if (typeof host !== 'string') throw invalid('every allowlist host must be a string')
    const normalized = host.trim()
    if (normalized === '' || normalized.length > MAX_ALLOWLIST_HOST_CHARS) {
      if (notes !== null) notes.allowlistHostsDropped += 1
      continue
    }
    if (seen.has(normalized)) continue
    if (hosts.length >= MAX_ALLOWLIST_HOSTS) {
      if (notes !== null) notes.allowlistHostsDropped += 1
      continue
    }
    seen.add(normalized)
    hosts.push(normalized)
  }
  return hosts
}

/** Normalize one vault metadata entry; secret fields are rejected by omission. */
function vaultEntryOf(value: unknown, at: number, notes: ValidationNotes | null): ExportVaultEntry {
  if (!isRecord(value)) throw invalid('every "vault.entries" entry must be an object')
  const id = requiredText(value.id, 'vault id', MAX_VAULT_ID_CHARS)
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid('a vault entry id is not URL-safe')
  const allowlist = importAllowlist(value.allowlist ?? [], notes)
  if (typeof value.name !== 'string' || value.name.trim() === '') {
    throw invalid('"vault name" must be a non-empty string')
  }
  let name = value.name
  if (name.length > MAX_VAULT_NAME_CHARS) {
    name = name.slice(0, MAX_VAULT_NAME_CHARS)
    // A pathological all-whitespace prefix would make the entry unimportable
    // again; the id is always a usable label.
    if (name.trim() === '') name = id
    if (notes !== null) notes.vaultNamesTruncated += 1
  }
  let meta = value.meta === undefined ? null : value.meta
  if (meta !== null && meta !== undefined) {
    const serialized = JSON.stringify(meta)
    if (typeof serialized !== 'string' || serialized.length > MAX_VAULT_META_CHARS) {
      meta = null
      if (notes !== null) notes.vaultMetaDropped += 1
    }
  }
  const auto = value.auto ?? false
  if (typeof auto !== 'boolean') throw invalid('"auto" must be a boolean')
  return {
    id,
    name,
    allowlist,
    auto,
    meta,
    createdAt: numberField(value.createdAt, 'createdAt', { fallback: at, min: 0 }),
    updatedAt: numberField(value.updatedAt, 'updatedAt', { fallback: at, min: 0 }),
    lastUsedAt: optionalNumber(value.lastUsedAt, 'lastUsedAt', null),
    uses: integerField(value.uses, 'uses', 0),
  }
}

/**
 * Validate and normalize one plaintext export document.
 *
 * Unknown properties are ignored; known properties are type-checked, lengths are
 * bounded and numeric ranges are clamped. Duplicate memory or vault ids are a
 * document error rather than last-one-wins, because the alternative silently
 * drops data. Optional fields a newer bound cannot represent (an oversized
 * `provenance` or vault `meta`) are dropped instead of rejecting the document;
 * {@link importJson} reports those repairs in its `warnings`.
 *
 * @param value Parsed JSON value.
 * @returns The normalized document, safe to import.
 * @throws {ExportError} `invalid-document` or `unsupported-version`.
 */
export function validateExportDocument(value: unknown): ExportDocument {
  return validateDocument(value, null)
}

/**
 * Internal validator; `notes` collects the non-fatal repairs a caller reports.
 */
function validateDocument(value: unknown, notes: ValidationNotes | null): ExportDocument {
  if (!isRecord(value)) throw invalid('the document must be a JSON object')
  if (value.version !== EXPORT_VERSION) {
    if (typeof value.version === 'number' && Number.isFinite(value.version)) {
      throw new ExportError('unsupported-version')
    }
    throw invalid('"version" must be 1')
  }
  if (value.plugin !== EXPORT_PLUGIN) throw invalid(`"plugin" must be "${EXPORT_PLUGIN}"`)
  if (value.encrypted === true) {
    throw invalid('an encrypted envelope is not a plaintext document')
  }
  if (value.encrypted !== undefined && value.encrypted !== false) {
    throw invalid('"encrypted" must be false when present')
  }
  const exportedAt = numberField(value.exportedAt, 'exportedAt', { fallback: nowMs(), min: 0 })
  const memories = arrayField(value.memories, 'memories', MAX_MEMORIES).map((memory) =>
    memoryOf(memory, exportedAt, notes),
  )
  const ids = new Set<string>()
  for (const memory of memories) {
    if (ids.has(memory.id)) throw invalid(`duplicate memory id "${memory.id}"`)
    ids.add(memory.id)
  }
  const links = arrayField(value.links, 'links', MAX_LINKS).map((link) => linkOf(link, exportedAt))

  let vault: ExportVault | undefined
  if (value.vault !== undefined) {
    const record = objectField(value.vault, 'vault')
    const entries = arrayField(record.entries, 'vault.entries', MAX_VAULT_ENTRIES).map((entry) =>
      vaultEntryOf(entry, exportedAt, notes),
    )
    const vaultIds = new Set<string>()
    for (const entry of entries) {
      if (vaultIds.has(entry.id)) throw invalid(`duplicate vault entry id "${entry.id}"`)
      vaultIds.add(entry.id)
    }
    if (entries.length === 0) {
      // The count is required but may legitimately be zero.
      integerField(record.count, 'vault.count', 0)
    }
    const count = integerField(record.count, 'vault.count', entries.length)
    if (count !== entries.length) {
      throw invalid('"vault.count" must equal the number of exported entries')
    }
    const secretsCipher = record.secretsCipher
    if (secretsCipher !== undefined && (typeof secretsCipher !== 'string' || secretsCipher === '')) {
      throw invalid('"vault.secretsCipher" must be a non-empty string')
    }
    vault = {
      entries,
      count,
      ...(typeof secretsCipher === 'string' ? { secretsCipher } : {}),
    }
  }

  return {
    version: EXPORT_VERSION,
    plugin: EXPORT_PLUGIN,
    exportedAt,
    memories,
    links,
    ...(vault === undefined ? {} : { vault }),
  }
}

/** Render the repairs recorded while validating a legacy document. */
function validationWarnings(notes: ValidationNotes): string[] {
  const warnings: string[] = []
  if (notes.provenanceDropped > 0) {
    warnings.push(
      `${notes.provenanceDropped} memories had provenance larger than ${MAX_PROVENANCE_CHARS} characters dropped`,
    )
  }
  if (notes.vaultNamesTruncated > 0) {
    warnings.push(
      `${notes.vaultNamesTruncated} vault entry names were truncated to ${MAX_VAULT_NAME_CHARS} characters`,
    )
  }
  if (notes.allowlistHostsDropped > 0) {
    warnings.push(
      `${notes.allowlistHostsDropped} vault allowlist hosts were blank, longer than ${MAX_ALLOWLIST_HOST_CHARS} characters or beyond the ${MAX_ALLOWLIST_HOSTS}-host limit and were dropped`,
    )
  }
  if (notes.vaultMetaDropped > 0) {
    warnings.push(
      `${notes.vaultMetaDropped} vault entries had metadata larger than ${MAX_VAULT_META_CHARS} characters dropped`,
    )
  }
  return warnings
}

/** SQL column list of one exported memory, in document field order. */
const MEMORY_COLUMNS = `id, scope, kind, visibility, tier, status, l0, l1, l2, tags, importance, confidence,
  category, project_key, pinned, role, pin_mode, core_until, promote_score, hit_count, provenance,
  created_at, updated_at, last_hit_at, last_injected_at, summarized_at, basis`

/**
 * Read a stored `basis` value, keeping only the three legal spellings.
 *
 * @param value Raw column value.
 * @returns The basis, or `null` when the column is empty or unrecognised.
 */
function basisOf(value: SQLOutputValue): 'user' | 'assistant' | 'manual' | null {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === 'user' || text === 'assistant' || text === 'manual' ? text : null
}

/** Decode one memory row (without its vector) into the document shape. */
function memoryFromRow(row: Record<string, SQLOutputValue>): ExportMemory {
  return {
    id: asText(row.id),
    scope: asText(row.scope),
    kind: asText(row.kind),
    tier: asNumber(row.tier, 2),
    status: asText(row.status),
    // An unrecognised value must not travel as if it meant something.
    basis: basisOf(row.basis),
    l0: asText(row.l0),
    l1: asText(row.l1),
    l2: asNullableText(row.l2),
    tags: tagsOf(row.tags),
    importance: asNumber(row.importance, 0.5),
    confidence: asNumber(row.confidence, 0.5),
    category: asNullableText(row.category),
    projectKey: asNullableText(row.project_key),
    pinned: asNumber(row.pinned, 0) === 1,
    role: roleFromRow(row.role),
    visibility:
      row.visibility === 'project' || row.visibility === 'shared' || row.visibility === 'global'
        ? row.visibility
        : null,
    pinMode: row.pin_mode === 'permanent' || row.pin_mode === 'decaying' ? row.pin_mode : null,
    coreUntil: asNullableNumber(row.core_until),
    promoteScore: asNumber(row.promote_score, 0),
    hitCount: asNumber(row.hit_count, 0),
    provenance: jsonOf(row.provenance, null),
    createdAt: asNumber(row.created_at, 0),
    updatedAt: asNumber(row.updated_at, 0),
    lastHitAt: asNullableNumber(row.last_hit_at),
    lastInjectedAt: asNullableNumber(row.last_injected_at),
    summarizedAt: asNullableNumber(row.summarized_at),
  }
}

/** Read every memory text column an export needs. */
function readMemories(db: DatabaseSync): ExportMemory[] {
  const rows = db
    .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories ORDER BY created_at, id`)
    .all() as Array<Record<string, SQLOutputValue>>
  return rows.map(memoryFromRow)
}

/** Read every stored memory edge. */
function readLinks(db: DatabaseSync): ExportLink[] {
  const rows = db
    .prepare('SELECT from_id, to_id, rel, created_at FROM memory_links ORDER BY rowid')
    .all() as Array<Record<string, SQLOutputValue>>
  return rows.map((row) => ({
    from: asText(row.from_id),
    to: asText(row.to_id),
    rel: asText(row.rel),
    createdAt: asNumber(row.created_at, 0),
  }))
}

/** Build the metadata-only vault section. */
function readVaultMeta(db: DatabaseSync): ExportVault {
  const entries = listVaultEntries(db).map((row) => ({
    id: row.id,
    name: row.name,
    allowlist: [...row.allowlist],
    auto: row.auto,
    meta: row.meta,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt,
    uses: row.uses,
  }))
  return { entries, count: entries.length }
}

/** A normalized passphrase, or `undefined` when none was supplied. */
function passphraseOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  // R18b: an explicit empty passphrase is a caller error, never a silent
  // downgrade to an unencrypted export.
  if (typeof value !== 'string' || value === '') throw new ExportError('invalid-passphrase')
  return value
}

/** How many rows each export bound changed, one counter per field. */
interface ExportTruncation {
  l0: number
  l1: number
  l2: number
  tags: number
  provenance: number
  projectKey: number
  category: number
  linkRel: number
  memories: number
  links: number
  vaultEntries: number
  vaultIds: number
  vaultName: number
  vaultAllowlist: number
  vaultMeta: number
  /** Full text dropped to fit the import size limit. */
  sizeL2: number
  /** `l1` shortened to fit the import size limit. */
  sizeL1: number
  /** `l0` shortened to fit the import size limit. */
  sizeL0: number
  /** Links left out to fit the import size limit. */
  sizeLinks: number
}

/** Fresh counters of one export. */
function noTruncation(): ExportTruncation {
  return {
    l0: 0,
    l1: 0,
    l2: 0,
    tags: 0,
    provenance: 0,
    projectKey: 0,
    category: 0,
    linkRel: 0,
    memories: 0,
    links: 0,
    vaultEntries: 0,
    vaultIds: 0,
    vaultName: 0,
    vaultAllowlist: 0,
    vaultMeta: 0,
    sizeL2: 0,
    sizeL1: 0,
    sizeL0: 0,
    sizeLinks: 0,
  }
}

/** Cut one string to `max` characters, reporting whether it changed. */
function clampText(value: string, max: number): { value: string; changed: boolean } {
  return value.length > max
    ? { value: value.slice(0, max), changed: true }
    : { value, changed: false }
}

/**
 * Normalize one memory's tags to what an import accepts.
 *
 * Non-string, blank and over-long tags and any tag past the count limit are
 * dropped or cut, so an export can never produce a document its own import
 * rejects.
 */
function clampTags(tags: readonly string[]): { tags: string[]; changed: boolean } {
  const kept: string[] = []
  let changed = false
  for (const tag of tags) {
    if (typeof tag !== 'string' || tag.trim() === '') {
      changed = true
      continue
    }
    if (kept.length >= MAX_TAGS) {
      changed = true
      continue
    }
    const clamped = clampText(tag, MAX_TAG_CHARS)
    if (clamped.changed) changed = true
    kept.push(clamped.value)
  }
  return { tags: kept, changed }
}

/**
 * Apply every import bound to one exported memory (R18c).
 *
 * Text is truncated, an over-long provenance is dropped and the counters record
 * what changed so the caller can report a warning. The result is guaranteed to
 * pass {@link validateExportDocument}.
 */
function clampMemoryForExport(memory: ExportMemory, counts: ExportTruncation): ExportMemory {
  const l0 = clampText(memory.l0, MAX_L0_CHARS)
  const l1 = clampText(memory.l1, MAX_L1_CHARS)
  const l2 =
    memory.l2 === null ? null : clampText(memory.l2, MAX_L2_CHARS)
  const tags = clampTags(memory.tags)
  let provenance = memory.provenance
  if (provenance !== null && provenance !== undefined) {
    const serialized = JSON.stringify(provenance)
    if (typeof serialized === 'string' && serialized.length > MAX_PROVENANCE_CHARS) {
      provenance = null
      counts.provenance += 1
    }
  }
  if (l0.changed) counts.l0 += 1
  if (l1.changed) counts.l1 += 1
  if (l2 !== null && l2.changed) counts.l2 += 1
  if (tags.changed) counts.tags += 1
  const projectKey =
    memory.projectKey === null ? null : clampText(memory.projectKey, MAX_ID_CHARS)
  const category = memory.category === null ? null : clampText(memory.category, MAX_ID_CHARS)
  if (projectKey !== null && projectKey.changed) counts.projectKey += 1
  if (category !== null && category.changed) counts.category += 1
  return {
    ...memory,
    l0: l0.value,
    l1: l1.value,
    l2: l2 === null ? null : l2.value,
    tags: tags.tags,
    provenance,
    projectKey: projectKey === null ? null : projectKey.value,
    category: category === null ? null : category.value,
  }
}

/** Render the truncation counters as value-free warnings. */
function exportWarnings(counts: ExportTruncation): string[] {
  const warnings: string[] = []
  if (counts.memories > 0) {
    warnings.push(`${counts.memories} memories exceeded the ${MAX_MEMORIES}-memory export limit and were left out`)
  }
  if (counts.links > 0) {
    warnings.push(`${counts.links} links exceeded the ${MAX_LINKS}-link export limit and were left out`)
  }
  if (counts.vaultEntries > 0) {
    warnings.push(
      `${counts.vaultEntries} vault entries exceeded the ${MAX_VAULT_ENTRIES}-entry metadata export limit`,
    )
  }
  if (counts.vaultIds > 0) {
    warnings.push(
      `${counts.vaultIds} vault entries had an invalid id and were left out of the metadata`,
    )
  }
  if (counts.vaultName > 0) {
    warnings.push(
      `${counts.vaultName} vault entry names were normalized to at most ${MAX_VAULT_NAME_CHARS} characters`,
    )
  }
  if (counts.vaultAllowlist > 0) {
    warnings.push(
      `${counts.vaultAllowlist} vault entries had allowlist hosts dropped (blank, duplicate, longer than ${MAX_ALLOWLIST_HOST_CHARS} characters or beyond the ${MAX_ALLOWLIST_HOSTS}-host limit)`,
    )
  }
  if (counts.vaultMeta > 0) {
    warnings.push(
      `${counts.vaultMeta} vault entries had metadata larger than ${MAX_VAULT_META_CHARS} characters dropped`,
    )
  }
  if (counts.l0 > 0) {
    warnings.push(`${counts.l0} memories had l0 truncated to ${MAX_L0_CHARS} characters`)
  }
  if (counts.l1 > 0) {
    warnings.push(`${counts.l1} memories had l1 truncated to ${MAX_L1_CHARS} characters`)
  }
  if (counts.l2 > 0) {
    warnings.push(`${counts.l2} memories had l2 truncated to ${MAX_L2_CHARS} characters`)
  }
  if (counts.sizeL2 > 0) {
    warnings.push(
      `${counts.sizeL2} memories had full text (l2) dropped so the document fits the import size limit`,
    )
  }
  if (counts.sizeL1 > 0) {
    warnings.push(
      `${counts.sizeL1} memories had l1 shortened to ${SIZE_LIMIT_L1_CHARS} characters so the document fits the import size limit`,
    )
  }
  if (counts.sizeL0 > 0) {
    warnings.push(
      `${counts.sizeL0} memories had l0 shortened to ${SIZE_LIMIT_L0_CHARS} characters so the document fits the import size limit`,
    )
  }
  if (counts.sizeLinks > 0) {
    warnings.push(
      `${counts.sizeLinks} links were left out so the document fits the import size limit`,
    )
  }
  if (counts.tags > 0) {
    warnings.push(
      `${counts.tags} memories had their tags normalized to at most ${MAX_TAGS} tags of ${MAX_TAG_CHARS} characters`,
    )
  }
  if (counts.provenance > 0) {
    warnings.push(
      `${counts.provenance} memories had provenance larger than ${MAX_PROVENANCE_CHARS} characters dropped`,
    )
  }
  if (counts.projectKey > 0) {
    warnings.push(`${counts.projectKey} memories had projectKey truncated to ${MAX_ID_CHARS} characters`)
  }
  if (counts.category > 0) {
    warnings.push(`${counts.category} memories had category truncated to ${MAX_ID_CHARS} characters`)
  }
  if (counts.linkRel > 0) {
    warnings.push(`${counts.linkRel} links had rel truncated to ${MAX_TAG_CHARS * 4} characters`)
  }
  return warnings
}

/**
 * Apply the import bounds to one exported link.
 *
 * The relationship label is the only free-form column of an edge; ids are
 * generated values and are checked by the import without truncation.
 */
function clampLinkForExport(link: ExportLink, counts: ExportTruncation): ExportLink {
  const rel = clampText(link.rel, MAX_TAG_CHARS * 4)
  if (rel.changed) counts.linkRel += 1
  return rel.changed ? { ...link, rel: rel.value } : link
}

/**
 * Apply the import bounds to one exported vault allowlist.
 *
 * Blank hosts, duplicates, hosts longer than a hostname may be and any host past
 * the count cap are dropped; the entry itself is kept (an empty allowlist fails
 * closed, so dropping a host never widens access).
 */
function clampAllowlistForExport(hosts: readonly string[]): {
  allowlist: string[]
  changed: boolean
} {
  const allowlist: string[] = []
  const seen = new Set<string>()
  let changed = false
  for (const host of hosts) {
    if (typeof host !== 'string') {
      changed = true
      continue
    }
    const normalized = host.trim()
    if (normalized === '' || normalized.length > MAX_ALLOWLIST_HOST_CHARS) {
      changed = true
      continue
    }
    if (seen.has(normalized)) {
      changed = true
      continue
    }
    if (allowlist.length >= MAX_ALLOWLIST_HOSTS) {
      changed = true
      continue
    }
    seen.add(normalized)
    allowlist.push(normalized)
  }
  return { allowlist, changed }
}

/**
 * Apply every import bound to one exported vault metadata entry (R18f).
 *
 * The vault table accepts labels and allowlists the model wrote without a size
 * bound, and an imported secrets blob can carry arbitrary metadata. Exporting
 * that verbatim produced a document this module's own import rejected, so the
 * metadata is normalized here exactly as the importer reads it. `null` means the
 * id itself is invalid and the entry cannot be described at all.
 */
function clampVaultEntryForExport(
  entry: ExportVaultEntry,
  counts: ExportTruncation,
): ExportVaultEntry | null {
  if (!/^[A-Za-z0-9_-]+$/.test(entry.id) || entry.id.length > MAX_VAULT_ID_CHARS) {
    counts.vaultIds += 1
    return null
  }
  let name = typeof entry.name === 'string' ? entry.name : ''
  if (name.trim() === '') {
    name = entry.id
    counts.vaultName += 1
  } else {
    const clamped = clampText(name, MAX_VAULT_NAME_CHARS)
    if (clamped.changed) {
      name = clamped.value
      if (name.trim() === '') name = entry.id
      counts.vaultName += 1
    }
  }
  const allowlist = clampAllowlistForExport(entry.allowlist)
  if (allowlist.changed) counts.vaultAllowlist += 1
  let meta = entry.meta
  if (meta !== null && meta !== undefined) {
    const serialized = JSON.stringify(meta)
    if (typeof serialized !== 'string' || serialized.length > MAX_VAULT_META_CHARS) {
      meta = null
      counts.vaultMeta += 1
    }
  }
  return { ...entry, name, allowlist: allowlist.allowlist, meta }
}

/** Seal one document into its envelope. Binary fields are base64. */
function sealDocument(
  document: ExportDocument,
  passphrase: string,
  scrypt: Pick<ScryptParams, 'N' | 'r' | 'p'> | undefined,
): string {
  const params: ScryptParams = {
    N: scrypt?.N ?? DEFAULT_SCRYPT_N,
    r: scrypt?.r ?? DEFAULT_SCRYPT_R,
    p: scrypt?.p ?? DEFAULT_SCRYPT_P,
    salt: randomBytes(32),
  }
  let key: Buffer | undefined
  let plaintext: Buffer | undefined
  try {
    key = scryptKey(passphrase, params)
    plaintext = Buffer.from(JSON.stringify(document), 'utf8')
    const sealed = sealBuffer(key, plaintext, ENVELOPE_AAD)
    const envelope: EncryptedExportEnvelope = {
      version: EXPORT_VERSION,
      encrypted: true,
      kdf: {
        N: params.N,
        r: params.r,
        p: params.p,
        salt: params.salt.toString('base64'),
      },
      nonce: sealed.nonce.toString('base64'),
      tag: sealed.tag.toString('base64'),
      ciphertext: sealed.ciphertext.toString('base64'),
    }
    return JSON.stringify(envelope)
  } finally {
    zeroize(key)
    zeroize(plaintext)
  }
}

/** Strict base64 decode; `null` when the value cannot be a binary field. */
function decodeBase64(value: unknown): Buffer | null {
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

/** Validate and open one encrypted envelope. */
function openDocument(value: Record<string, unknown>, passphrase: string | undefined): string {
  if (passphrase === undefined) throw new ExportError('wrong-passphrase')
  if (value.version !== EXPORT_VERSION) throw new ExportError('unsupported-version')
  const kdf = value.kdf
  if (!isRecord(kdf)) throw new ExportError('corrupt-payload')
  const salt = decodeBase64(kdf.salt)
  const nonce = decodeBase64(value.nonce)
  const tag = decodeBase64(value.tag)
  const ciphertext = decodeBase64(value.ciphertext)
  if (
    salt === null ||
    salt.length < MIN_SALT_BYTES ||
    nonce === null ||
    nonce.length !== 12 ||
    tag === null ||
    tag.length !== 16 ||
    ciphertext === null ||
    typeof kdf.N !== 'number' ||
    typeof kdf.r !== 'number' ||
    typeof kdf.p !== 'number' ||
    !Number.isInteger(kdf.N) ||
    !Number.isInteger(kdf.r) ||
    !Number.isInteger(kdf.p) ||
    kdf.N < 2 ||
    kdf.N > 2 ** 20 ||
    (kdf.N & (kdf.N - 1)) !== 0 ||
    kdf.r < 1 ||
    kdf.r > 16 ||
    kdf.p < 1 ||
    kdf.p > 4 ||
    kdf.r * kdf.p > 64
  ) {
    throw new ExportError('corrupt-payload')
  }

  let key: Buffer | undefined
  let plaintext: Buffer | undefined
  try {
    key = scryptKey(passphrase, { N: kdf.N, r: kdf.r, p: kdf.p, salt })
    plaintext = openSealed(key, { ciphertext, nonce, tag }, ENVELOPE_AAD)
    return plaintext.toString('utf8')
  } catch (error) {
    if (error instanceof VaultCryptoError) {
      if (error.code === 'auth-failed') throw new ExportError('wrong-passphrase')
    }
    throw new ExportError('corrupt-payload')
  } finally {
    zeroize(key)
    zeroize(plaintext)
  }
}

/**
 * Parse one export document and open its envelope when it is encrypted.
 *
 * This is the detection step `importJson` runs, exposed without any database
 * access so a backup can be inspected (or asserted on) without importing it.
 *
 * @param text Serialized document or encrypted envelope.
 * @param passphrase Passphrase of the envelope, required when it is encrypted.
 * @returns The plaintext document value, still unvalidated.
 * @throws {ExportError} `corrupt-payload` for unparsable JSON or a non-JSON
 *   plaintext, `wrong-passphrase`/`invalid-passphrase` for an unusable envelope.
 */
export function openExportDocument(text: string, passphrase?: string): unknown {
  if (typeof text !== 'string' || text === '') throw new ExportError('corrupt-payload')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ExportError('corrupt-payload')
  }
  if (!isRecord(parsed) || parsed.encrypted !== true) return parsed
  const plaintext = openDocument(parsed, passphraseOf(passphrase))
  try {
    return JSON.parse(plaintext)
  } catch {
    throw new ExportError('corrupt-payload')
  }
}

/**
 * Export the store as one JSON document.
 *
 * @param db Open memory database.
 * @param opts Passphrase, vault-secret opt-in, pretty printing, clock and the
 *   test-only byte-cap override.
 * @param seams Unlocked vault runtime, required when `includeVault` is set.
 * @returns The serialized document and its counts. A passphrase always encrypts
 *   the whole document, including a nested `vault.secretsCipher`.
 * @throws {ExportError} `vault-passphrase-required` / `vault-locked` for a vault
 *   export that cannot be protected or unlocked, and `export-too-large` when the
 *   document cannot be reduced under the import byte cap.
 */
export async function exportJson(
  db: DatabaseSync,
  opts: ExportOptions = {},
  seams: ExportSeams = {},
): Promise<ExportResult> {
  const at = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : nowMs()
  const passphrase = passphraseOf(opts.passphrase)
  const counts = noTruncation()

  // R18c: apply the import bounds before writing, so a document this module
  // produces is always importable. Truncations are reported, never silent.
  let memories = readMemories(db)
  if (memories.length > MAX_MEMORIES) {
    counts.memories = memories.length - MAX_MEMORIES
    memories = memories.slice(0, MAX_MEMORIES)
  }
  memories = memories.map((memory) => clampMemoryForExport(memory, counts))
  let links = readLinks(db)
  if (links.length > MAX_LINKS) {
    counts.links = links.length - MAX_LINKS
    links = links.slice(0, MAX_LINKS)
  }
  links = links.map((link) => clampLinkForExport(link, counts))
  const vaultMeta = readVaultMeta(db)
  let vaultEntries = vaultMeta.entries
  if (vaultEntries.length > MAX_VAULT_ENTRIES) {
    counts.vaultEntries = vaultEntries.length - MAX_VAULT_ENTRIES
    vaultEntries = vaultEntries.slice(0, MAX_VAULT_ENTRIES)
  }
  vaultEntries = vaultEntries
    .map((entry) => clampVaultEntryForExport(entry, counts))
    .filter((entry): entry is ExportVaultEntry => entry !== null)
  const vault: ExportVault = { entries: vaultEntries, count: vaultEntries.length }
  // The count the caller sees is what the document actually carries: every
  // secret in the blob for a secrets export, the metadata rows otherwise.
  let vaultCount = vaultEntries.length

  if (opts.includeVault === true) {
    if (passphrase === undefined) throw new ExportError('vault-passphrase-required')
    const runtime = seams.vault
    if (runtime === undefined || !runtime.isUnlocked()) throw new ExportError('vault-locked')
    let exported: { blob: string; entries: number }
    try {
      exported = await exportVault({
        db,
        runtime,
        passphrase,
        now: () => at,
        ...(seams.scrypt === undefined ? {} : { scrypt: seams.scrypt }),
      })
    } catch (error) {
      if (error instanceof VaultError && error.code === 'locked') {
        throw new ExportError('vault-locked')
      }
      throw error
    }
    // The metadata cap and the secrets blob are independent: the blob always
    // carries every entry, while the document describes at most the cap.
    vault.secretsCipher = exported.blob
    vaultCount = exported.entries
  }

  const document: ExportDocument = {
    version: EXPORT_VERSION,
    plugin: EXPORT_PLUGIN,
    exportedAt: at,
    memories,
    links,
    vault,
  }
  const pretty = opts.pretty === true
  // A passphrase always protects the whole document, including the nested
  // vault-secrets blob: an `includeVault` export must not leave the memory text
  // readable just because the secrets half is encrypted (the UI promise is one
  // protected backup, and import's envelope detection already accepts a
  // ciphertext that itself carries `vault.secretsCipher`).
  const sealWhole = passphrase !== undefined
  const render = (): string =>
    sealWhole
      ? sealDocument(document, passphrase, seams.scrypt)
      : JSON.stringify(document, null, pretty ? 2 : 0)
  /** The import cap this document must respect. */
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : MAX_IMPORT_BYTES
  let text = render()

  // R18c follow-up: field-by-field import bounds are not enough, the *whole*
  // document must respect the same byte cap `importJson` enforces, or the
  // backup it just wrote would be rejected by its own importer. Reduction is
  // staged from the least- to the most-destructive: full text first, then the
  // long overview, the summary line and finally links. Every change is counted
  // and reported; a document that still does not fit fails instead of writing
  // an un-restorable file.
  const stages: Array<() => boolean> = [
    () => {
      let dropped = 0
      for (const memory of memories) {
        if (memory.l2 === null) continue
        memory.l2 = null
        dropped += 1
      }
      counts.sizeL2 += dropped
      return dropped > 0
    },
    () => {
      let shortened = 0
      for (const memory of memories) {
        if (memory.l1.length <= SIZE_LIMIT_L1_CHARS) continue
        memory.l1 = memory.l1.slice(0, SIZE_LIMIT_L1_CHARS)
        shortened += 1
      }
      counts.sizeL1 += shortened
      return shortened > 0
    },
    () => {
      let shortened = 0
      for (const memory of memories) {
        if (memory.l0.length <= SIZE_LIMIT_L0_CHARS) continue
        memory.l0 = memory.l0.slice(0, SIZE_LIMIT_L0_CHARS)
        shortened += 1
      }
      counts.sizeL0 += shortened
      return shortened > 0
    },
    () => {
      const dropped = links.length
      if (dropped === 0) return false
      document.links = []
      links = document.links
      counts.sizeLinks += dropped
      return true
    },
  ]
  for (const stage of stages) {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) break
    if (stage()) text = render()
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ExportError(
      'export-too-large',
      `the store still exceeds the ${maxBytes}-byte import size limit after dropping full text and shortening summaries`,
    )
  }

  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    memories: memories.length,
    links: links.length,
    vaultEntries: vaultCount,
    encrypted: sealWhole,
    warnings: exportWarnings(counts),
  }
}

/** Build the canonical FTS source text for one imported memory. */
function searchTextOf(memory: ExportMemory): string {
  if (memory.kind === 'project_index') return ''
  return buildSearchText({
    l0: memory.l0,
    l1: memory.l1,
    ...(memory.l2 === null ? {} : { body: memory.l2 }),
    tags: memory.tags,
  })
}

/** `INSERT` of one imported memory; prepared once per import. */
const INSERT_MEMORY_SQL = `INSERT INTO memories (
       id, scope, kind, project_key, tier, pool, cold_since, status, l0, l1, l2,
       category, importance, confidence, tags, provenance, search_text, created_at,
       updated_at, last_hit_at, last_injected_at, hit_count, promote_score, pinned,
       role, pin_mode, core_until, summarized_at, embedding_signature, vector, basis
     ) VALUES (
       ?, ?, ?, ?, ?, CASE WHEN ? >= 3 THEN 'cold' ELSE 'active' END,
       CASE WHEN ? >= 3 THEN ? ELSE NULL END, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`

/**
 * `UPDATE` of one existing memory, keeping a still-valid local vector.
 *
 * `role` is written through `COALESCE`: a legacy document carries no role, and
 * the pre-v0.3.1 import left the stored role untouched in that case. A document
 * that names a role still wins.
 */
const UPDATE_MEMORY_SQL = `UPDATE memories
        SET scope = ?, kind = ?, project_key = ?, tier = ?,
            pool = CASE WHEN ? >= 3 THEN 'cold' ELSE 'active' END,
            cold_since = CASE WHEN ? >= 3 THEN COALESCE(cold_since, updated_at) ELSE NULL END,
            status = ?,
            l0 = ?, l1 = ?, l2 = ?, category = ?, importance = ?, confidence = ?,
            tags = ?, provenance = ?, search_text = ?, created_at = ?, updated_at = ?,
            last_hit_at = ?, last_injected_at = ?, hit_count = ?, promote_score = ?,
            pinned = ?, pin_mode = ?, core_until = ?, role = COALESCE(?, role),
            summarized_at = ?, basis = ?
      WHERE id = ?`

/** `UPDATE` variant that also drops a vector computed from other text. */
const UPDATE_MEMORY_CLEAR_VECTOR_SQL = UPDATE_MEMORY_SQL.replace(
  '\n      WHERE id = ?',
  ', embedding_signature = NULL, vector = NULL\n      WHERE id = ?',
)

/** Pin state an import resolves for one memory before writing it. */
interface ImportPinState {
  /** Role to store; `null` keeps the stored role of an updated row. */
  role: MemoryRole | null
  pinMode: 'permanent' | 'decaying' | null
  coreUntil: number | null
}

/**
 * Role a document without the `role` field implies.
 *
 * Document format 1 predates the v0.2 roles, so a legacy import has to derive
 * one. The rule is the store's own creation rule (`saveMemory` in
 * `store/memories.ts`): thread digests are `thread`, project index rows are
 * `broad` (they must not take a budget slot), project scope is `project` and
 * everything else is `broad`.
 */
function derivedRoleOf(memory: ExportMemory): MemoryRole {
  if (memory.kind === 'thread_digest') return 'thread'
  if (memory.kind === 'project_index') return 'broad'
  return memory.scope === 'project' ? 'project' : 'broad'
}

/**
 * Resolve the pin state a document row lands with.
 *
 * A legacy row carries only `pinned`: a pin without a lifetime is `decaying`,
 * the same default the v9 migration applies. A row that claims `core` without
 * being backed by a pin (or by a pin mode) is repaired to `broad` and reported,
 * because a core row the lifecycle cannot demote would contradict itself.
 *
 * A machine row (`project_index` / `thread_digest`) carries `pinned = 1` as the
 * dream exemption, not a user pin: the store keeps its `pin_mode` NULL and the
 * v9 migration exempts these kinds from the `decaying` default. Deriving a mode
 * here would rewrite the row on every repeated merge, so a machine row always
 * lands with `pin_mode` NULL regardless of what the document claims.
 */
function importPinState(memory: ExportMemory, warnings: string[]): ImportPinState {
  const machine = memory.kind === 'project_index' || memory.kind === 'thread_digest'
  const pinMode = machine ? null : (memory.pinMode ?? (memory.pinned ? 'decaying' : null))
  let role = memory.role
  if (role === 'core' && (!memory.pinned || pinMode === null)) {
    role = 'broad'
    warnings.push(`memory ${memory.id}: core without a pin imported as broad`)
  }
  return {
    role,
    pinMode,
    coreUntil: memory.coreUntil,
  }
}

/** Bind parameters of one import insert. */
/**
 * Keep the visibility the document carried.
 *
 * `visibility` decides retrieval, so an import that dropped it would downgrade every
 * shared and global row to the column default and silently stop cross-project recall. A
 * document written before the field existed carries `null`, which means "leave it alone".
 *
 * @param db Open database.
 * @param memory Imported memory.
 */
function writeVisibility(db: DatabaseSync, memory: ExportMemory): void {
  if (memory.visibility === null) return
  db.prepare('UPDATE memories SET visibility = ? WHERE id = ?').run(memory.visibility, memory.id)
}

function insertMemory(
  statement: StatementSync,
  memory: ExportMemory,
  pin: ImportPinState,
  searchText: string,
): void {
  statement.run(
    memory.id,
    memory.scope,
    memory.kind,
    memory.projectKey,
    memory.tier,
    // `pool` and `cold_since` are derived from the tier: an older export carries no
    // pool, and inventing one would recreate the (cold,2) / (active,3) dead states.
    memory.tier,
    memory.tier,
    memory.updatedAt,
    memory.status,
    memory.l0,
    memory.l1,
    memory.l2,
    memory.category,
    memory.importance,
    memory.confidence,
    JSON.stringify(memory.tags),
    memory.provenance === null || memory.provenance === undefined
      ? null
      : JSON.stringify(memory.provenance),
    searchText,
    memory.createdAt,
    memory.updatedAt,
    memory.lastHitAt,
    memory.lastInjectedAt,
    memory.hitCount,
    memory.promoteScore,
    memory.pinned ? 1 : 0,
    pin.role ?? derivedRoleOf(memory),
    pin.pinMode,
    pin.coreUntil,
    memory.summarizedAt,
    memory.basis ?? null,
  )
}

/** Local state a merge has to compare against. */
interface ExistingMemory {
  /** Every exported column of the stored row. */
  memory: ExportMemory
  /** Stored FTS source text, used to decide whether the vector is stale. */
  searchText: string
}

/** Read the merge-relevant state of one existing memory. */
function existingMemoryOf(statement: StatementSync, id: string): ExistingMemory | null {
  const row = statement.get(id) as Record<string, SQLOutputValue> | undefined
  if (row === undefined) return null
  return { memory: memoryFromRow(row), searchText: asText(row.search_text) }
}

/**
 * Preserve immutable evidence fields while allowing non-evidence provenance updates.
 *
 * With `redact` set, an incoming evidence value that is exactly the leaf-wise
 * redaction of the stored one is kept as the stored value instead of rejected:
 * a redacted restore rewrites secret-bearing leaves of `grounding` and
 * `evidenceHistory` just like it rewrites `l2`. The comparison reuses
 * {@link redactStringLeaves} (with the field's own key, so format-validated
 * identifiers keep their structural exemption) rather than redacting the
 * serialized JSON wholesale. A genuine tamper still fails the comparison.
 */
function mergeImmutableEvidence(existing: unknown, incoming: unknown, redact = false): unknown {
  if (!isRecord(existing)) return incoming ?? null
  const before = existing
  const next = isRecord(incoming) ? incoming : {}
  const merged: Record<string, unknown> = { ...before, ...next }
  for (const key of ['evidenceId', 'decisionId', 'grounding', 'evidenceHistory'] as const) {
    if (!(key in before)) continue
    if (key in next && JSON.stringify(next[key]) !== JSON.stringify(before[key])) {
      const redactionOnly =
        redact && JSON.stringify(next[key]) === JSON.stringify(redactStringLeaves(before[key], key))
      if (!redactionOnly) {
        throw invalid(`immutable evidence field "${key}" cannot be changed by import`)
      }
    }
    merged[key] = before[key]
  }
  return merged
}

/**
 * Whether a merge update persists a change that redaction itself caused.
 *
 * A row updated for an unrelated reason (a newer `updatedAt`, a legitimate text
 * edit) must not inflate the redaction report, and a repeated import whose
 * redacted fields already match the store must not report a rewrite. Only a
 * field that redaction changed in the document AND whose effective persisted
 * value differs from the stored one counts. `provenance` is compared after the
 * immutable-evidence merge, so evidence kept from the store never counts, and
 * `memory.l2` is the value after the l2 equivalence restored the stored original.
 */
function redactionRewroteRow(
  original: ExportMemory,
  memory: ExportMemory,
  existing: ExportMemory,
  provenance: unknown,
): boolean {
  const differs = (left: unknown, right: unknown): boolean =>
    JSON.stringify(left) !== JSON.stringify(right)
  return (
    (original.l0 !== memory.l0 && memory.l0 !== existing.l0) ||
    (original.l1 !== memory.l1 && memory.l1 !== existing.l1) ||
    (differs(original.l2, memory.l2) && differs(memory.l2, existing.l2)) ||
    (differs(original.tags, memory.tags) && differs(memory.tags, existing.tags)) ||
    (differs(original.provenance, memory.provenance) && differs(provenance, existing.provenance))
  )
}

/**
 * Apply one imported memory over an existing row.
 *
 * The file wins for every exported column, `updatedAt` keeps the newer value,
 * and the local embedding is dropped when the search text changed: a vector that
 * was computed from different text must never be used for retrieval again.
 */
function updateMemory(
  statement: StatementSync,
  memory: ExportMemory,
  pin: ImportPinState,
  searchText: string,
  existing: ExistingMemory,
  provenance: unknown,
): void {
  if (existing.memory.l2 !== null && memory.l2 !== existing.memory.l2) {
    throw invalid('immutable original evidence l2 cannot be changed by import')
  }
  const updatedAt = Math.max(existing.memory.updatedAt, memory.updatedAt)
  statement.run(
    memory.scope,
    memory.kind,
    memory.projectKey,
    memory.tier,
    // `pool` and `cold_since` are derived from the tier rather than read from the
    // document, so an older export (which never carried `pool`) still imports, and
    // a `(cold, 2)` or `(active, 3)` row cannot be recreated through this path.
    memory.tier,
    memory.tier,
    memory.status,
    memory.l0,
    memory.l1,
    memory.l2,
    memory.category,
    memory.importance,
    memory.confidence,
    JSON.stringify(memory.tags),
    provenance === null ? null : JSON.stringify(provenance),
    searchText,
    memory.createdAt,
    updatedAt,
    memory.lastHitAt,
    memory.lastInjectedAt,
    memory.hitCount,
    memory.promoteScore,
    memory.pinned ? 1 : 0,
    pin.pinMode,
    pin.coreUntil,
    pin.role,
    memory.summarizedAt,
    memory.basis === undefined ? (existing.memory.basis ?? null) : memory.basis,
    memory.id,
  )
}

/**
 * Whether an imported memory and the stored row already agree on every exported
 * field except `updated_at` (which the merge keeps at the newer of the two).
 */
function sameContent(memory: ExportMemory, existing: ExportMemory): boolean {
  const canonical = (value: ExportMemory): string =>
    JSON.stringify({
      id: value.id,
      scope: value.scope,
      kind: value.kind,
      tier: value.tier,
      status: value.status,
      l0: value.l0,
      l1: value.l1,
      l2: value.l2,
      tags: value.tags,
      importance: value.importance,
      confidence: value.confidence,
      category: value.category,
      projectKey: value.projectKey,
      pinned: value.pinned,
      role: value.role,
      visibility: value.visibility,
      pinMode: value.pinMode,
      coreUntil: value.coreUntil,
      promoteScore: value.promoteScore,
      hitCount: value.hitCount,
      provenance: value.provenance,
      createdAt: value.createdAt,
      lastHitAt: value.lastHitAt,
      lastInjectedAt: value.lastInjectedAt,
      summarizedAt: value.summarizedAt,
    // Missing legacy basis compares as null; an explicit null still differs from a stored verdict.
    basis: value.basis ?? null,
    })
  return canonical(memory) === canonical(existing)
}

/**
 * Import one document.
 *
 * The document (or its envelope) is fully validated before anything is written.
 * The memory rows and links are applied in one transaction. The insert/update
 * statements also write `search_text`, so the store triggers keep the FTS index
 * current without a full-table rebuild; a cheap drift probe repairs a
 * pre-existing lost-posting index only when one is detected. Finally a
 * `vault.secretsCipher` is imported through `importVault`. The order matters: a
 * locked vault or a wrong secrets passphrase must not discard a valid memory
 * import, so that half is reported as a warning on a partial result instead of
 * thrown.
 *
 * Optional fields that exceed a newer import bound (an oversized `provenance` or
 * vault `meta`, a too-long label or host) are dropped or truncated with a
 * warning rather than rejecting the whole document, so a backup written by an
 * older build still imports.
 *
 * @param db Open memory database.
 * @param text Serialized document or encrypted envelope.
 * @param opts Strategy, optional secret redaction, passphrase, clock and the test-only byte cap override.
 * @param seams Unlocked vault runtime, required when the document carries secrets.
 * @returns Counts of what changed, plus value-free warnings about repairs and
 *   vault secrets that could not be restored.
 * @throws {ExportError} on an invalid, unsupported or unreadable document. A
 *   locked vault or a wrong secrets passphrase is **not** an error: the memory
 *   half commits and the vault failure is reported in `warnings`.
 */
export async function importJson(
  db: DatabaseSync,
  text: string,
  opts: ImportOptions,
  seams: ExportSeams = {},
): Promise<ImportResult> {
  if (typeof text !== 'string' || text === '') throw new ExportError('corrupt-payload')
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : MAX_IMPORT_BYTES
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ExportError('invalid-document', `the import document exceeds the ${maxBytes}-byte limit`)
  }
  if (opts.strategy !== 'merge' && opts.strategy !== 'replace') {
    throw new TypeError('import strategy must be "merge" or "replace"')
  }
  if (opts.redactSecrets !== undefined && typeof opts.redactSecrets !== 'boolean') {
    throw new TypeError('redactSecrets must be a boolean')
  }
  const at = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : nowMs()
  const passphrase = passphraseOf(opts.passphrase)

  const notes = noValidationNotes()
  // One detector for both shapes: a plain document, or an envelope this build
  // (or a newer one) wrapped with the same passphrase rule.
  const document: ExportDocument = validateDocument(
    openExportDocument(text, opts.passphrase),
    notes,
  )
  const redact = opts.redactSecrets === true
  // Keep the pre-redaction rows so the result can report how many rows the
  // redaction actually rewrote, without ever quoting a value.
  const originalMemories = document.memories
  if (redact) document.memories = document.memories.map(redactMemorySecrets)
  // Repairs applied while validating a legacy document are reported alongside
  // the vault-half warnings.
  const warnings = validationWarnings(notes)

  // Prepared once: a document can carry 200k memories and links, and preparing
  // the same statement per row was pure overhead.
  const insertStatement = db.prepare(INSERT_MEMORY_SQL)
  const keepVectorStatement = db.prepare(UPDATE_MEMORY_SQL)
  const clearVectorStatement = db.prepare(UPDATE_MEMORY_CLEAR_VECTOR_SQL)
  const selectMemoryStatement = db.prepare(`SELECT ${MEMORY_COLUMNS}, search_text FROM memories WHERE id = ?`)
  const selectLinkStatement = db.prepare(
    'SELECT 1 AS found FROM memory_links WHERE from_id = ? AND to_id = ? AND rel = ? LIMIT 1',
  )
  const insertLinkStatement = db.prepare(
    'INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)',
  )

  let imported = 0
  let updated = 0
  let skipped = 0
  let links = 0
  let redactionRewrites = 0
  const l2Conflicts: string[] = []
  db.exec('BEGIN IMMEDIATE')
  try {
    if (opts.strategy === 'replace') {
      db.exec('DELETE FROM memories')
      db.exec('DELETE FROM memory_links')
      db.exec('DELETE FROM memory_hits')
    }
    for (const [index, incoming] of document.memories.entries()) {
      let memory = incoming
      const original = originalMemories[index]
      // Whether redaction changed this document row at all, captured before the
      // l2 equivalence below restores the stored original evidence.
      const redactedChanged = redact && JSON.stringify(original) !== JSON.stringify(memory)
      let searchText = searchTextOf(memory)
      const pin = importPinState(memory, warnings)
      const existing = existingMemoryOf(selectMemoryStatement, memory.id)
      if (existing === null) {
        insertMemory(insertStatement, memory, pin, searchText)
        writeVisibility(db, memory)
        imported += 1
        if (redactedChanged) redactionRewrites += 1
        continue
      }
      if (existing.memory.l2 !== null && memory.l2 !== existing.memory.l2) {
        if (redact && memory.l2 === redactSecrets(existing.memory.l2)) {
          memory = { ...memory, l2: existing.memory.l2 }
          searchText = searchTextOf(memory)
        } else {
          l2Conflicts.push(memory.id)
          continue
        }
      }
      // Resolve the immutable evidence first (accepting a redaction-only
      // difference) so a redacted restore of unchanged evidence compares equal
      // and stays a no-op, exactly like the restored l2 above.
      const provenance = mergeImmutableEvidence(existing.memory.provenance, memory.provenance, redact)
      // A legacy row has no role of its own; comparing it against the stored
      // role keeps a repeated import of the same document a no-op.
      const comparable: ExportMemory = {
        ...memory,
        role: pin.role ?? existing.memory.role,
        visibility: memory.visibility ?? existing.memory.visibility,
        pinMode: pin.pinMode,
        coreUntil: pin.coreUntil,
        provenance,
      }
      if (sameContent(comparable, existing.memory) && existing.memory.updatedAt >= memory.updatedAt) {
        skipped += 1
        continue
      }
      const statement = searchText === existing.searchText ? keepVectorStatement : clearVectorStatement
      updateMemory(statement, memory, pin, searchText, existing, provenance)
      writeVisibility(db, memory)
      updated += 1
      if (redactedChanged && redactionRewroteRow(original, memory, existing.memory, provenance)) {
        redactionRewrites += 1
      }
    }

    if (l2Conflicts.length > 0) {
      throw invalid(
        `immutable original evidence l2 cannot be changed by import (conflicts: ${l2Conflicts.length}; ids: ${l2Conflicts.slice(0, 3).join(', ')})`,
      )
    }

    const seenLinks = new Set<string>()
    for (const link of document.links) {
      const key = `${link.from}\u0000${link.to}\u0000${link.rel}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      if (opts.strategy === 'merge') {
        const present = selectLinkStatement.get(link.from, link.to, link.rel)
        if (present !== undefined) continue
      }
      insertLinkStatement.run(link.from, link.to, link.rel, link.createdAt)
      links += 1
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one worth reporting.
    }
    throw error
  }

  // The import statements write `search_text`, and the store triggers keep the
  // external-content FTS index current, so a full rebuild is not part of an
  // import. Only a cheap drift probe may trigger one: a pre-existing index that
  // lost postings is repaired, a healthy database is left untouched.
  if (ftsDriftDetected(db)) (seams.repairFts ?? rebuildFts)(db)

  // Vault secrets are restored only after the memory transaction committed: a
  // wrong passphrase or a locked vault must not discard memories that were
  // valid, so the vault half is reported as a warning on a partial result.
  let vaultImported = 0
  const vault = document.vault
  if (vault?.secretsCipher !== undefined) {
    const unavailable = (reason: string): void => {
      warnings.push(`vault secrets were not imported: ${reason}`)
    }
    if (passphrase === undefined) {
      unavailable('the document does not carry a passphrase')
    } else if (seams.vault === undefined || !seams.vault.isUnlocked()) {
      unavailable('the vault is locked; unlock it and import again')
    } else {
      try {
        const result = await importVault({
          db,
          runtime: seams.vault,
          passphrase,
          blob: vault.secretsCipher,
          now: () => at,
        })
        vaultImported = result.imported
      } catch (error) {
        if (error instanceof VaultExportError) {
          unavailable(
            error.code === 'wrong-export-passphrase'
              ? 'the passphrase does not open the secrets blob'
              : 'the secrets blob is corrupt',
          )
        } else if (error instanceof VaultError) {
          unavailable(error.code === 'locked' ? 'the vault is locked' : 'the vault is unavailable')
        } else {
          unavailable('the vault import failed')
        }
      }
    }
  }

  // A redacted restore rewrites metadata in place; report how many rows it
  // actually changed so the operator can see the cost. Value-free: a count only,
  // and a repeated no-op import (every row skipped) reports nothing.
  if (redact && redactionRewrites > 0) {
    warnings.push(`redaction rewrote metadata on ${redactionRewrites} rows`)
  }

  return { imported, updated, skipped, links, vaultImported, warnings }
}
