/**
 * Vault entry persistence (design §11.2/§11.3, T15).
 *
 * The database stores one AES-256-GCM ciphertext per entry — ciphertext, nonce
 * and tag — together with its user-visible name and the metadata the tools and
 * the UI need. The plaintext secret never enters this table and none of the
 * functions here logs or returns it: §11.3 deliberately keeps the store ignorant
 * of decryption.
 *
 * `meta` and `allowlist` are JSON columns. Reads are tolerant: a corrupt or
 * hand-edited value degrades to `null` (meta) or `[]` (allowlist), and an empty
 * allowlist refuses every host rather than allowing one. None of the writes here
 * opens a transaction: callers that need atomicity (a tool that also appends an
 * audit row) own the transaction boundary.
 */
import type { DatabaseSync } from 'node:sqlite'
import { nowMs } from '../util/time.ts'

/** One decrypted-metadata view of a vault entry; the secret stays in the blob columns. */
export interface VaultRow {
  /** Random, URL-safe entry id (`vault:<id>:v1` is its AAD). */
  id: string
  /** User-visible label; `auto:<pattern>` for automatically captured entries. */
  name: string
  /** AES-256-GCM ciphertext bytes. */
  ciphertext: Buffer
  /** 12-byte GCM nonce. */
  nonce: Buffer
  /** 16-byte GCM authentication tag. */
  tag: Buffer
  /** Hosts `vault_use` may target; empty refuses every host. */
  allowlist: string[]
  /** Whether the entry was captured automatically from a conversation. */
  auto: boolean
  /** Keyed HMAC of the secret, or `null` for rows written before it existed. */
  fingerprint: string | null
  /** Small JSON-serializable provenance object; `null` when absent or corrupt. */
  meta: unknown
  /** Creation time in Unix epoch milliseconds. */
  createdAt: number
  /** Last content change in Unix epoch milliseconds. */
  updatedAt: number
  /** Last `vault_use`/`vault_reveal` time, or `null` when never used. */
  lastUsedAt: number | null
  /** Number of recorded uses. */
  uses: number
}

/** Fields one new entry needs; the id and the sealed blob are produced by the caller. */
export interface AddVaultEntryInput {
  id: string
  name: string
  ciphertext: Buffer
  nonce: Buffer
  tag: Buffer
  /** Defaults to `[]`. */
  allowlist?: readonly string[]
  /** Defaults to `false`. */
  auto?: boolean
  /** Defaults to `null`. */
  fingerprint?: string | null
  /** Defaults to `null`. */
  meta?: unknown
  /** Defaults to now. */
  createdAt?: number
  /** Defaults to `createdAt` (or now). */
  updatedAt?: number
}

/** Fields `updateVaultEntry` may replace; omitted fields stay untouched. */
export interface UpdateVaultEntryPatch {
  name?: string
  ciphertext?: Buffer
  nonce?: Buffer
  tag?: Buffer
  allowlist?: readonly string[]
  /** Backfills the keyed fingerprint of a row written before it existed. */
  fingerprint?: string
  meta?: unknown
  /** Required: the caller owns the row's change time. */
  updatedAt: number
}

/** Raw column shape of one `vault_entries` row. */
interface VaultEntryRecord {
  id: string
  name: string
  ciphertext: Uint8Array
  nonce: Uint8Array
  tag: Uint8Array
  created_at: number | null
  updated_at: number | null
  last_used_at: number | null
  uses: number | null
  meta: string | null
  fingerprint: string | null
  allowlist: string | null
  auto: number | null
}

function asBuffer(value: Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

function decodeAllowlist(value: unknown): string[] {
  if (typeof value !== 'string' || value.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((host): host is string => typeof host === 'string')
  } catch {
    // A corrupt allowlist must fail closed, and [] does exactly that.
    return []
  }
}

function decodeMeta(value: unknown): unknown {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function numeric(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function decodeRecord(record: VaultEntryRecord): VaultRow {
  return {
    id: record.id,
    name: record.name,
    ciphertext: asBuffer(record.ciphertext),
    nonce: asBuffer(record.nonce),
    tag: asBuffer(record.tag),
    allowlist: decodeAllowlist(record.allowlist),
    auto: numeric(record.auto, 0) === 1,
    fingerprint: typeof record.fingerprint === 'string' ? record.fingerprint : null,
    meta: decodeMeta(record.meta),
    createdAt: numeric(record.created_at, 0),
    updatedAt: numeric(record.updated_at, 0),
    lastUsedAt:
      typeof record.last_used_at === 'number' && Number.isFinite(record.last_used_at)
        ? record.last_used_at
        : null,
    uses: numeric(record.uses, 0),
  }
}

const SELECT_COLUMNS = `id, name, ciphertext, nonce, tag, created_at, updated_at,
  last_used_at, uses, meta, fingerprint, allowlist, auto`

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`vault entry ${field} must be a non-empty string`)
  }
  return value
}

function requireBuffer(value: unknown, field: string): Buffer {
  if (!Buffer.isBuffer(value) || value.length === 0) {
    throw new TypeError(`vault entry ${field} must be a non-empty buffer`)
  }
  return value
}

/**
 * Insert one vault entry.
 *
 * @param db Open memory database.
 * @param row Entry data; `createdAt`/`updatedAt` default to now.
 * @throws {TypeError} on an empty id/name or a missing blob.
 * @throws {Error} when the id already exists.
 */
export function addVaultEntry(db: DatabaseSync, row: AddVaultEntryInput): void {
  const id = requireText(row.id, 'id')
  const name = requireText(row.name, 'name')
  const ciphertext = requireBuffer(row.ciphertext, 'ciphertext')
  const nonce = requireBuffer(row.nonce, 'nonce')
  const tag = requireBuffer(row.tag, 'tag')
  const now = nowMs()
  const createdAt = typeof row.createdAt === 'number' ? row.createdAt : now
  const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : createdAt
  db.prepare(
    `INSERT INTO vault_entries
       (id, name, ciphertext, nonce, tag, created_at, updated_at,
        last_used_at, uses, meta, fingerprint, allowlist, auto)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?)`,
  ).run(
    id,
    name,
    ciphertext,
    nonce,
    tag,
    createdAt,
    updatedAt,
    row.meta === undefined ? null : JSON.stringify(row.meta),
    row.fingerprint ?? null,
    JSON.stringify([...(row.allowlist ?? [])]),
    row.auto === true ? 1 : 0,
  )
}

/**
 * Read one entry by id.
 *
 * @param db Open memory database.
 * @param id Entry id.
 * @returns The entry, or `null` when unknown.
 */
export function getVaultEntry(db: DatabaseSync, id: string): VaultRow | null {
  if (typeof id !== 'string' || id === '') return null
  const record = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM vault_entries WHERE id = ?`)
    .get(id) as VaultEntryRecord | undefined
  return record === undefined ? null : decodeRecord(record)
}

/**
 * List every entry in creation order.
 *
 * @param db Open memory database.
 * @returns All entries; never a secret.
 */
export function listVaultEntries(db: DatabaseSync): VaultRow[] {
  const records = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM vault_entries ORDER BY created_at, id`)
    .all() as unknown as VaultEntryRecord[]
  return records.map(decodeRecord)
}

/** Number of stored entries, for the vault initialization safety check. */
export function countVaultEntries(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS total FROM vault_entries').get() as
    | { total: number | null }
    | undefined
  return numeric(row?.total, 0)
}

/**
 * Find one entry by its keyed secret fingerprint.
 *
 * @param db Open memory database.
 * @param fingerprint Hex HMAC from `fingerprintOf`.
 * @returns The first matching entry, or `null`.
 */
export function findByFingerprint(db: DatabaseSync, fingerprint: string): VaultRow | null {
  if (typeof fingerprint !== 'string' || fingerprint === '') return null
  const record = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM vault_entries WHERE fingerprint = ? LIMIT 1`)
    .get(fingerprint) as VaultEntryRecord | undefined
  return record === undefined ? null : decodeRecord(record)
}

/**
 * Replace selected fields of one entry.
 *
 * @param db Open memory database.
 * @param id Entry id.
 * @param patch Fields to write; `updatedAt` is required.
 * @returns `true` when the row existed and was updated.
 */
export function updateVaultEntry(
  db: DatabaseSync,
  id: string,
  patch: UpdateVaultEntryPatch,
): boolean {
  if (typeof id !== 'string' || id === '') return false
  const sets: string[] = []
  const values: Array<string | number | Buffer | null> = []
  if (patch.name !== undefined) {
    sets.push('name = ?')
    values.push(requireText(patch.name, 'name'))
  }
  if (patch.ciphertext !== undefined) {
    sets.push('ciphertext = ?')
    values.push(requireBuffer(patch.ciphertext, 'ciphertext'))
  }
  if (patch.nonce !== undefined) {
    sets.push('nonce = ?')
    values.push(requireBuffer(patch.nonce, 'nonce'))
  }
  if (patch.tag !== undefined) {
    sets.push('tag = ?')
    values.push(requireBuffer(patch.tag, 'tag'))
  }
  if (patch.allowlist !== undefined) {
    sets.push('allowlist = ?')
    values.push(JSON.stringify([...patch.allowlist]))
  }
  if (patch.fingerprint !== undefined) {
    sets.push('fingerprint = ?')
    values.push(patch.fingerprint)
  }
  if (patch.meta !== undefined) {
    sets.push('meta = ?')
    values.push(JSON.stringify(patch.meta))
  }
  sets.push('updated_at = ?')
  values.push(
    typeof patch.updatedAt === 'number' && Number.isFinite(patch.updatedAt)
      ? patch.updatedAt
      : nowMs(),
  )
  values.push(id)
  const result = db
    .prepare(`UPDATE vault_entries SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values)
  return Number(result.changes) > 0
}

/**
 * List the entries whose fingerprint was never computed.
 *
 * Only these rows need the plaintext-comparison fallback of automatic capture:
 * a row with a fingerprint can be found by {@link findByFingerprint} instead of
 * being decrypted on every miss. The caller backfills the fingerprint once a
 * match is found, so the set shrinks to empty after the first few captures.
 *
 * @param db Open memory database.
 * @returns Entries with a `NULL` fingerprint, in creation order.
 */
export function listVaultEntriesWithNullFingerprint(db: DatabaseSync): VaultRow[] {
  const records = db
    .prepare(
      `SELECT ${SELECT_COLUMNS} FROM vault_entries
        WHERE fingerprint IS NULL
        ORDER BY created_at, id`,
    )
    .all() as unknown as VaultEntryRecord[]
  return records.map(decodeRecord)
}

/** Canonicalize a host allowlist: trimmed, lowercased, deduplicated, no blanks. */
function normalizeAllowlist(hosts: readonly string[]): string[] {
  const seen = new Set<string>()
  const allowlist: string[] = []
  for (const host of hosts) {
    if (typeof host !== 'string') continue
    const normalized = host.trim().toLowerCase()
    if (normalized === '' || seen.has(normalized)) continue
    seen.add(normalized)
    allowlist.push(normalized)
  }
  return allowlist
}

/**
 * Set the host allowlist of one entry as the **user** (T16 UI API).
 *
 * Nothing a model can call reaches this function (R17b): a model-created entry
 * always starts with `[]`, which refuses every host until the user adds one via
 * the settings UI. Hosts are canonicalized exactly like `vault_use` compares
 * them (trimmed, lowercased, deduplicated, no blanks).
 *
 * @param db Open memory database.
 * @param id Entry id.
 * @param hosts Hosts (`host` or `host:port`) `vault_use` may target.
 * @returns `true` when the entry existed and its allowlist was written.
 */
export function setVaultAllowlist(
  db: DatabaseSync,
  id: string,
  hosts: readonly string[],
): boolean {
  if (typeof id !== 'string' || id === '') return false
  return updateVaultEntry(db, id, {
    allowlist: normalizeAllowlist(Array.isArray(hosts) ? hosts : []),
    updatedAt: nowMs(),
  })
}

/**
 * Record one use of an entry: bump `uses` and stamp `last_used_at`.
 *
 * @param db Open memory database.
 * @param id Entry id.
 * @param now Use time in Unix epoch milliseconds.
 */
export function touchVaultEntry(db: DatabaseSync, id: string, now: number): void {
  if (typeof id !== 'string' || id === '') return
  const at = typeof now === 'number' && Number.isFinite(now) ? now : nowMs()
  db.prepare('UPDATE vault_entries SET last_used_at = ?, uses = uses + 1 WHERE id = ?').run(at, id)
}

/**
 * Delete one entry permanently.
 *
 * @param db Open memory database.
 * @param id Entry id.
 * @returns `true` when a row was deleted.
 */
export function deleteVaultEntry(db: DatabaseSync, id: string): boolean {
  if (typeof id !== 'string' || id === '') return false
  const result = db.prepare('DELETE FROM vault_entries WHERE id = ?').run(id)
  return Number(result.changes) > 0
}
