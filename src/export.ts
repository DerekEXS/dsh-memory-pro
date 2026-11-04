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
 *   that blob is embedded as `vault.secretsCipher` and the surrounding document
 *   stays readable.
 * - Without vault secrets, `passphrase` wraps the whole document in an
 *   AES-256-GCM envelope (`{encrypted:true, kdf, nonce, tag, ciphertext}`) and
 *   `importJson` detects and opens it automatically.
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
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { rebuildFts } from './store/fts.ts'
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  buildSearchText,
  type MemoryKind,
  type MemoryScope,
} from './store/memories.ts'
import { listVaultEntries } from './store/vault.ts'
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
const MAX_MEMORIES = 200_000
const MAX_LINKS = 200_000
const MAX_VAULT_ENTRIES = 10_000
const MAX_VAULT_ID_CHARS = 64
const MAX_VAULT_NAME_CHARS = 256
const MAX_ALLOWLIST_HOSTS = 256

/** Options of {@link exportJson}. */
export interface ExportOptions {
  /** Protects vault secrets; without vault secrets it encrypts the whole file. */
  passphrase?: string
  /** Include the vault secrets blob (needs `passphrase` and an unlocked vault). */
  includeVault?: boolean
  /** Indent the JSON output for a human-readable backup. */
  pretty?: boolean
  /** Event time written to `exportedAt`; defaults to the wall clock. */
  now?: number
}

/** Options of {@link importJson}. */
export interface ImportOptions {
  /** Passphrase of the whole-document envelope or of the vault secrets blob. */
  passphrase?: string
  /** `replace` swaps the store; `merge` upserts by id. */
  strategy: 'merge' | 'replace'
  /** Event time used for rows without timestamps; defaults to the wall clock. */
  now?: number
}

/** Optional collaborators of an export/import that touches vault secrets. */
export interface ExportSeams {
  /** Unlocked vault runtime; required for `includeVault` and for `secretsCipher`. */
  vault?: VaultRuntime
  /** Test-only scrypt cost override for the whole-document envelope. */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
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
}

/** What {@link importJson} changed. */
export interface ImportResult {
  imported: number
  updated: number
  skipped: number
  links: number
  vaultImported: number
}

/** Failure modes of the document layer. */
export type ExportErrorCode =
  | 'invalid-document'
  | 'unsupported-version'
  | 'corrupt-payload'
  | 'vault-locked'
  | 'vault-passphrase-required'
  | 'wrong-passphrase'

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
    case 'vault-locked':
      return 'the vault must be unlocked to export or import its secrets'
    case 'vault-passphrase-required':
      return 'exporting vault secrets requires a passphrase'
    case 'wrong-passphrase':
      return 'the passphrase does not open this document'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

/** Normalize one imported memory; fills defaults and clamps numeric ranges. */
function memoryOf(value: unknown, at: number): ExportMemory {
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
    promoteScore: numberField(value.promoteScore, 'promoteScore', { fallback: 0 }),
    hitCount: integerField(value.hitCount, 'hitCount', 0),
    provenance: value.provenance === undefined ? null : value.provenance,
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

/** Normalize one vault metadata entry; secret fields are rejected by omission. */
function vaultEntryOf(value: unknown, at: number): ExportVaultEntry {
  if (!isRecord(value)) throw invalid('every "vault.entries" entry must be an object')
  const id = requiredText(value.id, 'vault id', MAX_VAULT_ID_CHARS)
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid('a vault entry id is not URL-safe')
  const allowlistValue = value.allowlist ?? []
  const allowlist = arrayField(allowlistValue, 'allowlist', MAX_ALLOWLIST_HOSTS).map((host) => {
    if (typeof host !== 'string' || host.trim() === '') {
      throw invalid('every allowlist host must be a non-empty string')
    }
    return host
  })
  const auto = value.auto ?? false
  if (typeof auto !== 'boolean') throw invalid('"auto" must be a boolean')
  return {
    id,
    name: requiredText(value.name, 'vault name', MAX_VAULT_NAME_CHARS),
    allowlist,
    auto,
    meta: value.meta === undefined ? null : value.meta,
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
 * drops data.
 *
 * @param value Parsed JSON value.
 * @returns The normalized document, safe to import.
 * @throws {ExportError} `invalid-document` or `unsupported-version`.
 */
export function validateExportDocument(value: unknown): ExportDocument {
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
    memoryOf(memory, exportedAt),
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
      vaultEntryOf(entry, exportedAt),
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

/** SQL column list of one exported memory, in document field order. */
const MEMORY_COLUMNS = `id, scope, kind, tier, status, l0, l1, l2, tags, importance, confidence,
  category, project_key, pinned, promote_score, hit_count, provenance,
  created_at, updated_at, last_hit_at, last_injected_at, summarized_at`

/** Decode one memory row (without its vector) into the document shape. */
function memoryFromRow(row: Record<string, SQLOutputValue>): ExportMemory {
  return {
    id: asText(row.id),
    scope: asText(row.scope),
    kind: asText(row.kind),
    tier: asNumber(row.tier, 2),
    status: asText(row.status),
    l0: asText(row.l0),
    l1: asText(row.l1),
    l2: asNullableText(row.l2),
    tags: tagsOf(row.tags),
    importance: asNumber(row.importance, 0.5),
    confidence: asNumber(row.confidence, 0.5),
    category: asNullableText(row.category),
    projectKey: asNullableText(row.project_key),
    pinned: asNumber(row.pinned, 0) === 1,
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
  return typeof value === 'string' && value !== '' ? value : undefined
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
    typeof kdf.p !== 'number'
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
 * Export the store as one JSON document.
 *
 * @param db Open memory database.
 * @param opts Passphrase, vault-secret opt-in, pretty printing and clock.
 * @param seams Unlocked vault runtime, required when `includeVault` is set.
 * @returns The serialized document and its counts.
 * @throws {ExportError} `vault-passphrase-required` / `vault-locked` for a vault
 *   export that cannot be protected or unlocked.
 */
export async function exportJson(
  db: DatabaseSync,
  opts: ExportOptions = {},
  seams: ExportSeams = {},
): Promise<ExportResult> {
  const at = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : nowMs()
  const passphrase = passphraseOf(opts.passphrase)
  const memories = readMemories(db)
  const links = readLinks(db)
  const vault = readVaultMeta(db)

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
    vault.secretsCipher = exported.blob
    vault.count = exported.entries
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
  const text =
    passphrase !== undefined && vault.secretsCipher === undefined
      ? sealDocument(document, passphrase, seams.scrypt)
      : JSON.stringify(document, null, pretty ? 2 : 0)
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    memories: memories.length,
    links: links.length,
    vaultEntries: vault.count,
    encrypted: passphrase !== undefined && vault.secretsCipher === undefined,
  }
}

/** Build the canonical FTS source text for one imported memory. */
function searchTextOf(memory: ExportMemory): string {
  const body = memory.kind === 'project_index' && memory.l2 !== null ? memory.l2 : undefined
  return buildSearchText({
    l0: memory.l0,
    l1: memory.l1,
    ...(body === undefined ? {} : { body }),
    tags: memory.tags,
  })
}

/** Bind parameters of one import insert. */
function insertMemory(db: DatabaseSync, memory: ExportMemory, searchText: string): void {
  db.prepare(
    `INSERT INTO memories (
       id, scope, kind, project_key, tier, status, l0, l1, l2, category,
       importance, confidence, tags, provenance, search_text, created_at, updated_at,
       last_hit_at, last_injected_at, hit_count, promote_score, pinned,
       embedding_signature, vector
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(
    memory.id,
    memory.scope,
    memory.kind,
    memory.projectKey,
    memory.tier,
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
function existingMemoryOf(db: DatabaseSync, id: string): ExistingMemory | null {
  const row = db
    .prepare(`SELECT ${MEMORY_COLUMNS}, search_text FROM memories WHERE id = ?`)
    .get(id) as Record<string, SQLOutputValue> | undefined
  if (row === undefined) return null
  return { memory: memoryFromRow(row), searchText: asText(row.search_text) }
}

/**
 * Apply one imported memory over an existing row.
 *
 * The file wins for every exported column, `updatedAt` keeps the newer value,
 * and the local embedding is dropped when the search text changed: a vector that
 * was computed from different text must never be used for retrieval again.
 */
function updateMemory(
  db: DatabaseSync,
  memory: ExportMemory,
  searchText: string,
  existing: ExistingMemory,
): void {
  const updatedAt = Math.max(existing.memory.updatedAt, memory.updatedAt)
  const clearVector = searchText !== existing.searchText
  db.prepare(
    `UPDATE memories
        SET scope = ?, kind = ?, project_key = ?, tier = ?, status = ?,
            l0 = ?, l1 = ?, l2 = ?, category = ?, importance = ?, confidence = ?,
            tags = ?, provenance = ?, search_text = ?, created_at = ?, updated_at = ?,
            last_hit_at = ?, last_injected_at = ?, hit_count = ?, promote_score = ?,
            pinned = ?${clearVector ? ', embedding_signature = NULL, vector = NULL' : ''}
      WHERE id = ?`,
  ).run(
    memory.scope,
    memory.kind,
    memory.projectKey,
    memory.tier,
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
    updatedAt,
    memory.lastHitAt,
    memory.lastInjectedAt,
    memory.hitCount,
    memory.promoteScore,
    memory.pinned ? 1 : 0,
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
      promoteScore: value.promoteScore,
      hitCount: value.hitCount,
      provenance: value.provenance,
      createdAt: value.createdAt,
      lastHitAt: value.lastHitAt,
      lastInjectedAt: value.lastInjectedAt,
      summarizedAt: value.summarizedAt,
    })
  return canonical(memory) === canonical(existing)
}

/**
 * Import one document.
 *
 * The document (or its envelope) is fully validated before anything is written.
 * A `vault.secretsCipher` is imported first, through `importVault`, so a wrong
 * passphrase or a locked vault fails before any memory row changes. The memory
 * import then runs in one transaction and, once committed, `rebuildFts` repairs
 * the external-content index from the content table.
 *
 * @param db Open memory database.
 * @param text Serialized document or encrypted envelope.
 * @param opts Strategy, passphrase and clock.
 * @param seams Unlocked vault runtime, required when the document carries secrets.
 * @returns Counts of what changed.
 * @throws {ExportError} on an invalid, unsupported or unreadable document, or a
 *   vault that is locked.
 */
export async function importJson(
  db: DatabaseSync,
  text: string,
  opts: ImportOptions,
  seams: ExportSeams = {},
): Promise<ImportResult> {
  if (typeof text !== 'string' || text === '') throw new ExportError('corrupt-payload')
  if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
    throw new ExportError('invalid-document', 'the import document exceeds the 50 MiB limit')
  }
  if (opts.strategy !== 'merge' && opts.strategy !== 'replace') {
    throw new TypeError('import strategy must be "merge" or "replace"')
  }
  const at = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : nowMs()
  const passphrase = passphraseOf(opts.passphrase)

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ExportError('corrupt-payload')
  }
  let document: ExportDocument
  if (isRecord(parsed) && parsed.encrypted === true) {
    const plaintext = openDocument(parsed, passphrase)
    let inner: unknown
    try {
      inner = JSON.parse(plaintext)
    } catch {
      throw new ExportError('corrupt-payload')
    }
    document = validateExportDocument(inner)
  } else {
    document = validateExportDocument(parsed)
  }

  let vaultImported = 0
  const vault = document.vault
  if (vault?.secretsCipher !== undefined) {
    if (passphrase === undefined) throw new ExportError('wrong-passphrase')
    const runtime = seams.vault
    if (runtime === undefined || !runtime.isUnlocked()) throw new ExportError('vault-locked')
    try {
      const imported = await importVault({
        db,
        runtime,
        passphrase,
        blob: vault.secretsCipher,
        now: () => at,
      })
      vaultImported = imported.imported
    } catch (error) {
      if (error instanceof VaultError) throw new ExportError('vault-locked')
      if (error instanceof VaultExportError) {
        if (error.code === 'wrong-export-passphrase') throw new ExportError('wrong-passphrase')
        throw new ExportError('corrupt-payload')
      }
      throw error
    }
  }

  let imported = 0
  let updated = 0
  let skipped = 0
  let links = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    if (opts.strategy === 'replace') {
      db.exec('DELETE FROM memories')
      db.exec('DELETE FROM memory_links')
      db.exec('DELETE FROM memory_hits')
    }
    for (const memory of document.memories) {
      const searchText = searchTextOf(memory)
      const existing = existingMemoryOf(db, memory.id)
      if (existing === null) {
        insertMemory(db, memory, searchText)
        imported += 1
        continue
      }
      if (sameContent(memory, existing.memory) && existing.memory.updatedAt >= memory.updatedAt) {
        skipped += 1
        continue
      }
      updateMemory(db, memory, searchText, existing)
      updated += 1
    }

    const seenLinks = new Set<string>()
    for (const link of document.links) {
      const key = `${link.from}\u0000${link.to}\u0000${link.rel}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      if (opts.strategy === 'merge') {
        const present = db
          .prepare('SELECT 1 AS found FROM memory_links WHERE from_id = ? AND to_id = ? AND rel = ? LIMIT 1')
          .get(link.from, link.to, link.rel)
        if (present !== undefined) continue
      }
      db.prepare('INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)').run(
        link.from,
        link.to,
        link.rel,
        link.createdAt,
      )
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

  // A rebuild keeps the external-content index consistent even when a document
  // was written around the triggers; it runs outside the import transaction
  // because it owns one of its own.
  rebuildFts(db)
  return { imported, updated, skipped, links, vaultImported }
}
