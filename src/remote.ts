/**
 * Host Remote surface of the memory plugin (Task 16, design §13).
 *
 * The class is the single business entry point behind the wire namespace
 * `memory`: the Web settings page and the memory browser call these methods
 * through `ctx.remote.memory.*`. Every method is read-only or an explicit user
 * action, and no method returns a credential or raw vector bytes. Provider
 * endpoints and credential *references* are configuration names the settings
 * page edits; the values they name never cross this surface.
 *
 * Remote markers are attached at module load through {@link markRemoteMethods}
 * instead of decorator syntax. The protocol stores markers in a versioned,
 * string-keyed descriptor on the class prototype precisely so another installed
 * copy of the package can read them; the helper applies the very same
 * `Remote` decorator programmatically. Decorator syntax cannot be used here
 * because the unit tests import this module through Node's TypeScript type
 * stripping, which does not transform decorators.
 *
 * The plugin config row stays authoritative for every read-only field. The
 * mutable subset a settings page may change is persisted as JSON under the
 * `meta.settings_overrides` key; Task 16 reports those saved values back from
 * `getSettings` and applies them to the running plugin only after a reload.
 */
import type { DatabaseSync } from 'node:sqlite'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { PluginConfig } from './config.ts'
import { Config, EMBEDDING_PROTOCOLS, RERANK_PROTOCOLS } from './config.ts'
import type { DreamStats } from './dream/mechanical.ts'
import {
  ExportError,
  exportJson,
  importJson,
  type ExportSeams,
  type ImportResult,
} from './export.ts'
import type { ColdIndexHealth, ColdVectorIndex } from './retrieval/cold-index.ts'
import { recordAudit, type AuditEntry } from './store/audit.ts'
import { DB_FILE_NAME, resolveDataDir } from './store/db.ts'
import { buildFtsMatch, searchFts } from './store/fts.ts'
import { loadMemoriesByIds } from './store/hits.ts'
import {
  MEMORY_KINDS,
  MEMORY_ROLES,
  MEMORY_SCOPES,
  buildSearchText,
  getMemory as getMemoryRow,
  toMemoryRow,
  type MemoryRow,
} from './store/memories.ts'
import {
  addVaultEntry,
  countVaultEntries,
  findByFingerprint,
  getVaultEntry,
  listVaultEntries,
  setVaultAllowlist,
  setVaultCommandAllowlist,
  touchVaultEntry,
  updateVaultEntry,
  type VaultCommandGrant,
} from './store/vault.ts'
import {
  pinMemory,
  pinRefusalReason,
  restoreMemory,
  restoreRefusalReason,
  unpinMemory,
  unpinRefusalReason,
  type PinOptions,
} from './tiers.ts'
import { PROJECT_INDEX_KIND } from './project/index.ts'
import { nowMs } from './util/time.ts'
import { normalizeProjectKey } from './util/project-key.ts'
import { redactSecrets } from './util/redact.ts'
import { assertEntrySize, VaultError } from './vault/keyguard.ts'
import { newVaultId, openEntryForRow, removeVaultEntry, vaultEntryAad, type VaultRuntime } from './vault/use.ts'
import type { ScryptParams } from './vault/crypto.ts'
import { makePlaceholder } from './vault/placeholders.ts'
import { deleteMemoryWithPolicy, UPDATABLE_KINDS } from './store/update.ts'
import {
  assertImmutableEvidence,
  createEvidenceId,
  hashMemorySummary,
  isEvidenceId,
  provenanceRecord,
  reviseMemorySummary,
} from './model/evidence.ts'
import {
  MACHINE_MANAGED_KINDS,
  resolveActorPolicy,
  type ActorPolicy,
} from './access-policy.ts'

/** Remote failure codes owned by this plugin, merged into the shared map. */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A requested memory id does not exist. */
    'memory/not-found': { readonly id: string }
    /** A request field failed validation; `field` names it when known. */
    'memory/invalid-input': { readonly field?: string; readonly reason?: string }
    /** The vault feature is disabled in the plugin configuration. */
    'vault-disabled': {}
    /** The vault is enabled but has not been unlocked in this process. */
    'vault-locked': {}
    /** The unlock passphrase does not match the vault key file. */
    'vault-wrong-passphrase': {}
    /** The vault key file is bound to another device or its protector is gone. */
    'vault-device-mismatch': {}
    /** The vault must be initialized (or its key file restored) before unlocking. */
    'vault-not-initialized': {}
    /** A key protector, key file write or unknown vault failure. */
    'vault-protector-failed': {}
    /** A requested vault entry id does not exist. */
    'vault-not-found': {}
    /** The plugin is stopping and refuses new Remote work. */
    'memory/stopped': {}
  }
}

/** One value the settings page may persist. */
export type SettingsValue = string | number | boolean

/** Sparse map of `dotted.path` → value written to `meta.settings_overrides`. */
export type SettingsOverrides = Record<string, SettingsValue>

/** Key of the persisted settings override document in the `meta` table. */
export const SETTINGS_OVERRIDES_KEY = 'settings_overrides'

/** Public vault state shown on the settings page; never contains key material. */
export interface VaultStatusView {
  enabled: boolean
  initialized: boolean
  unlocked: boolean
  protectorKind?: 'dpapi' | 'passphrase' | 'memory'
  degradation?: {
    code: string
    requested: string
    effective: string
    message: string
  }
  /** Whether the key file carries a ready-write public key (v0.8.1). */
  writeKeyAvailable?: boolean
  /** Redactions that could not be vaulted since plugin load (v0.8.1). */
  degraded?: {
    count: number
    lastAt: number
  }
  /** Auto-captured entries with no host or program grant yet (v0.8.1). */
  pendingAuthorizationCount?: number
}

/**
 * Vault state plus the store-derived facts the Vault page needs.
 *
 * `lostKeyfile` is the dangerous ambiguous state: the key file is absent while
 * ciphertext rows still exist, so initializing would make every stored secret
 * undecryptable. The page shows a warning instead of the Create form.
 */
export interface VaultStateView extends VaultStatusView {
  entryCount: number
  lostKeyfile: boolean
}

/** One sealed vault blob, structurally equal to the store's ciphertext columns. */
export interface VaultSealedBlob {
  ciphertext: Buffer
  nonce: Buffer
  tag: Buffer
}

/**
 * The vault session shared by the Remote, the tools and automatic capture
 * (Task 17).
 *
 * The plugin passes the one runtime it already uses for `vault_*`, so unlocking
 * from the settings page makes automatic capture and the tools work, and
 * locking it takes every path back to locked. No method here returns key
 * material or a passphrase.
 */
export interface VaultSession {
  /** Public state, freshly read. */
  status(): VaultStatusView
  /** Whether the master key is currently held. */
  isUnlocked(): boolean
  /** Initialize a new vault (the explicit first-run or lost-keyfile path). */
  initialize(passphrase: string): Promise<void>
  /** Unlock an existing vault. */
  unlock(passphrase: string): Promise<void>
  /** Drop the in-memory key. */
  lock(): void
  /** Seal one secret under the vault master key. */
  sealEntry(secret: string, aad: Buffer): VaultSealedBlob
  /** Open one sealed secret under the vault master key. */
  openEntry(blob: VaultSealedBlob, aad: Buffer): string
  /** Optional keyed fingerprint used to deduplicate a re-added secret. */
  fingerprint?(secret: string): string | null
}

/** Scheduler control the Remote exposes to the UI (Task 17). */
export interface DreamSchedulerLike {
  /** Run one manual dream; `null` means "refused or failed". */
  runNow(): Promise<DreamStats | null>
  /** Whether a run is currently in flight. */
  isRunning(): boolean
}

/** One row of the role board; never contains memory body text. */
export interface RoleBoardItem {
  id: string
  l0: string
  scope: string
  kind: string
  importance: number
  lastHitAt: number | null
  updatedAt: number
  pinned: boolean
  /** Pin lifetime; `null` when the row is not pinned as a memory. */
  pinMode: 'permanent' | 'decaying' | null
}

/** One recent role transition read from the audit trail. */
export interface RoleBoardChange {
  id: string
  l0: string
  from: string
  to: string
  reason: string
  at: number
}

/** The four-column board returned by `roleBoard`. */
export interface RoleBoardView {
  counts: { core: number; project: number; broad: number; thread: number; archived: number }
  columns: {
    core: RoleBoardItem[]
    project: RoleBoardItem[]
    broad: RoleBoardItem[]
    thread: RoleBoardItem[]
  }
  pinnedCount: number
  recentChanges: RoleBoardChange[]
}

/** One vault entry as the UI sees it: metadata only, never a secret. */
export interface VaultListItem {
  id: string
  name: string
  auto: boolean
  allowlist: string[]
  /** Programs vault_exec may run with this entry (v0.8.1). */
  commandAllowlist: VaultCommandGrant[]
  /** How the entry was sealed: `mk` or `write-key-v1`. */
  sealKind: 'mk' | 'write-key-v1'
  /** Auto-captured and not yet authorized for any host or program. */
  pending: boolean
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
  uses: number
}

/** One sanitized vault audit row shown by the UI. */
export interface VaultAuditItem {
  action: string
  at: number
  detail: unknown
}

/** In-band manual dream result; the UI renders busy/disabled/failure without a throw. */
export interface DreamRunResult {
  ok: boolean
  runId?: number
  stats?: DreamStats
  busy?: true
  error?: 'dream-disabled' | 'dream-unavailable' | 'dream-failed'
}

/** Bounded stats summary of one stored dream run. */
export interface DreamRunStatsView {
  tierChanges: number
  /** Role promotions/demotions applied by the A0 lifecycle pass (v0.3). */
  roleChanges: number
  /** Transitions that produced oleChanges, capped for storage. */
  roleChangeDetails: Array<{ id: string; from: string; to: string; reason: string }>
  /** Transitions omitted from oleChangeDetails by the cap. */
  roleChangeDetailsTruncated: number
  forgotten: number
  hitsPruned: number
  vacuumed: boolean
  warnings: string[]
  semantic?: {
    merges: number
    /** Near-duplicate pairs a lower merge threshold would have merged (Task 7). */
    mergeCandidates: number
    superseded: number
    summarized: number
    llmCalls: number
    projectIndexed: number
    aborted: boolean
    truncated: boolean
    warnings: string[]
    errors: string[]
    /** Provider/model route the semantic phase used, when the run stored one. */
    route?: { provider: string; model: string }
  }
}

/** One dream run row shown by the dream/history page. */
export interface DreamRunView {
  id: number
  trigger: string
  startedAt: number
  finishedAt: number | null
  durationMs: number | null
  ok: boolean
  stats: DreamRunStatsView | null
  errors: string | null
}

/** Stable health-alert codes; the client owns the localized copy. */
export type MemoryHealthAlertCode =
  | 'vault-degraded'
  | 'vault-lost-keyfile'
  | 'embedding-not-configured'
  | 'rerank-not-configured'
  | 'extraction-not-configured'
  | 'extract-empty'
  | 'dream-last-failed'
  | 'db-too-large'
  | 'wal-too-large'

/** One warning derived from the current store or configuration. */
export interface MemoryHealthAlert {
  code: MemoryHealthAlertCode
  severity: 'warn' | 'error'
  /** Machine-readable extra (an entry count or a byte size), never UI copy. */
  detail?: string
}

/** One recent hit joined with the active memory it belongs to. */
export interface MemoryHealthHit {
  id: string
  l0: string
  at: number
  kind: string
}

/** Store, vault and provider health summary. */
export interface MemoryHealthView {
  dbBytes: number
  walBytes: number
  counts: {
    memories: number
    byTier: Record<number, number>
    byStatus: Record<string, number>
    projectIndex: number
    /** Empty extraction completions recorded in the last 24 hours. */
    extractEmptyRecent: number
  }
  vault: VaultStateView
  dream: {
    lastRun: { at: number; trigger: string; ok: boolean; durationMs: number | null } | null
  }
  providers: {
    embedding: { configured: boolean }
    rerank: { configured: boolean }
    extraction: { configured: boolean }
  }
  alerts: MemoryHealthAlert[]
  recentHits: MemoryHealthHit[]
  /**
   * State of the optional L3 cold vector mirror (Task 19/M8). `unavailable` is
   * the normal state of a disabled/absent mirror, not a failure that blocks
   * retrieval; the L3 pool then uses the SQLite brute-force scan.
   */
  cold: ColdIndexHealth
}

/**
 * Dependencies of one Remote service instance. The plugin wires the live
 * versions; unit tests provide the database and a fixed vault state.
 */
export interface RemoteDeps {
  /** Open memory database. */
  db: DatabaseSync
  /** Resolved plugin configuration (authoritative for read-only fields). */
  config: PluginConfig
  /** Current vault state; called on every settings read. */
  vaultStatus(): VaultStatusView
  /** Append one audit entry; defaults to {@link recordAudit} on `db`. */
  audit?(entry: AuditEntry): void
  /**
   * Shared vault session (Task 17). Omitted only by a test double that wants
   * the read-only settings projection; every mutating vault method then
   * reports `vault-protector-failed`.
   */
  vaultSession?: VaultSession
  /**
   * The real vault runtime behind {@link RemoteDeps.vaultSession}, when the
   * plugin has one. Backup export/import prefers it so a re-imported secret is
   * fingerprinted by the actual master key; the session adapter remains the
   * fallback for tests and UI-only hosts.
   */
  vaultRuntime?: VaultRuntime
  /** Dream scheduler control (Task 17); omitted means manual runs are unavailable. */
  scheduler?: DreamSchedulerLike
  /** Test-only scrypt cost override for encrypted backup export/import. */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
  /**
   * Optional L3 cold vector mirror (Task 19/M8). Omitted when the mirror is
   * disabled or unavailable; `health` then reports `kind: 'unavailable'`.
   */
  coldIndex?: ColdVectorIndex
  /** Whether plugin unload has begun; omitted by standalone test doubles. */
  isStopping?(): boolean
  /** Register one admitted Remote call before its method starts. */
  onCallStart?(): void
  /** Release one admitted Remote call after its method resolves or rejects. */
  onCallEnd?(): void
}

/** Counts carried by one UI backup export. */
export interface BackupCounts {
  memories: number
  links: number
  vaultEntries: number
}

/** One complete backup document as the UI receives it (text is not secret-redacted memory text). */
export interface BackupExportResult {
  ok: boolean
  /** The serialized document, or its encryption envelope; ready for download. */
  text: string
  bytes: number
  counts: BackupCounts
  /** Whether the whole document is encrypted (vault secrets are encrypted separately). */
  encrypted: boolean
  /** Value-free notes about content truncated to fit the import limits. */
  warnings: string[]
}

/** How one UI backup import changed the store. */
export interface BackupImportResult extends ImportResult {
  ok: boolean
}

/** One list row; the detail view adds `l2`, provenance and hits. */
export interface MemoryListItem {
  id: string
  l0: string
  l1: string
  tier: number
  scope: string
  kind: string
  tags: string[]
  importance: number
  status: string
  pinned: boolean
  /** v0.2 retrieval/injection role (`core` only after an explicit pin). */
  role: string
  /** v9 pin lifetime mode; `null` when the row has no pin semantics. */
  pinMode: 'permanent' | 'decaying' | null
  /** v9 expiry of a decaying pin, in epoch milliseconds. */
  coreUntil: number | null
  updatedAt: number
  lastHitAt: number | null
  hitCount: number
  projectKey: string | null
}

/** One recent hit attached to the detail view. */
export interface MemoryHitView {
  at: number
  kind: string
}

/** Detail view returned by `getMemory`. */
export interface MemoryDetail extends MemoryListItem {
  l2: string | null
  tags: string[]
  category: string | null
  confidence: number
  provenance: unknown
  createdAt: number
  lastInjectedAt: number | null
  embeddingSignature: string | null
  hasVector: boolean
  recentHits: MemoryHitView[]
}

/** One page of memories. */
export interface MemoryPage {
  items: MemoryListItem[]
  total: number
  offset: number
  limit: number
}

/** Stable note code returned by `setSettings`: saved values wait for a reload. */
export const SETTINGS_NOTE_CODE = 'save-reloads' as const

/** Note codes `setSettings` may return; the client renders the localized copy. */
export type SettingsNoteCode = typeof SETTINGS_NOTE_CODE

/** Result of `setSettings`. */
export interface SetSettingsResult {
  ok: boolean
  applied: string[]
  rejected: string[]
  /** Machine-readable follow-up, never English UI copy. */
  note: { code: SettingsNoteCode }
}

/** Complete public settings summary returned by `getSettings`. */
export interface SettingsView {
  models: {
    embedding: {
      enabled: boolean
      protocol: string
      baseURL: string
      model: string
      dimensions: number
      timeoutMs: number
      apiKeyRef: string
    }
    rerank: {
      enabled: boolean
      protocol: string
      baseURL: string
      model: string
      topN: number
      timeoutMs: number
      blendWeight: number
      apiKeyRef: string
    }
    extraction: {
      enabled: boolean
      provider: string
      model: string
      temperature: number
      maxInputTokens: number
      minNewMessages: number
      debounceMs: number
      maxCandidates: number
    }
  }
  injection: {
    enabled: boolean
    injectMaxTokens: number
    l1MaxItems: number
    l1MaxTokens: number
    promotedL1MaxItems: number
    l1MinRelevance: number
    order: number
    includeProjectMemories: boolean
    includeProjectIndex: boolean
    projectIndexMaxEntries: number
    subagentIncludeUser: boolean
  }
  retrieval: {
    topK: number
    candidateLimit: number
    decayHalfLifeDays: number
    importanceWeight: number
    mmrLambda: number
    minVectorSimilarity: number
  }
  dream: {
    enabled: boolean
    dailyAt: string
    idleMinutes: number
    hitRetentionDays: number
    vacuumEveryDays: number
    llmMaxCalls: number
    llmMaxTokens: number
    semantic: {
      mode: string
      batchSize: number
      maxRows: number
      maxMerges: number
      mergeThreshold: number
      summaryMaxChars: number
    }
  }
  project: {
    enabled: boolean
    refreshMinutes: number
    maxFiles: number
    maxFileBytes: number
    gitignore: boolean
    projectMaxTokens: number
  }
  vault: {
    enabled: boolean
    initialized: boolean
    unlocked: boolean
    protectorKind?: 'dpapi' | 'passphrase' | 'memory'
    degradation?: {
      code: string
      requested: string
      effective: string
      message: string
    }
  }
  paths: { dataDir: string }
  version: string
}

/** Result of `stats`. */
export interface MemoryStatsView {
  total: number
  byTier: Record<number, number>
  byScope: Record<string, number>
  byStatus: Record<string, number>
  byKind: Record<string, number>
  pinned: number
  dbBytes: number
  vaultEntries: number
  lastDream: { at: number; trigger: string; ok: boolean } | null
}

/** Longest accepted `l0` summary, in characters. */
const MAX_L0_CHARS = 500

/** Longest accepted `l1` overview, in characters. */
const MAX_L1_CHARS = 4000

/** Longest accepted `l2` body, in characters. */
const MAX_L2_CHARS = 20000

/** Most tags one memory may carry through the UI. */
const MAX_TAGS = 32

/** Longest accepted tag, in characters. */
const MAX_TAG_CHARS = 64

/** Default page size of `listMemories`. */
const DEFAULT_LIST_LIMIT = 20

/** Hard page-size cap of `listMemories` and `searchMemories`. */
const MAX_LIST_LIMIT = 100

/** Cap of `getMemory` recent hits. */
const MAX_RECENT_HITS = 20

/** Columns of `roleBoard`, in display order. */
const ROLE_BOARD_COLUMNS = ['core', 'project', 'broad', 'thread'] as const

/** Default rows per role column of `roleBoard`. */
const DEFAULT_ROLE_PAGE = 20

/** Smallest accepted per-role page size of `roleBoard`. */
const MIN_ROLE_PAGE = 5

/** Largest accepted per-role page size of `roleBoard`. */
const MAX_ROLE_PAGE = 50

/** Newest role transitions shown by `roleBoard`. */
const RECENT_ROLE_CHANGES = 20

/** Default rows of `dreamHistory` and `vaultAudit`. */
const DEFAULT_HISTORY_LIMIT = 20

/** Longest accepted vault entry label, in characters. */
const MAX_VAULT_LABEL_CHARS = 200

/** Longest accepted vault passphrase, in characters. */
const MAX_PASSPHRASE_CHARS = 1024

/** Longest single string kept inside one sanitized audit detail. */
const MAX_AUDIT_TEXT_CHARS = 300

/** Longest warning/error string returned from a stored dream report. */
const MAX_RUN_TEXT_CHARS = 300

/** Most warning strings returned from one stored dream report. */
const MAX_RUN_WARNINGS = 5

/** Most hosts one user-authorized allowlist may carry. */
const MAX_ALLOWLIST_HOSTS = 20

/** Newest hits shown by the health summary. */
const HEALTH_RECENT_HITS = 10

/** Database size above which `health` reports a warning (200 MiB). */
const HEALTH_DB_WARN_BYTES = 200 * 1024 * 1024

/** WAL size above which `health` reports a warning (64 MiB). */
const HEALTH_WAL_WARN_BYTES = 64 * 1024 * 1024

/** Recent window for the empty-extraction health count (24 hours). */
const HEALTH_EXTRACT_EMPTY_WINDOW_MS = 24 * 60 * 60 * 1000

/** Keys a sanitized audit detail must never copy (prototype pollution). */
const FORBIDDEN_DETAIL_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * Role transitions `roleBoard.recentChanges` reads from the audit trail.
 *
 * Only an audit row whose `detail.from`/`detail.to` name a role counts: the
 * legacy v0.2 rows carry numeric physical tiers under the same action names and
 * are filtered out, so the board never shows "2 → 1" as a role change.
 */
const ROLE_CHANGE_ACTIONS = ['promote', 'demote'] as const

/** Remote methods exported on the `memory` namespace, in declaration order. */
export const REMOTE_METHOD_NAMES = [
  'getSettings',
  'setSettings',
  'listMemories',
  'getMemory',
  'updateMemory',
  'deleteMemory',
  'searchMemories',
  'stats',
  'roleBoard',
  'pin',
  'restore',
  'vaultStatus',
  'vaultUnlock',
  'vaultLock',
  'vaultList',
  'vaultAdd',
  'vaultRotate',
  'vaultSetAllowlist',
  'vaultRemove',
  'vaultAudit',
  'exportBackup',
  'importBackup',
  'dreamRun',
  'dreamHistory',
  'health',
] as const

/** One mutable settings field: its dotted path and its value parser. */
interface MutableField {
  path: string
  parse(value: unknown): SettingsValue | undefined
}

/** A boolean settings field. */
function booleanField(path: string): MutableField {
  return {
    path,
    parse(value: unknown): boolean | undefined {
      return typeof value === 'boolean' ? value : undefined
    },
  }
}

/** An integer settings field clamped to `[min, max]` by rejecting outliers. */
function integerField(path: string, min: number, max: number): MutableField {
  return {
    path,
    parse(value: unknown): number | undefined {
      if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
      return value >= min && value <= max ? value : undefined
    },
  }
}

/** A local `HH:MM` wall-clock field. */
function clockField(path: string): MutableField {
  return {
    path,
    parse(value: unknown): string | undefined {
      return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
        ? value
        : undefined
    },
  }
}

/**
 * A string settings field.
 *
 * The value is trimmed before it is stored (a pasted endpoint otherwise keeps
 * its surrounding whitespace forever) and may be empty: `baseURL`, `model`,
 * `provider` and `apiKeyRef` all default to `''` in the schema, so refusing an
 * empty value would make the "clear this field" edit unsaveable.
 */
function stringField(path: string, maxChars: number): MutableField {
  return {
    path,
    parse(value: unknown): string | undefined {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      return trimmed.length <= maxChars ? trimmed : undefined
    },
  }
}

/**
 * An endpoint field: empty, or an absolute `http(s)` URL with no embedded
 * userinfo.
 *
 * `getSettings` returns the endpoint to the settings page, so a URL like
 * `https://user:token@host` would echo a credential into the UI (and any debug
 * report that copies it). Rejecting userinfo keeps a pasted credential from
 * being stored as configuration at all.
 */
function urlField(path: string): MutableField {
  return {
    path,
    parse(value: unknown): string | undefined {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      if (trimmed === '') return ''
      try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
        if (parsed.username !== '' || parsed.password !== '') return undefined
        return trimmed
      } catch {
        return undefined
      }
    },
  }
}

/** A finite number field inside `[min, max]`; fractions are allowed. */function numberField(path: string, min: number, max: number): MutableField {
  return {
    path,
    parse(value: unknown): number | undefined {
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
      return value >= min && value <= max ? value : undefined
    },
  }
}

/** A string field restricted to one of `allowed`. */
function enumField<T extends string>(path: string, allowed: readonly T[]): MutableField {
  return {
    path,
    parse(value: unknown): T | undefined {
      return typeof value === 'string' && (allowed as readonly string[]).includes(value)
        ? (value as T)
        : undefined
    },
  }
}

/**
 * Whitelist of settings fields the UI may persist. Everything else is
 * read-only: it belongs to the Loader config row and a patch naming it is
 * reported as rejected.
 */
const MUTABLE_FIELDS: readonly MutableField[] = [
  // Model configuration: provider routing, endpoint, credential reference and
  // sampling knobs the Settings page's three model sections edit.
  booleanField('embedding.enabled'),
  enumField('embedding.protocol', EMBEDDING_PROTOCOLS),
  urlField('embedding.baseURL'),  stringField('embedding.model', 200),
  integerField('embedding.dimensions', 0, 8192),
  integerField('embedding.timeoutMs', 1000, 120000),
  stringField('embedding.apiKeyRef', 200),
  booleanField('rerank.enabled'),
  enumField('rerank.protocol', RERANK_PROTOCOLS),
  urlField('rerank.baseURL'),
  stringField('rerank.model', 200),
  integerField('rerank.topN', 1, 100),
  integerField('rerank.timeoutMs', 1000, 120000),
  numberField('rerank.blendWeight', 0, 1),
  stringField('rerank.apiKeyRef', 200),
  booleanField('extraction.enabled'),
  stringField('extraction.provider', 200),
  stringField('extraction.model', 200),
  numberField('extraction.temperature', 0, 2),
  integerField('extraction.maxInputTokens', 100, 32000),
  integerField('extraction.minNewMessages', 0, 100),
  integerField('extraction.debounceMs', 0, 600000),
  integerField('extraction.maxCandidates', 1, 50),
  booleanField('injection.enabled'),
  integerField('injection.l1MaxItems', 0, 1000),
  integerField('injection.l1MaxTokens', 0, 100000),
  integerField('injection.promotedL1MaxItems', 0, 100),
  numberField('injection.l1MinRelevance', 0, 1),
  integerField('retrieval.topK', 1, 100),
  integerField('retrieval.candidateLimit', 1, 500),
  integerField('retrieval.decayHalfLifeDays', 0, 3650),
  booleanField('project.enabled'),
  integerField('project.refreshMinutes', 1, 1440),
  booleanField('dream.enabled'),
  integerField('dream.idleMinutes', 0, 1440),
  clockField('dream.dailyAt'),
  // Dream semantic tiers: the values must match the `dream.semantic.mode` union
  // in `config.ts`. A `0` budget is accepted on purpose: it means unlimited.
  enumField('dream.semantic.mode', ['extraction', 'session', 'off'] as const),
  integerField('dream.llmMaxCalls', 0, 1000),
  integerField('dream.llmMaxTokens', 0, 1000000),
]

/** Whitelist indexed by dotted path. */
const MUTABLE_BY_PATH = new Map(MUTABLE_FIELDS.map((field) => [field.path, field]))

/** Build the plugin-visible invalid-input failure. */
function invalidInput(field: string | undefined, reason: string): RemoteError<'memory/invalid-input'> {
  const where = field === undefined ? '' : ` ${field}`
  return new RemoteError('memory/invalid-input', `invalid${where}: ${reason}`, {
    ...(field === undefined ? {} : { field }),
    reason,
  })
}

/** History rows are append-only; all other kinds belong to the semantic family. */
function kindFamily(kind: string): 'history' | 'semantic' {
  return kind === 'decision' || kind === 'event' ? 'history' : 'semantic'
}

/** Build the memory-not-found failure. */
function notFound(id: string): RemoteError<'memory/not-found'> {
  return new RemoteError('memory/not-found', `memory ${id} does not exist`, { id })
}

/** Throw the caller's abort reason, if the call was cancelled. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
}

/** Require a plain JSON object. */
function recordOf(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidInput(field, 'must be an object')
  }
  return value as Record<string, unknown>
}

/** Require a non-empty string, trimmed. */
function requiredText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') throw invalidInput(field, 'must be a string')
  const trimmed = value.trim()
  if (trimmed === '') throw invalidInput(field, 'must not be empty')
  if (trimmed.length > maxChars) {
    throw invalidInput(field, `must be at most ${maxChars} characters`)
  }
  return trimmed
}

/** Require a memory id. */
function requiredId(value: unknown): string {
  return requiredText(value, 'id', 128)
}

/** Clamp the per-role page size of `roleBoard`. */
function perRolePage(value: unknown): number {
  if (value === undefined) return DEFAULT_ROLE_PAGE
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidInput('perRole', 'must be a finite number')
  }
  return Math.min(MAX_ROLE_PAGE, Math.max(MIN_ROLE_PAGE, Math.floor(value)))
}

/**
 * Require a vault passphrase.
 *
 * The value is never trimmed: whitespace is part of a passphrase, and an empty
 * string cannot unlock anything. The value is only used locally; it is never
 * audited, logged or returned.
 */
function requiredPassphrase(value: unknown): string {
  if (typeof value !== 'string') throw invalidInput('passphrase', 'must be a string')
  if (value.length === 0) throw invalidInput('passphrase', 'must not be empty')
  if (value.length > MAX_PASSPHRASE_CHARS) {
    throw invalidInput('passphrase', `must be at most ${MAX_PASSPHRASE_CHARS} characters`)
  }
  return value
}

/**
 * Canonicalize a user-authorized vault host allowlist.
 *
 * R17b: only the user reaches this path (`vaultSetAllowlist` is a Remote
 * method, never a model tool). Each entry is parsed as an HTTPS authority so
 * `Example.COM:443`, `example.com/path` and `example.com` collapse to the same
 * lowercase `host` (with an explicit port preserved), blanks are dropped and
 * duplicates are collapsed. The normalized list is capped so one call cannot
 * write an unbounded JSON column.
 *
 * @param value Raw `hosts` field.
 * @returns Trimmed, lowercase, deduplicated hosts in input order.
 */
function allowlistHosts(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidInput('hosts', 'must be a list of strings')
  const hosts: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') throw invalidInput('hosts', 'must be a list of strings')
    const raw = entry.trim()
    if (raw === '') continue
    let host: string
    try {
      host = new URL(`https://${raw}`).host.toLowerCase()
    } catch {
      throw invalidInput('hosts', 'must contain valid host names')
    }
    if (host === '') throw invalidInput('hosts', 'must contain valid host names')
    if (seen.has(host)) continue
    seen.add(host)
    hosts.push(host)
  }
  if (hosts.length > MAX_ALLOWLIST_HOSTS) {
    throw invalidInput('hosts', `must contain at most ${MAX_ALLOWLIST_HOSTS} hosts`)
  }
  return hosts
}

/**
 * Validate the program grants a user submits from the Vault page.
 *
 * Grants are structured (`program` plus optional argument prefix) rather than a
 * shell string, so there is no quoting to get wrong. Bounds mirror the executor:
 * a short list of programs, each a non-empty path, and a short argument prefix.
 */
function commandGrantsOf(value: unknown): VaultCommandGrant[] {
  if (!Array.isArray(value)) {
    throw invalidInput('commandAllowlist', 'must be a list of program grants')
  }
  if (value.length > 32) {
    throw invalidInput('commandAllowlist', 'must contain at most 32 grants')
  }
  const grants: VaultCommandGrant[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw invalidInput('commandAllowlist', 'entries must be objects')
    }
    const record = item as { program?: unknown; argsPrefix?: unknown }
    const program = requiredText(record.program, 'program', 4096)
    let argsPrefix: string[] | undefined
    if (record.argsPrefix !== undefined) {
      if (!Array.isArray(record.argsPrefix) || record.argsPrefix.length > 16) {
        throw invalidInput('argsPrefix', 'must be a list of at most 16 strings')
      }
      argsPrefix = record.argsPrefix.map((arg) =>
        requiredText(arg, 'argsPrefix', 4096),
      )
    }
    grants.push(argsPrefix === undefined ? { program } : { program, argsPrefix })
  }
  return grants
}

/** Build the audit-safe label of one vault entry. */
function auditLabel(label: string): string {
  const cleaned = redactSecrets(label.replace(/[\u0000-\u001f\u007f]/g, ' ')).trim()
  return cleaned.length <= MAX_VAULT_LABEL_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_VAULT_LABEL_CHARS - 3)}...`
}

/** Map one vault failure to the stable Remote code the UI renders. */
function vaultFailure(error: unknown): RemoteError {
  if (error instanceof RemoteError) return error
  if (error instanceof VaultError) {
    switch (error.code) {
      case 'wrong-passphrase':
        return new RemoteError('vault-wrong-passphrase', 'the vault passphrase is wrong', {})
      case 'device-mismatch':
        return new RemoteError(
          'vault-device-mismatch',
          'the vault key file is bound to another device or its key protector is unavailable',
          {},
        )
      case 'not-initialized':
        return new RemoteError(
          'vault-not-initialized',
          'the vault has not been initialized yet',
          {},
        )
      case 'locked':
        return new RemoteError('vault-locked', 'the vault is locked', {})
      default:
        return new RemoteError(
          'vault-protector-failed',
          'the vault key could not be protected or read',
          {},
        )
    }
  }
  return new RemoteError('vault-protector-failed', 'the vault operation failed', {})
}

/** Bound one stored warning/error string. */
function runText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = redactSecrets(value.replace(/[\u0000-\u001f\u007f]/g, ' ')).trim()
  if (cleaned === '') return null
  return cleaned.length <= MAX_RUN_TEXT_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_RUN_TEXT_CHARS - 3)}...`
}

/** Bound a list of stored warnings/errors. */
function runTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const texts: string[] = []
  for (const entry of value) {
    const text = runText(entry)
    if (text !== null) texts.push(text)
    if (texts.length >= MAX_RUN_WARNINGS) break
  }
  return texts
}

/** Redact one audit detail value, bounded in depth, width and string length. */
function sanitizeDetail(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const cleaned = redactSecrets(value.replace(/[\u0000-\u001f\u007f]/g, ' '))
    return cleaned.length <= MAX_AUDIT_TEXT_CHARS
      ? cleaned
      : `${cleaned.slice(0, MAX_AUDIT_TEXT_CHARS - 3)}...`
  }
  if (depth >= 3) return null
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => sanitizeDetail(entry, depth + 1))
  }
  if (typeof value === 'object') {
    // A null prototype plus a reserved-key denylist: a hand-edited audit row
    // must never turn into a prototype-pollution gadget on the client.
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    let kept = 0
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (kept >= 20) break
      if (FORBIDDEN_DETAIL_KEYS.has(key)) continue
      result[key.slice(0, 64)] = sanitizeDetail(entry, depth + 1)
      kept += 1
    }
    return result
  }
  return null
}

/** Parse one JSON column, tolerating a hand-edited value. */
function jsonRecordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** A finite number from a stored value, or a fallback. */
function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** A nullable finite number from a stored value. */
function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Read the optional cold mirror's health without letting it fail a health read.
 *
 * The mirror is an optional acceleration: an absent or broken one must never
 * stop the dream/health page from rendering. An absent index is reported as
 * `unavailable` (the normal disabled state) and a throwing {@link health} call
 * as a stale mirror of the adapter's kind.
 *
 * @param index Configured cold index, when the plugin wired one.
 * @returns A health snapshot safe to serialize.
 */
async function coldHealthOf(index: ColdVectorIndex | undefined): Promise<ColdIndexHealth> {
  if (index === undefined) {
    return { kind: 'unavailable', entries: 0, ok: false, signature: null, dim: null, stale: false }
  }
  try {
    const health = await index.health()
    // A native adapter's failure text can quote a database path or a native
    // error; the health surface reports the state, never that text.
    if (health.error === undefined) return health
    return { ...health, error: 'cold index reported a failure' }
  } catch {
    return {
      kind: index.kind,
      entries: 0,
      ok: false,
      signature: null,
      dim: null,
      stale: true,
      error: 'cold index health check failed',
    }
  }
}

/** Clamp a requested page size; a non-number is a caller error. */
function pageLimit(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidInput('limit', 'must be a finite number')
  }
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(value)))
}

/** Normalize a page offset. */
function pageOffset(value: unknown): number {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidInput('offset', 'must be a finite number')
  }
  return Math.max(0, Math.floor(value))
}

/** Normalize a validated tag list. */
function tagList(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidInput('tags', 'must be a list of strings')
  const tags: string[] = []
  for (const tag of value) {
    if (typeof tag !== 'string') throw invalidInput('tags', 'must be a list of strings')
    const trimmed = tag.trim()
    if (trimmed === '') throw invalidInput('tags', 'must not contain an empty tag')
    if (trimmed.length > MAX_TAG_CHARS) {
      throw invalidInput('tags', `each tag must be at most ${MAX_TAG_CHARS} characters`)
    }
    if (!tags.includes(trimmed)) tags.push(trimmed)
  }
  if (tags.length > MAX_TAGS) throw invalidInput('tags', `must contain at most ${MAX_TAGS} tags`)
  return tags
}

/** Read the configured value at one dotted path. */
function configValue(config: PluginConfig, path: string): unknown {
  let cursor: unknown = config
  for (const key of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null) return undefined
    cursor = Reflect.get(cursor, key)
  }
  return cursor
}

/** Read a public settings value, preferring a persisted override. */
type SettingsReader = (path: string) => unknown

/** Boolean view of one settings value. */
function booleanOf(read: SettingsReader, path: string): boolean {
  return read(path) === true
}

/** Text view of one settings value. */
function textOf(read: SettingsReader, path: string): string {
  const value = read(path)
  return typeof value === 'string' ? value : ''
}

/** Number view of one settings value. */
function numberOf(read: SettingsReader, path: string): number {
  const value = read(path)
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Parse the persisted override document, tolerating a hand-edited value. */
export function readSettingsOverrides(db: DatabaseSync): SettingsOverrides {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(SETTINGS_OVERRIDES_KEY)
  if (row === undefined || typeof row.value !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(row.value)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const overrides: SettingsOverrides = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        overrides[key] = value
      }
    }
    return overrides
  } catch {
    return {}
  }
}

/** Write the complete override document. */
export function writeSettingsOverrides(db: DatabaseSync, overrides: SettingsOverrides): void {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(SETTINGS_OVERRIDES_KEY, JSON.stringify(overrides))
}

/**
 * Paths `setSettings` may persist, in whitelist order.
 *
 * Every one of them is consumed by {@link applySettingsOverrides} at plugin
 * load, which is what makes the "applied after reload" note true; a field that
 * could not be applied must not be accepted here.
 */
export const MUTABLE_SETTINGS_PATHS: readonly string[] = MUTABLE_FIELDS.map(
  (field) => field.path,
)

/** Result of {@link applySettingsOverrides}. */
export interface EffectiveSettings {
  /** Loader config with every valid persisted override layered on top. */
  config: PluginConfig
  /** Override paths that were applied. */
  applied: string[]
  /** Override paths that were ignored (unknown or invalid persisted value). */
  ignored: string[]
}

/**
 * Layer the persisted settings overrides onto the Loader configuration.
 *
 * The settings page stores one dotted path per accepted field (Task 16) while
 * the Loader config is a nested object, so the merge walks each path, validates
 * the stored value through the same parser `setSettings` used, writes it into a
 * cloned config and then re-validates the complete object through the shared
 * schema. The last step is what applies defaults, clamping and any sibling
 * coupling: an effective config is always a config the Loader itself would have
 * accepted.
 *
 * A hand-edited override document can name an unknown path or a value the
 * schema rejects; those entries are reported in `ignored` and never abort the
 * load (a broken settings row must not disable the plugin). A config the schema
 * cannot resolve is left untouched.
 *
 * @param config Config handed to `apply`.
 * @param overrides Parsed `meta.settings_overrides` document.
 * @returns The effective config and which paths were applied or ignored.
 */
export function applySettingsOverrides(
  config: PluginConfig,
  overrides: SettingsOverrides,
): EffectiveSettings {
  const applied: string[] = []
  const ignored: string[] = []
  let draft: Record<string, unknown>
  try {
    draft = structuredClone(config) as unknown as Record<string, unknown>
  } catch {
    return { config, applied, ignored: Object.keys(overrides) }
  }
  for (const [path, raw] of Object.entries(overrides)) {
    const field = MUTABLE_BY_PATH.get(path)
    const parsed = field?.parse(raw)
    if (field === undefined || parsed === undefined) {
      ignored.push(path)
      continue
    }
    const segments = path.split('.')
    let cursor = draft
    let valid = true
    for (const segment of segments.slice(0, -1)) {
      const next = cursor[segment]
      if (typeof next !== 'object' || next === null || Array.isArray(next)) {
        valid = false
        break
      }
      cursor = next as Record<string, unknown>
    }
    if (!valid) {
      ignored.push(path)
      continue
    }
    cursor[segments[segments.length - 1]] = parsed
    applied.push(path)
  }
  if (applied.length === 0) return { config, applied, ignored }
  try {
    return { config: Config(draft), applied, ignored }
  } catch {
    // The schema rejected the merged object; the Loader config stays usable.
    return { config, applied: [], ignored: [...applied, ...ignored] }
  }
}

/** Merge one applied patch into the stored override document. */
function persistSettingsOverrides(db: DatabaseSync, patch: SettingsOverrides): void {
  writeSettingsOverrides(db, { ...readSettingsOverrides(db), ...patch })
}

/** Read the plugin version from the package manifest beside the built entry. */
function pluginVersion(): string {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    )
    const version =
      typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, 'version') : undefined
    return typeof version === 'string' ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Build the public list projection of one row. */
function listItemOf(row: MemoryRow): MemoryListItem {
  return {
    id: row.id,
    l0: row.l0,
    l1: row.l1,
    tier: row.tier,
    scope: row.scope,
    kind: row.kind,
    tags: row.tags,
    importance: row.importance,
    status: row.status,
    pinned: row.pinned,
    role: row.role,
    pinMode: row.pinMode,
    coreUntil: row.coreUntil,
    updatedAt: row.updatedAt,
    lastHitAt: row.lastHitAt,
    hitCount: row.hitCount,
    projectKey: row.projectKey,
  }
}

/**
 * Attach the `Remote` markers of every exported method to a class prototype.
 *
 * This is the decorator syntax applied programmatically: each call records an
 * initializer through the public decorator API, and running those initializers
 * once against a throwaway instance writes the versioned descriptor the
 * Gateway reads through `remoteMethods()`. Node's type stripping cannot parse
 * decorator syntax, so this module cannot declare them inline.
 *
 * @param prototype Prototype that owns the implementation methods.
 * @param names Public instance method names, in declaration order.
 * @param beforeCall Optional guard/start hook; its returned end hook runs after settle.
 */
export function markRemoteMethods(
  prototype: object,
  names: readonly string[],
  beforeCall?: (instance: object) => (() => void) | void,
): void {
  const initializers: Array<() => void> = []
  for (const name of names) {
    const method = Reflect.get(prototype, name)
    if (typeof method !== 'function') {
      throw new TypeError(`memory remote: ${name} must be a method`)
    }
    const guarded = beforeCall === undefined
      ? method
      : guardedMethod(method as (...args: never[]) => unknown, beforeCall)
    Reflect.set(prototype, name, guarded)
    Remote(
      guarded as (this: object, ...args: unknown[]) => unknown,
      {
        kind: 'method',
        name,
        static: false,
        private: false,
        addInitializer(initializer: unknown) {
          initializers.push(initializer as () => void)
        },
      } as unknown as ClassMethodDecoratorContext,
    )
  }
  const instance = Object.create(prototype) as object
  for (const initializer of initializers) {
    ;(initializer as (this: object) => void).call(instance)
  }
}

/** One method implementation reachable through the Remote markers. */
type RemoteImplementation = (...args: never[]) => unknown

/** Guard hook run before a marked method; its returned end hook runs after settle. */
type RemoteGuard = (instance: object) => (() => void) | void

/**
 * Wrap one marked method with the guard hooks while keeping its parameter list.
 *
 * The Gateway's SRC mode reads the wire argument names out of the function
 * source and rejects rest parameters, so a `(...args)` wrapper would make
 * every method of this service uninvokable (`gateway/signature-invalid`). The
 * wrapper is therefore rebuilt from the original parameter names and forwards
 * the same positional arguments; it has to be generated because JavaScript has
 * no way to alias a parameter list. A method whose parameters the Gateway could
 * not read either is rejected here with a clear error instead of failing at
 * call time.
 *
 * @param method Original method implementation.
 * @param beforeCall Guard hook; its returned end hook runs after settle.
 * @returns The guarded method with the original identifier parameter list.
 */
function guardedMethod(
  method: RemoteImplementation,
  beforeCall: RemoteGuard,
): RemoteImplementation {
  const parameters = declaredParameterNames(method)
  const create = new Function(
    'beforeCall',
    'method',
    `return async function (${parameters.join(', ')}) {
  const afterCall = beforeCall(this)
  try {
    return await method.apply(this, arguments)
  } finally {
    afterCall?.()
  }
}`,
  ) as (beforeCall: RemoteGuard, method: RemoteImplementation) => RemoteImplementation
  return create(beforeCall, method)
}

/**
 * Read the identifier parameter names of a method, the way the Gateway does.
 *
 * @param method Implementation to read.
 * @returns Parameter names in declaration order.
 * @throws {TypeError} when a parameter is destructured, defaulted or rest.
 */
function declaredParameterNames(method: RemoteImplementation): string[] {
  const source = Function.prototype.toString.call(method)
  const open = source.indexOf('(')
  const close = source.indexOf(')', open + 1)
  if (open < 0 || close < 0) {
    throw new TypeError('memory remote: cannot read the parameter list of a marked method')
  }
  const body = source.slice(open + 1, close).trim()
  if (body === '') return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const part of body.split(',')) {
    const trimmed = part.trim()
    // A multi-line TypeScript signature keeps a trailing comma; the compiled
    // method the Gateway reads does not, so an empty part is simply skipped.
    if (trimmed === '') continue
    const name = trimmed.split(/[\s:=?]/)[0] ?? ''
    if (!/^[$A-Z_a-z][$\w]*$/.test(name) || seen.has(name)) {
      throw new TypeError(
        `memory remote: marked methods must declare plain parameter names, got ${JSON.stringify(body)}`,
      )
    }
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * Host Remote service behind the `memory` wire namespace.
 *
 * Construct it inside the plugin fiber: the Cordis service is unregistered and
 * the fiber effect that owns it runs on unload.
 */
export class MemoryRemote extends TypertRemoteService {
  private readonly deps: RemoteDeps

  /**
   * @param ctx Plugin context that owns the service registration.
   * @param deps Live database, configuration and vault state.
   */
  constructor(ctx: Context, deps: RemoteDeps) {
    super(ctx, 'memory', { namespace: 'memory' })
    this.deps = deps
  }

  private uiPolicy(): ActorPolicy {
    // Remote is the trusted Owner UI, not a model actor. Type, redaction and
    // append-only evidence invariants still apply below.
    return resolveActorPolicy(undefined, undefined, { actor: 'ui' })
  }

  /** Lifecycle guard shared by every marked Remote method. */
  assertActive(): void {
    if (this.deps.isStopping?.() === true) {
      throw new RemoteError('memory/stopped', 'the memory plugin is stopping', {})
    }
  }

  /** @internal Admit one call and register it for the plugin's unload drain. */
  startCall(): () => void {
    this.assertActive()
    this.deps.onCallStart?.()
    return () => this.deps.onCallEnd?.()
  }

  /** Append one audit entry through the injected writer or the store. */
  private audit(entry: AuditEntry): void {
    if (this.deps.audit !== undefined) this.deps.audit(entry)
    else recordAudit(this.deps.db, entry)
  }

  /**
   * Public settings summary.
   *
   * Secrets never enter this view: raw key material is omitted and only the
   * credential *reference* name is exposed. Provider endpoints and model
   * routing are configuration values the settings page edits, so they are
   * returned as-is. Persisted overrides from the settings page are projected
   * here so the page can round-trip its saved values before the next plugin
   * reload.
   *
   * @param signal Caller cancellation.
   * @returns The public summary.
   */
  async getSettings(signal?: AbortSignal): Promise<SettingsView> {
    throwIfAborted(signal)
    const config = this.deps.config
    const overrides = readSettingsOverrides(this.deps.db)
    const read: SettingsReader = (path) =>
      Object.hasOwn(overrides, path) ? overrides[path] : configValue(config, path)

    let vault: SettingsView['vault']
    try {
      const status = this.deps.vaultStatus()
      vault = {
        enabled: status.enabled,
        initialized: status.initialized,
        unlocked: status.unlocked,
        ...(status.protectorKind === undefined ? {} : { protectorKind: status.protectorKind }),
        ...(status.degradation === undefined ? {} : { degradation: status.degradation }),
      }
    } catch {
      // A throwing vault probe must not break the settings page.
      vault = { enabled: config.vault.enabled === true, initialized: false, unlocked: false }
    }

    return {
      models: {
        embedding: {
          enabled: booleanOf(read, 'embedding.enabled'),
          protocol: textOf(read, 'embedding.protocol'),
          baseURL: textOf(read, 'embedding.baseURL'),
          model: textOf(read, 'embedding.model'),
          dimensions: numberOf(read, 'embedding.dimensions'),
          timeoutMs: numberOf(read, 'embedding.timeoutMs'),
          apiKeyRef: textOf(read, 'embedding.apiKeyRef'),
        },
        rerank: {
          enabled: booleanOf(read, 'rerank.enabled'),
          protocol: textOf(read, 'rerank.protocol'),
          baseURL: textOf(read, 'rerank.baseURL'),
          model: textOf(read, 'rerank.model'),
          topN: numberOf(read, 'rerank.topN'),
          timeoutMs: numberOf(read, 'rerank.timeoutMs'),
          blendWeight: numberOf(read, 'rerank.blendWeight'),
          apiKeyRef: textOf(read, 'rerank.apiKeyRef'),
        },
        extraction: {
          enabled: booleanOf(read, 'extraction.enabled'),
          provider: textOf(read, 'extraction.provider'),
          model: textOf(read, 'extraction.model'),
          temperature: numberOf(read, 'extraction.temperature'),
          maxInputTokens: numberOf(read, 'extraction.maxInputTokens'),
          minNewMessages: numberOf(read, 'extraction.minNewMessages'),
          debounceMs: numberOf(read, 'extraction.debounceMs'),
          maxCandidates: numberOf(read, 'extraction.maxCandidates'),
        },
      },
      injection: {
        enabled: booleanOf(read, 'injection.enabled'),
        injectMaxTokens: numberOf(read, 'injection.injectMaxTokens'),
        l1MaxItems: numberOf(read, 'injection.l1MaxItems'),
        l1MaxTokens: numberOf(read, 'injection.l1MaxTokens'),
        promotedL1MaxItems: numberOf(read, 'injection.promotedL1MaxItems'),
        l1MinRelevance: numberOf(read, 'injection.l1MinRelevance'),
        order: numberOf(read, 'injection.order'),
        includeProjectMemories: booleanOf(read, 'injection.includeProjectMemories'),
        includeProjectIndex: booleanOf(read, 'injection.includeProjectIndex'),
        projectIndexMaxEntries: numberOf(read, 'injection.projectIndexMaxEntries'),
        subagentIncludeUser: booleanOf(read, 'injection.subagentIncludeUser'),
      },
      retrieval: {
        topK: numberOf(read, 'retrieval.topK'),
        candidateLimit: numberOf(read, 'retrieval.candidateLimit'),
        decayHalfLifeDays: numberOf(read, 'retrieval.decayHalfLifeDays'),
        importanceWeight: numberOf(read, 'retrieval.importanceWeight'),
        mmrLambda: numberOf(read, 'retrieval.mmrLambda'),
        minVectorSimilarity: numberOf(read, 'retrieval.minVectorSimilarity'),
      },
      dream: {
        enabled: booleanOf(read, 'dream.enabled'),
        dailyAt: textOf(read, 'dream.dailyAt'),
        idleMinutes: numberOf(read, 'dream.idleMinutes'),
        hitRetentionDays: numberOf(read, 'dream.hitRetentionDays'),
        vacuumEveryDays: numberOf(read, 'dream.vacuumEveryDays'),
        llmMaxCalls: numberOf(read, 'dream.llmMaxCalls'),
        llmMaxTokens: numberOf(read, 'dream.llmMaxTokens'),
        semantic: {
          mode: textOf(read, 'dream.semantic.mode'),
          batchSize: numberOf(read, 'dream.semantic.batchSize'),
          maxRows: numberOf(read, 'dream.semantic.maxRows'),
          maxMerges: numberOf(read, 'dream.semantic.maxMerges'),
          mergeThreshold: numberOf(read, 'dream.semantic.mergeThreshold'),
          summaryMaxChars: numberOf(read, 'dream.semantic.summaryMaxChars'),
        },
      },
      project: {
        enabled: booleanOf(read, 'project.enabled'),
        refreshMinutes: numberOf(read, 'project.refreshMinutes'),
        maxFiles: numberOf(read, 'project.maxFiles'),
        maxFileBytes: numberOf(read, 'project.maxFileBytes'),
        gitignore: booleanOf(read, 'project.gitignore'),
        projectMaxTokens: numberOf(read, 'project.projectMaxTokens'),
      },
      vault,
      paths: { dataDir: resolveDataDir(config.dataDir) },
      version: pluginVersion(),
    }
  }

  /**
   * Persist a whitelisted settings patch.
   *
   * Only {@link MUTABLE_FIELDS} are accepted. Immutable fields and unknown keys
   * are reported in `rejected` and leave the stored document untouched. The
   * runtime keeps using the current config until the plugin reloads, which the
   * `note` code states; the Client owns the localized sentence.
   *
   * @param patch Sparse `dotted.path` → value map.
   * @param signal Caller cancellation.
   * @returns Which fields were applied, which were rejected, and the note code.
   */
  async setSettings(patch: unknown, signal?: AbortSignal): Promise<SetSettingsResult> {
    throwIfAborted(signal)
    const input = recordOf(patch, 'patch')
    const applied: string[] = []
    const rejected: string[] = []
    const values: SettingsOverrides = {}
    for (const [path, raw] of Object.entries(input)) {
      const field = MUTABLE_BY_PATH.get(path)
      if (field === undefined) {
        rejected.push(path)
        continue
      }
      const parsed = field.parse(raw)
      if (parsed === undefined) {
        rejected.push(path)
        continue
      }
      values[path] = parsed
      applied.push(path)
    }
    if (applied.length > 0) {
      const db = this.deps.db
      db.exec('BEGIN IMMEDIATE')
      try {
        persistSettingsOverrides(db, values)
        this.audit({
          actor: 'ui',
          action: 'settings.update',
          detail: { applied: values },
        })
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    return {
      ok: applied.length > 0 || rejected.length === 0,
      applied,
      rejected,
      note: { code: SETTINGS_NOTE_CODE },
    }
  }

  /**
   * One filtered page of memories.
   *
   * `query` uses the FTS index (the same CJK tokenization as retrieval) and the
   * SQL filters narrow the page before the limit is applied, so `total` counts
   * every match. `tags` matches rows carrying **any** of the requested tags
   * (JSON1 `json_each` exists-check against the stored JSON array); `project`
   * matches the exact project key. `role` narrows the page to one retrieval
   * role (the same condition `searchFts` applies), while `tier` stays as the
   * physical-pool filter for tools and tests. An empty or tokenless query
   * returns an empty page.
   *
   * @param input Filters, optional query and paging.
   * @param signal Caller cancellation.
   * @returns The page, total match count, offset and clamped limit.
   */
  async listMemories(input: unknown, signal?: AbortSignal): Promise<MemoryPage> {
    throwIfAborted(signal)
    const raw = input === undefined ? {} : recordOf(input, 'input')
    const status = statusFilter(raw.status)
    const scope = optionalScope(raw.scope)
    const kind = optionalKind(raw.kind)
    const tier = optionalTier(raw.tier)
    const role = optionalRole(raw.role)
    const project =
      raw.project === undefined ? undefined : normalizeProjectKey(requiredText(raw.project, 'project', 1024))
    const tags = raw.tags === undefined ? undefined : tagList(raw.tags)
    const query = raw.query === undefined ? '' : requireQuery(raw.query)
    const limit = pageLimit(raw.limit, DEFAULT_LIST_LIMIT)
    const offset = pageOffset(raw.offset)

    const conditions: string[] = []
    const parameters: Array<string | number> = []
    let source = 'FROM memories m'
    if (query !== '') {
      const match = buildFtsMatch(query)
      if (match === null) return { items: [], total: 0, offset, limit }
      source = 'FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid'
      conditions.push('memories_fts MATCH ?')
      parameters.push(match)
      // A text search is recall, so the per-file project index stays out of it.
      // Browsing by kind (`kind: 'project_index'`) still reaches those rows.
      if (kind === undefined) {
        conditions.push('m.kind <> ?')
        parameters.push(PROJECT_INDEX_KIND)
      }
    }
    if (status !== 'all') {
      conditions.push('m.status = ?')
      parameters.push(status)
    }
    if (scope !== undefined) {
      conditions.push('m.scope = ?')
      parameters.push(scope)
    }
    if (kind !== undefined) {
      conditions.push('m.kind = ?')
      parameters.push(kind)
    }
    if (tier !== undefined) {
      conditions.push('m.tier = ?')
      parameters.push(tier)
    }
    if (role !== undefined) {
      conditions.push('m.role = ?')
      parameters.push(role)
    }
    if (project !== undefined) {
      conditions.push('m.project_key = ?')
      parameters.push(project)
    }
    if (tags !== undefined && tags.length > 0) {
      // Match any requested tag. `IN` over json_each keeps every tag
      // parameterized; a LIKE pattern would need JSON escaping for `%`/`_`.
      // The guarded `json_each` input makes a hand-edited or corrupted column
      // sort as "no tags" instead of raising "malformed JSON" and failing the
      // whole page (relying on AND short-circuit order would be fragile).
      conditions.push(
        `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(m.tags) THEN m.tags ELSE '[]' END) AS tag WHERE tag.value IN (${tags
          .map(() => '?')
          .join(', ')}))`,
      )
      parameters.push(...tags)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const totalRow = this.deps.db
      .prepare(`SELECT COUNT(*) AS total ${source}${where}`)
      .get(...parameters) as { total?: number } | undefined
    const total = typeof totalRow?.total === 'number' ? totalRow.total : 0
    const rows = this.deps.db
      .prepare(
        `SELECT m.* ${source}${where} ORDER BY m.updated_at DESC, m.id ASC LIMIT ? OFFSET ?`,
      )
      .all(...parameters, limit, offset) as Record<string, never>[]
    return {
      items: rows.map((row) => listItemOf(toMemoryRow(row))),
      total,
      offset,
      limit,
    }
  }

  /**
   * Full detail view of one memory, including its last hits.
   *
   * @param input `{ id }`.
   * @param signal Caller cancellation.
   * @returns The row plus history; raw vector bytes stay on the Host.
   * @throws {RemoteError} `memory/not-found` for an unknown id.
   */
  async getMemory(input: unknown, signal?: AbortSignal): Promise<MemoryDetail> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const row = getMemoryRow(this.deps.db, id)
    if (row === undefined) throw notFound(id)
    const hits = this.deps.db
      .prepare(
        'SELECT at, kind FROM memory_hits WHERE memory_id = ? ORDER BY at DESC, rowid DESC LIMIT ?',
      )
      .all(id, MAX_RECENT_HITS) as Array<{ at?: unknown; kind?: unknown }>
    return {
      ...listItemOf(row),
      l2: row.l2,
      tags: row.tags,
      category: row.category,
      confidence: row.confidence,
      provenance: row.provenance,
      createdAt: row.createdAt,
      lastInjectedAt: row.lastInjectedAt,
      embeddingSignature: row.embeddingSignature,
      hasVector: row.vector !== null,
      recentHits: hits.map((hit) => ({
        at: typeof hit.at === 'number' ? hit.at : 0,
        kind: typeof hit.kind === 'string' ? hit.kind : '',
      })),
    }
  }

  /**
   * Apply a manual edit from the memory browser.
   *
   * The FTS source text is rebuilt in the same statement, so a renamed memory is
   * immediately searchable. A content change invalidates the stored embedding:
   * the vector and its signature are cleared and `vectorStale` reports it, so
   * the memory is re-embedded on the next dream run instead of being retrieved
   * through text it no longer carries.
   *
   * @param input `{ id, l0?, l1?, l2?, tags?, importance?, kind? }`.
   * @param signal Caller cancellation.
   * @returns The edited id and whether the embedding was invalidated.
   */
  async updateMemory(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; id: string; vectorStale: boolean }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const editable = new Set(['id', 'l0', 'l1', 'l2', 'tags', 'importance', 'kind'])
    for (const key of Object.keys(record)) {
      if (!editable.has(key)) throw invalidInput(key, 'is not an editable field')
    }
    const existing = getMemoryRow(this.deps.db, id)
    if (existing === undefined) throw notFound(id)

    // Track the fields whose value actually changed: the audit row names the
    // real edit (an importance-only update must still report `importance`), and
    // an untouched text field must not invalidate a healthy embedding.
    const changed: string[] = []
    let l0 = existing.l0
    let l1 = existing.l1
    let l2 = existing.l2
    let tags = existing.tags
    let importance = existing.importance
    let kind = existing.kind
    let basis: string | null = null
    let provenance = existing.provenance
    // Stored basis is a column; keep reading it authoritative rather than guessing from provenance.
    const basisRow = this.deps.db.prepare('SELECT basis FROM memories WHERE id = ?').get(id) as { basis?: unknown } | undefined
    basis = typeof basisRow?.basis === 'string' ? basisRow.basis : null
    if (Object.hasOwn(record, 'l0')) {
      l0 = redactSecrets(requiredText(record.l0, 'l0', MAX_L0_CHARS))
      if (l0 !== existing.l0) changed.push('l0')
    }
    if (Object.hasOwn(record, 'l1')) {
      l1 = redactSecrets(requiredText(record.l1, 'l1', MAX_L1_CHARS))
      if (l1 !== existing.l1) changed.push('l1')
    }
    if (Object.hasOwn(record, 'l2')) {
      const requestedKind = typeof record.kind === 'string' ? record.kind : existing.kind
      const targetIsHistory = requestedKind === 'decision' || requestedKind === 'event'
      if (record.l2 !== null && typeof record.l2 !== 'string') {
        throw invalidInput('l2', 'must be a string or null')
      }
      const trimmed = typeof record.l2 === 'string' ? record.l2.trim() : ''
      if (trimmed.length > MAX_L2_CHARS) {
        throw invalidInput('l2', `must be at most ${MAX_L2_CHARS} characters`)
      }
      const nextL2 = trimmed === '' ? null : redactSecrets(trimmed)
      const provenanceRecord = provenance !== null && typeof provenance === 'object' && !Array.isArray(provenance)
        ? provenance as Record<string, unknown> : {}
      if (nextL2 !== existing.l2 && (targetIsHistory || existing.l2 !== null || typeof provenanceRecord.evidenceId === 'string')) {
        throw invalidInput('l2', 'original evidence is immutable')
      }
      l2 = nextL2
      if (l2 !== existing.l2) {
        changed.push('l2')
        if (typeof provenanceRecord.evidenceId !== 'string') {
          const evidenceId = createEvidenceId()
          provenance = {
            ...provenanceRecord,
            evidenceId,
            summaryRevision: 1,
            summaryOf: evidenceId,
            summaryModel: 'ui',
            summaryUpdatedAt: nowMs(),
            summaryPreviousHash: hashMemorySummary({ l0: existing.l0, l1: existing.l1, tags: existing.tags }),
          }
        }
      }
    }
    if (Object.hasOwn(record, 'tags')) {
      tags = tagList(record.tags).map((tag) => redactSecrets(tag))
      if (tags.join('\u0000') !== existing.tags.join('\u0000')) changed.push('tags')
    }
    if (Object.hasOwn(record, 'importance')) {
      const value = record.importance
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw invalidInput('importance', 'must be a number')
      }
      importance = Math.min(1, Math.max(0, value))
      if (importance !== existing.importance) changed.push('importance')
    }
    if (Object.hasOwn(record, 'kind')) {
      const value = record.kind
      if (typeof value !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(value)) {
        throw invalidInput('kind', `must be one of ${MEMORY_KINDS.join(', ')}`)
      }
      if (value !== existing.kind) {
        if (value === 'decision') {
          throw invalidInput('kind', 'a decision may only be created by extraction')
        }
        if (!(UPDATABLE_KINDS as readonly string[]).includes(value)) {
          throw invalidInput('kind', 'machine-managed kinds cannot be set through the UI')
        }
        if (MACHINE_MANAGED_KINDS.has(existing.kind)) {
          throw invalidInput('kind', 'machine-managed kinds cannot be changed through the UI')
        }
        if (existing.kind === 'decision' && value !== 'fact' && value !== 'preference') {
          throw invalidInput('kind', 'a decision may only be reclassified as fact or preference')
        }
        if (existing.pinned && kindFamily(value) !== kindFamily(existing.kind)) {
          throw invalidInput('kind', 'a pinned memory cannot change kind family')
        }
      }
      kind = value
      if (kind !== existing.kind) changed.push('kind')
    }
    if (changed.some((field) => field === 'l0' || field === 'l1')) {
      const previous = provenanceRecord(provenance)
      // Legacy rows have no immutable evidence to revise. Leave them unversioned
      // instead of manufacturing a summary audit trail.
      if (isEvidenceId(previous.evidenceId)) {
        provenance = reviseMemorySummary({
          current: { ...existing, l2, provenance },
          next: { l0, l1, tags },
          summaryModel: 'ui',
          updatedAt: nowMs(),
        }).provenance
      }
    }
    if (changed.length === 0) return { ok: true, id, vectorStale: false }
    const currentEvidence = provenanceRecord(existing.provenance)
    if (
      existing.l2 !== null ||
      typeof currentEvidence.grounding === 'string' ||
      currentEvidence.evidence !== undefined
    ) {
      assertImmutableEvidence(existing, { ...existing, l0, l1, l2, tags, provenance })
    }
    if (kind !== existing.kind && kindFamily(kind) !== kindFamily(existing.kind)) {
      basis = null
      if (provenance !== null && typeof provenance === 'object' && !Array.isArray(provenance)) {
        const { grounding: _grounding, speakerEvidence: _speakerEvidence, speaker: _speaker, ...safe } = provenance as Record<string, unknown>
        provenance = safe
      }
    }
    // `kind` participates in the search text (a project index indexes its body),
    // so it invalidates the embedding like the text fields do.
    const textChanged = changed.some((field) => field !== 'importance')

    const searchText = kind === 'project_index' ? '' : buildSearchText({
      l0,
      l1,
      ...(l2 === null ? {} : { body: l2 }),
      tags,
    })
    const sets = [
      'l0 = ?',
      'l1 = ?',
      'l2 = ?',
      'tags = ?',
      'importance = ?',
      'kind = ?',
      'basis = ?',
      'provenance = ?',
      'search_text = ?',
      'updated_at = ?',
    ]
    const parameters: Array<string | number | null> = [
      l0,
      l1,
      l2,
      JSON.stringify(tags),
      importance,
      kind,
      basis,
      provenance === null ? null : JSON.stringify(provenance),
      searchText,
      nowMs(),
    ]
    if (textChanged) sets.push('vector = NULL', 'embedding_signature = NULL')
    parameters.push(id)
    const db = this.deps.db
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...parameters)
      this.audit({
        actor: 'ui',
        action: 'memory.update',
        memoryId: id,
        detail: { fields: changed, vectorStale: textChanged },
      })
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { ok: true, id, vectorStale: textChanged }
  }

  /**
   * Permanently delete one memory, its hit history and its links.
   *
   * The schema has no foreign-key cascade, so the dependent rows are removed in
   * the same transaction as the memory row (the FTS row follows the `memories`
   * delete trigger). The audit row records how many rows went with it.
   *
   * @param input `{ id }`.
   * @param signal Caller cancellation.
   * @returns `{ ok: true, deleted }`; an already-gone id reports `false`.
   */
  async deleteMemory(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; deleted: boolean }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const result = deleteMemoryWithPolicy(this.deps.db, id, nowMs(), {
      policy: this.uiPolicy(),
      audit: (entry) => this.audit(entry),
    })
    return { ok: true, deleted: result.deleted }
  }

  /**
   * Browse-only text search.
   *
   * This is the UI's quick search: it never records a hit, so browsing for a
   * memory does not promote it. Only active memories participate (the same
   * default as retrieval), `items` is capped by `limit`, and `total` is the
   * number of active matches for the query — not the number returned. An empty
   * or tokenless query returns no items and a zero total.
   *
   * @param input `{ query, limit? }`.
   * @param signal Caller cancellation.
   * @returns The capped matching rows and the full match count.
   */
  async searchMemories(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ items: MemoryListItem[]; total: number }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const query = record.query === undefined ? '' : requireQuery(record.query)
    const limit = pageLimit(record.limit, DEFAULT_LIST_LIMIT)
    const match = buildFtsMatch(query)
    if (match === null) return { items: [], total: 0 }
    const hits = searchFts(this.deps.db, query, { limit, excludeKind: PROJECT_INDEX_KIND })
    if (hits.length === 0) return { items: [], total: 0 }
    const totalRow = this.deps.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? AND m.status = 'active' AND m.kind <> ?`,
      )
      .get(match, PROJECT_INDEX_KIND) as { total?: unknown } | undefined
    const total = typeof totalRow?.total === 'number' ? totalRow.total : 0
    const byId = new Map(loadMemoriesByIds(this.deps.db, hits.map((hit) => hit.id)).map((row) => [row.id, row]))
    const items: MemoryListItem[] = []
    for (const hit of hits) {
      const row = byId.get(hit.id)
      if (row !== undefined) items.push(listItemOf(row))
    }
    return { items, total }
  }

  /**
   * Store, vault and dream aggregates for the settings/browser headers.
   *
   * @param signal Caller cancellation.
   * @returns Counts, on-disk size, vault entry count and the last dream run.
   */
  async stats(signal?: AbortSignal): Promise<MemoryStatsView> {
    throwIfAborted(signal)
    const db = this.deps.db
    const count = (sql: string): number => {
      const row = db.prepare(sql).get() as { total?: unknown } | undefined
      return typeof row?.total === 'number' ? row.total : 0
    }
    const byTier: Record<number, number> = { 1: 0, 2: 0, 3: 0 }
    for (const row of db.prepare('SELECT tier, COUNT(*) AS total FROM memories GROUP BY tier').all() as Array<{
      tier?: unknown
      total?: unknown
    }>) {
      const tier = typeof row.tier === 'number' ? row.tier : 0
      byTier[tier] = typeof row.total === 'number' ? row.total : 0
    }
    const byScope: Record<string, number> = { global: 0, user: 0, project: 0 }
    for (const row of db.prepare('SELECT scope, COUNT(*) AS total FROM memories GROUP BY scope').all() as Array<{
      scope?: unknown
      total?: unknown
    }>) {
      const scope = typeof row.scope === 'string' ? row.scope : ''
      byScope[scope] = typeof row.total === 'number' ? row.total : 0
    }
    const byStatus: Record<string, number> = { active: 0, archived: 0 }
    for (const row of db.prepare('SELECT status, COUNT(*) AS total FROM memories GROUP BY status').all() as Array<{
      status?: unknown
      total?: unknown
    }>) {
      const status = typeof row.status === 'string' ? row.status : ''
      byStatus[status] = typeof row.total === 'number' ? row.total : 0
    }
    const byKind: Record<string, number> = {}
    for (const kind of MEMORY_KINDS) byKind[kind] = 0
    for (const row of db.prepare('SELECT kind, COUNT(*) AS total FROM memories GROUP BY kind').all() as Array<{
      kind?: unknown
      total?: unknown
    }>) {
      const kind = typeof row.kind === 'string' ? row.kind : ''
      byKind[kind] = typeof row.total === 'number' ? row.total : 0
    }
    const pageCount = db.prepare('PRAGMA page_count').get() as { page_count?: unknown } | undefined
    const pageSize = db.prepare('PRAGMA page_size').get() as { page_size?: unknown } | undefined
    const dbBytes =
      (typeof pageCount?.page_count === 'number' ? pageCount.page_count : 0) *
      (typeof pageSize?.page_size === 'number' ? pageSize.page_size : 0)
    let vaultEntries = 0
    try {
      vaultEntries = countVaultEntries(db)
    } catch {
      vaultEntries = 0
    }
    const dream = db
      .prepare(
        'SELECT started_at, trigger, finished_at, errors FROM dream_runs ORDER BY started_at DESC, id DESC LIMIT 1',
      )
      .get() as
      | { started_at?: unknown; trigger?: unknown; finished_at?: unknown; errors?: unknown }
      | undefined
    const lastDream =
      dream === undefined
        ? null
        : {
            at: typeof dream.started_at === 'number' ? dream.started_at : 0,
            trigger: typeof dream.trigger === 'string' ? dream.trigger : '',
            ok: dream.finished_at !== null && dream.finished_at !== undefined && (dream.errors === null || dream.errors === undefined),
          }
    return {
      total: count('SELECT COUNT(*) AS total FROM memories'),
      byTier,
      byScope,
      byStatus,
      byKind,
      pinned: count('SELECT COUNT(*) AS total FROM memories WHERE pinned = 1'),
      dbBytes,
      vaultEntries,
      lastDream,
    }
  }

  /**
   * Run one statement block inside `BEGIN IMMEDIATE`, rolling back on failure.
   *
   * @param body Work to run; may throw to abort the transaction.
   * @returns Whatever `body` returned.
   */
  private inTransaction<T>(body: () => T): T {
    const db = this.deps.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = body()
      db.exec('COMMIT')
      return value
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The original failure is the one to report.
      }
      throw error
    }
  }

  /** Public vault state, falling back to the injected probe. */
  private sessionStatus(): VaultStatusView {
    try {
      if (this.deps.vaultSession !== undefined) return this.deps.vaultSession.status()
      return this.deps.vaultStatus()
    } catch {
      // A status read is observability, not a mutation: an unavailable probe
      // must not take the whole page down.
      return { enabled: false, initialized: false, unlocked: false }
    }
  }

  /** Vault entries in the store, or `null` when the count cannot be read. */
  private vaultEntryCount(): number | null {
    try {
      return countVaultEntries(this.deps.db)
    } catch {
      return null
    }
  }

  /**
   * Vault session state plus the store-derived facts the Vault page needs.
   *
   * An unreadable entry count is treated as "may hold entries": the caller must
   * never offer initialization (and the page must never show the Create form)
   * when the absence of ciphertext rows cannot be proven.
   */
  private vaultState(): VaultStateView {
    const status = this.sessionStatus()
    const count = this.vaultEntryCount()
    return {
      ...status,
      entryCount: count ?? 0,
      lostKeyfile: status.initialized !== true && (count === null || count > 0),
    }
  }

  /** The unlocked session, or the stable failure the caller should report. */
  private requireVault(): VaultSession {
    const status = this.sessionStatus()
    if (!status.enabled) {
      throw new RemoteError('vault-disabled', 'the vault is disabled in the plugin configuration', {})
    }
    const session = this.deps.vaultSession
    if (session === undefined) {
      throw new RemoteError('vault-protector-failed', 'the vault session is unavailable', {})
    }
    if (!session.isUnlocked()) throw new RemoteError('vault-locked', 'the vault is locked', {})
    return session
  }

  /**
   * Adapt the UI vault session to the runtime shape import/export expects.
   *
   * The session is the same object `vault_*` and automatic capture use, so a
   * backup export sees the same unlocked key a `vault_add` would. No key material
   * is copied here.
   */
  private backupSeams(): ExportSeams {
    const scrypt = this.deps.scrypt === undefined ? {} : { scrypt: this.deps.scrypt }
    // The real runtime is authoritative: its fingerprint comes from the vault
    // master key, exactly like every other vault_* path.
    if (this.deps.vaultRuntime !== undefined) {
      return { vault: this.deps.vaultRuntime, ...scrypt }
    }
    const session = this.deps.vaultSession
    const fingerprint =
      typeof session?.fingerprint === 'function' ? session.fingerprint.bind(session) : undefined
    const runtime: VaultRuntime | undefined =
      session === undefined
        ? undefined
        : {
            cfg: { maxEntryBytes: this.deps.config.vault.maxEntryBytes ?? 65536 },
            dataDir: resolveDataDir(this.deps.config.dataDir),
            isUnlocked: () => session.isUnlocked(),
            lock: () => session.lock(),
            sealEntry: (secret: string, aad: Buffer) => session.sealEntry(secret, aad),
            openEntry: (blob, aad) => session.openEntry(blob, aad),
            // Report the session's own value, or no value at all. An empty
            // string would become a shared identity and make two different
            // secrets look like the same one.
            ...(fingerprint === undefined
              ? {}
              : { fingerprint: (secret: string) => fingerprint(secret) ?? null }),
          }
    return {
      ...(runtime === undefined ? {} : { vault: runtime }),
      ...scrypt,
    }
  }

  /** Map one import/export failure to the stable Remote code the UI renders. */
  private backupFailure(error: unknown): RemoteError {
    if (error instanceof ExportError) {
      switch (error.code) {
        case 'vault-locked':
          return new RemoteError('vault-locked', 'the vault is locked', {})
        case 'vault-passphrase-required':
          return invalidInput('passphrase', 'is required to export vault secrets')
        case 'invalid-passphrase':
          return invalidInput('passphrase', 'must not be empty')
        case 'wrong-passphrase':
          return invalidInput('passphrase', 'does not open this document')
        case 'unsupported-version':
          return invalidInput('text', 'was written by an unsupported export version')
        case 'corrupt-payload':
        case 'invalid-document':
          return invalidInput('text', 'is not a valid dsh-memory-pro export')
      }
    }
    if (error instanceof VaultError) return vaultFailure(error)
    throw error
  }

  /** One role column of the board. */
  private roleColumn(role: string, perRole: number): RoleBoardItem[] {
    const rows = this.deps.db
      .prepare(
        `SELECT id, l0, scope, kind, importance, last_hit_at, updated_at, pinned, pin_mode
           FROM memories
          WHERE status = 'active' AND role = ? AND kind <> ?
          ORDER BY updated_at DESC, id ASC
          LIMIT ?`,
      )
      .all(role, PROJECT_INDEX_KIND, perRole) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id ?? ''),
      l0: String(row.l0 ?? ''),
      scope: String(row.scope ?? ''),
      kind: String(row.kind ?? ''),
      importance: finiteNumber(row.importance, 0),
      lastHitAt: nullableNumber(row.last_hit_at),
      updatedAt: finiteNumber(row.updated_at, 0),
      pinned: finiteNumber(row.pinned, 0) === 1,
      pinMode: row.pin_mode === 'permanent' || row.pin_mode === 'decaying' ? row.pin_mode : null,
    }))
  }

  /** Newest role transitions recorded by the A0 lifecycle pass. */
  private roleChanges(): RoleBoardChange[] {
    const actionPlaceholders = ROLE_CHANGE_ACTIONS.map(() => '?').join(', ')
    const rolePlaceholders = ROLE_BOARD_COLUMNS.map(() => '?').join(', ')
    // `json_valid` first: a hand-edited audit row must not turn the board into
    // a SQLite "malformed JSON" failure. The role-string filter is what keeps
    // the legacy numeric tier transitions off the board.
    const rows = this.deps.db
      .prepare(
        `SELECT a.at AS at, a.detail AS detail, a.memory_id AS memory_id, m.l0 AS l0
           FROM audit_log a
           LEFT JOIN memories m ON m.id = a.memory_id
          WHERE a.action IN (${actionPlaceholders})
            AND json_valid(a.detail)
            AND json_extract(a.detail, '$.from') IN (${rolePlaceholders})
            AND json_extract(a.detail, '$.to') IN (${rolePlaceholders})
          ORDER BY a.id DESC
          LIMIT ?`,
      )
      .all(
        ...ROLE_CHANGE_ACTIONS,
        ...ROLE_BOARD_COLUMNS,
        ...ROLE_BOARD_COLUMNS,
        RECENT_ROLE_CHANGES,
      ) as Array<Record<string, unknown>>
    return rows.map((row) => {
      const detail = jsonRecordOf(row.detail) ?? {}
      return {
        id: String(row.memory_id ?? ''),
        l0: String(row.l0 ?? ''),
        from: String(detail.from ?? ''),
        to: String(detail.to ?? ''),
        reason: typeof detail.reason === 'string' ? detail.reason : '',
        at: finiteNumber(row.at, 0),
      }
    })
  }

  /**
   * Four-column role board with counts and the recent role-transition trail.
   *
   * Columns hold active memories only (archived rows are counted, not listed)
   * and leave the project index out: hundreds of per-file index rows would
   * otherwise drown the real memories. `perRole` is clamped to 5..50 so one
   * column can never flood the page. `recentChanges` lists audited role
   * transitions only, never the legacy numeric tier moves.
   *
   * @param input `{ perRole? }`.
   * @param signal Caller cancellation.
   * @returns Counts per role, the four columns and the newest role changes.
   */
  async roleBoard(input: unknown, signal?: AbortSignal): Promise<RoleBoardView> {
    throwIfAborted(signal)
    const raw = input === undefined ? {} : recordOf(input, 'input')
    const perRole = perRolePage(raw.perRole)
    const counts: RoleBoardView['counts'] = {
      core: 0,
      project: 0,
      broad: 0,
      thread: 0,
      archived: 0,
    }
    for (const row of this.deps.db
      .prepare(
        `SELECT role, COUNT(*) AS total
           FROM memories
          WHERE status = 'active' AND kind <> ?
          GROUP BY role`,
      )
      .all(PROJECT_INDEX_KIND) as Array<Record<string, unknown>>) {
      const total = finiteNumber(row.total, 0)
      const role = String(row.role ?? '')
      if (role === 'core' || role === 'project' || role === 'broad' || role === 'thread') {
        counts[role] += total
      }
    }
    const archived = this.deps.db
      .prepare("SELECT COUNT(*) AS total FROM memories WHERE status = 'archived'")
      .get() as { total?: unknown } | undefined
    counts.archived = finiteNumber(archived?.total, 0)
    // The project index's `pinned = 1` is the dream exemption, not a user pin;
    // counting it would report hundreds of pins the user never made.
    const pinned = this.deps.db
      .prepare('SELECT COUNT(*) AS total FROM memories WHERE pinned = 1 AND kind <> ?')
      .get(PROJECT_INDEX_KIND) as { total?: unknown } | undefined
    return {
      counts,
      columns: {
        core: this.roleColumn('core', perRole),
        project: this.roleColumn('project', perRole),
        broad: this.roleColumn('broad', perRole),
        thread: this.roleColumn('thread', perRole),
      },
      pinnedCount: finiteNumber(pinned?.total, 0),
      recentChanges: this.roleChanges(),
    }
  }

  /**
   * Pin or unpin one memory (`tiers.pinMemory` semantics).
   *
   * A pin forces L1, restores an archived row to `active` and accepts an
   * optional lifetime (`mode`, `untilDays`); an unpin clears the flag and
   * lifetime, keeping the manual tier until the next dream evaluation. Pin
   * lifetime arguments are ignored by an unpin but still validated when given.
   * An archived project-scoped row is brought back through {@link restore},
   * which grants no pin.
   *
   * @param input `{ id, pinned, mode?, untilDays? }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, pinned }`; an unknown id reports `memory/not-found` and an
   *   existing but unpinnable id reports `memory/invalid-input`. Unpinning a row
   *   that is not pinned is a no-op success.
   */
  async pin(input: unknown, signal?: AbortSignal): Promise<{ ok: boolean; pinned: boolean }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    if (typeof record.pinned !== 'boolean') {
      throw invalidInput('pinned', 'must be a boolean')
    }
    const opts: PinOptions = {}
    if (record.mode !== undefined) {
      if (record.mode !== 'permanent' && record.mode !== 'decaying') {
        throw invalidInput('mode', "must be 'permanent' or 'decaying'")
      }
      opts.mode = record.mode
    }
    if (record.untilDays !== undefined) {
      const value = record.untilDays
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw invalidInput('untilDays', 'must be a positive integer')
      }
      opts.untilDays = value
    }
    const pinned = record.pinned
    const applied = this.inTransaction(() => {
      if (!pinned) {
        if (unpinMemory(this.deps.db, id, nowMs())) return true
        const row = this.deps.db.prepare('SELECT kind FROM memories WHERE id = ?').get(id)
        if (row === undefined) return false
        const reason = unpinRefusalReason(row.kind)
        if (reason !== null) throw invalidInput('id', reason)
        // Already unpinned: the requested state holds, so an unpin is a no-op
        // success. Releasing a broad row's role would undo a lifecycle demotion.
        return true
      }
      if (pinMemory(this.deps.db, id, nowMs(), opts)) return true
      // The row may exist but be unpinnable (project scope or a project index).
      // Reporting "not found" would make the UI render an existing memory as
      // deleted; name the real reason instead. Reading inside the transaction
      // keeps the existence check consistent with the failed attempt.
      const row = this.deps.db.prepare('SELECT scope, kind FROM memories WHERE id = ?').get(id)
      if (row === undefined) return false
      const reason = pinRefusalReason(row.scope, row.kind)
      throw invalidInput('id', reason ?? 'the memory cannot be pinned')
    })
    if (!applied) throw notFound(id)
    return { ok: true, pinned }
  }

  /**
   * Restore one archived memory without pinning it.
   *
   * This is the unarchive path for every row that may not carry a pin: it
   * clears the archive (`status`, `pool`, `cold_since`), derives the retrieval
   * role from the project key and keeps the manual tier. No pin flag or
   * lifetime is written, so a project-scoped memory — found by project key, not
   * injected every turn — comes back without entering the core budget.
   *
   * @param input `{ id }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, restored }`; an unknown id reports `memory/not-found` and an
   *   existing but unrestorable id reports `memory/invalid-input` (an active
   *   row, a project index row or a thread digest).
   */
  async restore(input: unknown, signal?: AbortSignal): Promise<{ ok: boolean; restored: boolean }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const applied = this.inTransaction(() => {
      if (restoreMemory(this.deps.db, id, nowMs())) return true
      // A row that exists but cannot be restored names its real reason instead
      // of reporting "not found", which the UI would render as deleted.
      const row = this.deps.db.prepare('SELECT status, kind FROM memories WHERE id = ?').get(id)
      if (row === undefined) return false
      const reason = restoreRefusalReason(row.kind)
      if (reason !== null) throw invalidInput('id', reason)
      throw invalidInput('id', `the memory is not archived (status: ${String(row.status ?? '')})`)
    })
    if (!applied) throw notFound(id)
    return { ok: true, restored: true }
  }

  /**
   * Public vault state plus the entry count and the lost-keyfile flag (no key
   * material, no secret).
   *
   * @param signal Caller cancellation.
   * @returns Status flags, protector kind, entry count and whether the key file
   * is missing while entries still exist.
   */
  async vaultStatus(signal?: AbortSignal): Promise<VaultStateView> {
    throwIfAborted(signal)
    return this.vaultState()
  }

  /**
   * Unlock the vault, initializing an empty one on its first use.
   *
   * The passphrase is used only for the keyguard call: it is not trimmed, not
   * logged and not returned. A vault that holds entries but lost its key file is
   * refused as `vault-not-initialized` rather than silently re-initialized.
   *
   * @param input `{ passphrase }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, initialized, protectorKind? }`.
   */
  async vaultUnlock(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; initialized: boolean; protectorKind?: 'dpapi' | 'passphrase' | 'memory' }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const passphrase = requiredPassphrase(record.passphrase)
    const session = this.deps.vaultSession
    const before = this.sessionStatus()
    if (!before.enabled) {
      throw new RemoteError('vault-disabled', 'the vault is disabled in the plugin configuration', {})
    }
    if (session === undefined) {
      throw new RemoteError('vault-protector-failed', 'the vault session is unavailable', {})
    }
    const firstRun = before.initialized !== true
    if (firstRun) {
      const entries = this.vaultEntryCount()
      // Fail closed: a count failure is indistinguishable from "the key file is
      // gone and ciphertext rows remain", and initializing in that state would
      // permanently make every stored secret undecryptable.
      if (entries === null || entries > 0) {
        const failure = new RemoteError(
          'vault-not-initialized',
          'the vault key file is missing but the vault may still hold entries; restore the key file',
          {},
        )
        this.audit({
          actor: 'ui',
          action: 'vault_unlock',
          detail: { ok: false, error: failure.code },
        })
        throw failure
      }
    }
    try {
      if (firstRun) await session.initialize(passphrase)
      else await session.unlock(passphrase)
    } catch (error) {
      const failure = vaultFailure(error)
      this.audit({
        actor: 'ui',
        action: 'vault_unlock',
        detail: { ok: false, error: failure.code },
      })
      throw failure
    }
    const after = this.sessionStatus()
    this.audit({
      actor: 'ui',
      action: 'vault_unlock',
      detail: { ok: true, initialized: after.initialized === true },
    })
    return {
      ok: true,
      initialized: after.initialized === true,
      ...(after.protectorKind === undefined ? {} : { protectorKind: after.protectorKind }),
    }
  }

  /**
   * Drop the in-memory vault key.
   *
   * @param signal Caller cancellation.
   * @returns `{ ok: true }` whether or not the vault was unlocked.
   */
  async vaultLock(signal?: AbortSignal): Promise<{ ok: boolean }> {
    throwIfAborted(signal)
    const session = this.deps.vaultSession
    if (session !== undefined) {
      try {
        session.lock()
      } catch (error) {
        throw vaultFailure(error)
      }
      this.audit({ actor: 'ui', action: 'vault_lock', detail: { ok: true } })
    }
    return { ok: true }
  }

  /**
   * List entry metadata. Ciphertext, nonce, tag and fingerprint never leave.
   *
   * @param signal Caller cancellation.
   * @returns Whether the vault is unlocked plus the metadata rows.
   */
  async vaultList(signal?: AbortSignal): Promise<{ unlocked: boolean; items: VaultListItem[] }> {
    throwIfAborted(signal)
    const status = this.sessionStatus()
    const items = listVaultEntries(this.deps.db).map((row) => ({
      id: row.id,
      name: row.name,
      auto: row.auto,
      allowlist: [...row.allowlist],
      commandAllowlist: row.commandAllowlist.map((grant) => ({
        program: grant.program,
        ...(grant.argsPrefix === undefined ? {} : { argsPrefix: [...grant.argsPrefix] }),
      })),
      sealKind: row.sealKind,
      pending:
        row.auto && row.allowlist.length === 0 && row.commandAllowlist.length === 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastUsedAt: row.lastUsedAt,
      uses: row.uses,
    }))
    return { unlocked: status.unlocked === true, items }
  }

  /**
   * Seal one new entry under the vault master key.
   *
   * @param input `{ label, secret }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, id, placeholder }`; the secret is never echoed.
   */
  async vaultAdd(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; id: string; placeholder: string }> {
    throwIfAborted(signal)
    const session = this.requireVault()
    const record = recordOf(input, 'input')
    const label = auditLabel(requiredText(record.label, 'label', MAX_VAULT_LABEL_CHARS))
    if (typeof record.secret !== 'string' || record.secret.trim() === '') {
      throw invalidInput('secret', 'must be a non-empty string')
    }
    const secret = record.secret
    const maxBytes = this.deps.config.vault.maxEntryBytes ?? 65536
    try {
      assertEntrySize(secret, maxBytes)
    } catch (error) {
      throw invalidInput('secret', error instanceof Error ? error.message : 'is too large')
    }
    const at = nowMs()
    const db = this.deps.db
    let fingerprint: string | null = null
    try {
      fingerprint =
        typeof session.fingerprint === 'function' ? session.fingerprint(secret) : null
    } catch (error) {
      throw vaultFailure(error)
    }
    // The row and its audit entry commit together: a crash between them must
    // not leave a stored secret with no trail (or an audit row with no row).
    try {
      return this.inTransaction(() => {
        if (fingerprint !== null) {
          const existing = findByFingerprint(db, fingerprint)
          if (existing !== null) {
            touchVaultEntry(db, existing.id, at)
            this.audit({
              actor: 'ui',
              action: 'vault_add',
              memoryId: existing.id,
              detail: { id: existing.id, label, deduplicated: true },
            })
            return { ok: true, id: existing.id, placeholder: makePlaceholder(existing.id) }
          }
        }
        const id = newVaultId()
        const blob = session.sealEntry(secret, vaultEntryAad(id))
        addVaultEntry(db, {
          id,
          name: label,
          ciphertext: blob.ciphertext,
          nonce: blob.nonce,
          tag: blob.tag,
          allowlist: [],
          auto: false,
          fingerprint,
          meta: { source: 'ui' },
          createdAt: at,
          updatedAt: at,
        })
        this.audit({
          actor: 'ui',
          action: 'vault_add',
          memoryId: id,
          detail: { id, label, deduplicated: false },
        })
        return { ok: true, id, placeholder: makePlaceholder(id) }
      })
    } catch (error) {
      throw vaultFailure(error)
    }
  }

  /**
   * Re-encrypt one entry with a fresh nonce; the secret and id stay the same.
   *
   * @param input `{ id }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, id }`.
   */
  async vaultRotate(input: unknown, signal?: AbortSignal): Promise<{ ok: boolean; id: string }> {
    throwIfAborted(signal)
    const session = this.requireVault()
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const row = getVaultEntry(this.deps.db, id)
    if (row === null) {
      throw new RemoteError('vault-not-found', `vault entry ${id} does not exist`, {})
    }
    try {
      // A write-key sealed entry needs the derived private key, which only the
      // full runtime exposes; the session adapter remains the fallback for
      // tests and UI-only hosts.
      const secret =
        this.deps.vaultRuntime !== undefined
          ? openEntryForRow(this.deps.vaultRuntime, row)
          : session.openEntry(
              { ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag },
              vaultEntryAad(id),
            )
      const blob = session.sealEntry(secret, vaultEntryAad(id))
      updateVaultEntry(this.deps.db, id, {
        ciphertext: blob.ciphertext,
        nonce: blob.nonce,
        tag: blob.tag,
        // A rotate always re-seals under the master key.
        sealKind: 'mk',
        epk: null,
        updatedAt: nowMs(),
      })
    } catch (error) {
      throw vaultFailure(error)
    }
    this.audit({ actor: 'ui', action: 'vault_rotate', memoryId: id, detail: { id } })
    return { ok: true, id }
  }

  /**
   * Replace the host allowlist of one entry as the user (R17b).
   *
   * This is a user-authorized Remote action, never a model tool: a
   * model-created entry starts with `[]`, which refuses every host until the
   * user fills the list from this page. Hosts are parsed as HTTPS authorities,
   * lowercased, deduplicated and capped at {@link MAX_ALLOWLIST_HOSTS}; an
   * invalid list is a validation failure rather than a silent truncation. The
   * old and new counts are audited (never the values' secrets, which they are
   * not). Editing metadata does not require an unlocked vault.
   *
   * @param input `{ id, hosts }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, id, allowlist }` with the normalized host list.
   */
  async vaultSetAllowlist(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; id: string; allowlist: string[] }> {
    throwIfAborted(signal)
    if (!this.sessionStatus().enabled) {
      throw new RemoteError('vault-disabled', 'the vault is disabled in the plugin configuration', {})
    }
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const hosts = allowlistHosts(record.hosts)
    return this.inTransaction(() => {
      const row = getVaultEntry(this.deps.db, id)
      if (row === null) {
        throw new RemoteError('vault-not-found', `vault entry ${id} does not exist`, {})
      }
      if (!setVaultAllowlist(this.deps.db, id, hosts)) {
        throw new RemoteError('vault-not-found', `vault entry ${id} does not exist`, {})
      }
      this.audit({
        actor: 'ui',
        action: 'vault_allowlist',
        memoryId: id,
        detail: { id, before: row.allowlist.length, after: hosts.length },
      })
      return { ok: true, id, allowlist: hosts }
    })
  }

  /**
   * Replace the program grants of one entry as the user (v0.8.1, design §4.2).
   *
   * Only the Vault page reaches this method; no model tool writes grants. The
   * executor re-checks the stored grants on every call, so a revoked program
   * stops working immediately even for an already-unlocked vault. Editing
   * metadata does not require an unlocked vault.
   *
   * @param input `{ id, commandAllowlist }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, id, commandAllowlist }` with the normalized grants.
   */
  async vaultSetCommandAllowlist(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; id: string; commandAllowlist: VaultCommandGrant[] }> {
    throwIfAborted(signal)
    if (!this.sessionStatus().enabled) {
      throw new RemoteError('vault-disabled', 'the vault is disabled in the plugin configuration', {})
    }
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const grants = commandGrantsOf(record.commandAllowlist)
    return this.inTransaction(() => {
      const row = getVaultEntry(this.deps.db, id)
      if (row === null) {
        throw new RemoteError('vault-not-found', `vault entry ${id} does not exist`, {})
      }
      if (!setVaultCommandAllowlist(this.deps.db, id, grants)) {
        throw new RemoteError('vault-not-found', `vault entry ${id} does not exist`, {})
      }
      this.audit({
        actor: 'ui',
        action: 'vault_command_allowlist',
        memoryId: id,
        detail: { id, before: row.commandAllowlist.length, after: grants.length },
      })
      return { ok: true, id, commandAllowlist: grants }
    })
  }

  /**
   * Delete one entry as the user (the model-callable path is approval-gated).
   *
   * @param input `{ id }`.
   * @param signal Caller cancellation.
   * @returns `{ ok, id, deleted }`; an already-gone id reports `deleted: false`.
   */
  async vaultRemove(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; id: string; deleted: boolean }> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    const id = requiredId(record.id)
    const result = removeVaultEntry({ db: this.deps.db }, id)
    return { ok: true, id: result.id, deleted: result.deleted }
  }

  /**
   * Recent `vault_*` audit rows with redacted, bounded details.
   *
   * @param input `{ limit? }`.
   * @param signal Caller cancellation.
   * @returns The newest rows, each with action, time and sanitized detail.
   */
  async vaultAudit(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ items: VaultAuditItem[] }> {
    throwIfAborted(signal)
    const raw = input === undefined ? {} : recordOf(input, 'input')
    const limit = pageLimit(raw.limit, DEFAULT_HISTORY_LIMIT)
    const rows = this.deps.db
      .prepare(
        `SELECT at, action, detail FROM audit_log
          WHERE action GLOB 'vault_*'
          ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>
    const items = rows.map((row) => {
      const parsed = jsonRecordOf(row.detail)
      return {
        action: String(row.action ?? ''),
        at: finiteNumber(row.at, 0),
        detail: parsed === null ? sanitizeDetail(row.detail ?? null) : sanitizeDetail(parsed),
      }
    })
    return { items }
  }

  /**
   * Export the store as one downloadable backup document (Task 18).
   *
   * The document carries memory text, which is the point of a backup, so the
   * page must treat the returned text as user data: it is shown to the user for
   * download, never in a model context. A vault entry's secret is included only
   * with `includeVault: true`, a passphrase and an unlocked vault, and even then
   * only inside the passphrase-encrypted `vault.secretsCipher` blob produced by
   * `exportVault`. Metadata (labels, allowlists, timestamps) is always included.
   *
   * @param input `{ passphrase?, includeVault? }`.
   * @param signal Caller cancellation.
   * @returns The document text and counts; never a plaintext secret.
   * @throws {RemoteError} `memory/invalid-input` for an empty passphrase or a non-boolean
   *   `includeVault`; `vault-locked`, `vault-disabled` or `vault-protector-failed` for a secrets
   *   export that cannot read the vault. Other export failures are mapped to `memory/invalid-input`.
   */
  async exportBackup(input: unknown, signal?: AbortSignal): Promise<BackupExportResult> {
    throwIfAborted(signal)
    const record = input === undefined ? {} : recordOf(input, 'input')
    const passphrase =
      record.passphrase === undefined ? undefined : requiredPassphrase(record.passphrase)
    const includeVault = record.includeVault
    if (includeVault !== undefined && typeof includeVault !== 'boolean') {
      throw invalidInput('includeVault', 'must be a boolean')
    }
    if (includeVault === true) this.requireVault()
    let exported
    try {
      exported = await exportJson(
        this.deps.db,
        {
          ...(passphrase === undefined ? {} : { passphrase }),
          ...(includeVault === undefined ? {} : { includeVault }),
        },
        this.backupSeams(),
      )
    } catch (error) {
      throw this.backupFailure(error)
    }
    this.audit({
      actor: 'ui',
      action: 'memory_export',
      detail: {
        memories: exported.memories,
        links: exported.links,
        vaultEntries: exported.vaultEntries,
        encrypted: exported.encrypted,
        includeVault: includeVault === true,
      },
    })
    return {
      ok: true,
      text: exported.text,
      bytes: exported.bytes,
      counts: {
        memories: exported.memories,
        links: exported.links,
        vaultEntries: exported.vaultEntries,
      },
      encrypted: exported.encrypted,
      warnings: exported.warnings,
    }
  }

  /**
   * Restore a backup produced by {@link exportBackup} (Task 18).
   *
   * The document is validated before anything is written. `merge` upserts by id
   * and leaves unrelated local rows alone; `replace` clears memories, links and
   * hits but never the vault table. A `secretsCipher` is imported through
   * `importVault` **after** the memory transaction commits, so a locked vault or
   * a wrong secrets passphrase returns a partial result with a `warnings`
   * entry; importing a backup that carries no vault secrets works while the
   * vault is locked.
   *
   * @param input `{ text, passphrase?, strategy? }`.
   * @param signal Caller cancellation.
   * @returns How many memories, links and vault entries changed, plus warnings.
   * @throws {RemoteError} `memory/invalid-input` for missing text, an empty
   *   passphrase, an invalid strategy or a document that cannot be validated.
   *   Vault-half failures are reported in `warnings`, never thrown.
   */
  async importBackup(input: unknown, signal?: AbortSignal): Promise<BackupImportResult> {
    throwIfAborted(signal)
    const record = recordOf(input, 'input')
    if (typeof record.text !== 'string' || record.text === '') {
      throw invalidInput('text', 'must be a non-empty string')
    }
    const passphrase =
      record.passphrase === undefined ? undefined : requiredPassphrase(record.passphrase)
    const strategyValue = record.strategy === undefined ? 'merge' : record.strategy
    if (strategyValue !== 'merge' && strategyValue !== 'replace') {
      throw invalidInput('strategy', 'must be merge or replace')
    }
    let imported: ImportResult
    try {
      imported = await importJson(
        this.deps.db,
        record.text,
        {
          strategy: strategyValue,
          redactSecrets: true,
          ...(passphrase === undefined ? {} : { passphrase }),
        },
        this.backupSeams(),
      )
    } catch (error) {
      throw this.backupFailure(error)
    }
    this.audit({
      actor: 'ui',
      action: 'memory_import',
      detail: {
        strategy: strategyValue,
        imported: imported.imported,
        updated: imported.updated,
        skipped: imported.skipped,
        links: imported.links,
        vaultImported: imported.vaultImported,
      },
    })
    return { ok: true, ...imported }
  }

  /**
   * Run the mechanical/semantic dream now from the UI.
   *
   * Failures are reported in-band (`busy`, `error`) because a busy scheduler or
   * a disabled schedule is a normal UI state, not an exceptional one.
   *
   * `trigger` is audit metadata only: it labels the `dream.run` audit row and
   * never changes what the run does (the scheduler's own schedule decides the
   * real trigger). Callers may pass `manual`, `daily` or `idle`.
   *
   * @param input `{ trigger? }`; the trigger labels the audit row.
   * @param signal Caller cancellation.
   * @returns `{ ok, runId?, stats? }` or a busy/error result.
   */
  async dreamRun(input: unknown, signal?: AbortSignal): Promise<DreamRunResult> {
    throwIfAborted(signal)
    const raw = input === undefined ? {} : recordOf(input, 'input')
    const trigger = dreamTrigger(raw.trigger)
    if (this.deps.config.dream.enabled === false) {
      return { ok: false, error: 'dream-disabled' }
    }
    const scheduler = this.deps.scheduler
    if (scheduler === undefined) return { ok: false, error: 'dream-unavailable' }
    if (scheduler.isRunning()) return { ok: false, busy: true }
    let stats: DreamStats | null
    try {
      stats = await scheduler.runNow()
    } catch {
      stats = null
    }
    if (stats === null) {
      this.audit({ actor: 'ui', action: 'dream.run', detail: { trigger, ok: false } })
      return { ok: false, error: 'dream-failed' }
    }
    const runRow = this.deps.db
      .prepare('SELECT id FROM dream_runs WHERE started_at = ? ORDER BY id DESC LIMIT 1')
      .get(stats.ranAt) as { id?: unknown } | undefined
    const runId = typeof runRow?.id === 'number' ? runRow.id : undefined
    this.audit({
      actor: 'ui',
      action: 'dream.run',
      detail: {
        trigger,
        ok: true,
        tierChanges: stats.tierChanges,
        forgotten: stats.forgotten,
        hitsPruned: stats.hitsPruned,
      },
    })
    return {
      ok: true,
      ...(runId === undefined ? {} : { runId }),
      stats: boundedDreamStats(stats),
    }
  }

  /**
   * The newest stored dream runs with a bounded stats summary.
   *
   * @param input `{ limit? }`.
   * @param signal Caller cancellation.
   * @returns Newest runs first.
   */
  async dreamHistory(input: unknown, signal?: AbortSignal): Promise<{ items: DreamRunView[] }> {
    throwIfAborted(signal)
    const raw = input === undefined ? {} : recordOf(input, 'input')
    const limit = pageLimit(raw.limit, DEFAULT_HISTORY_LIMIT)
    const rows = this.deps.db
      .prepare(
        `SELECT id, started_at, finished_at, trigger, stats, errors
           FROM dream_runs
          ORDER BY id DESC
          LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>
    return { items: rows.map((row) => dreamRunViewOf(row)) }
  }

  /**
   * Store, vault and provider health summary for the dream/health page.
   *
   * Besides sizes and counts, the response carries the derived warning list
   * (vault degradation/lost key file, unconfigured providers, last failed dream,
   * oversized database/WAL) and the newest hits on active memories. Neither
   * list contains memory body text or any vault secret.
   *
   * @param signal Caller cancellation.
   * @returns Sizes, counts, vault state, last run, provider configuration,
   * alerts and recent hits.
   */
  async health(signal?: AbortSignal): Promise<MemoryHealthView> {
    throwIfAborted(signal)
    const db = this.deps.db
    const config = this.deps.config
    const count = (sql: string): number => {
      const row = db.prepare(sql).get() as { total?: unknown } | undefined
      return finiteNumber(row?.total, 0)
    }
    const byTier: Record<number, number> = { 1: 0, 2: 0, 3: 0 }
    for (const row of db.prepare('SELECT tier, COUNT(*) AS total FROM memories GROUP BY tier').all() as Array<Record<string, unknown>>) {
      byTier[finiteNumber(row.tier, 0)] = finiteNumber(row.total, 0)
    }
    const byStatus: Record<string, number> = { active: 0, archived: 0 }
    for (const row of db.prepare('SELECT status, COUNT(*) AS total FROM memories GROUP BY status').all() as Array<Record<string, unknown>>) {
      byStatus[String(row.status ?? '')] = finiteNumber(row.total, 0)
    }
    const pageCount = db.prepare('PRAGMA page_count').get() as { page_count?: unknown } | undefined
    const pageSize = db.prepare('PRAGMA page_size').get() as { page_size?: unknown } | undefined
    const dbBytes = finiteNumber(pageCount?.page_count, 0) * finiteNumber(pageSize?.page_size, 0)
    let walBytes = 0
    try {
      walBytes = statSync(join(resolveDataDir(config.dataDir), `${DB_FILE_NAME}-wal`)).size
    } catch {
      walBytes = 0
    }
    const vault = this.vaultState()
    const dreamRow = db
      .prepare(
        'SELECT started_at, finished_at, trigger, errors FROM dream_runs ORDER BY id DESC LIMIT 1',
      )
      .get() as Record<string, unknown> | undefined
    let lastRun: MemoryHealthView['dream']['lastRun'] = null
    let lastRunFailed = false
    if (dreamRow !== undefined) {
      const startedAt = nullableNumber(dreamRow.started_at)
      const finishedAt = nullableNumber(dreamRow.finished_at)
      const errors = dreamRow.errors
      const ok = finishedAt !== null && (errors === null || errors === undefined)
      lastRunFailed = finishedAt !== null && !ok
      lastRun = {
        at: startedAt ?? 0,
        trigger: String(dreamRow.trigger ?? ''),
        ok,
        durationMs:
          startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null,
      }
    }
    const providers: MemoryHealthView['providers'] = {
      embedding: {
        configured:
          config.embedding.enabled === true &&
          config.embedding.baseURL.trim() !== '' &&
          config.embedding.model.trim() !== '',
      },
      rerank: {
        configured:
          config.rerank.enabled === true &&
          config.rerank.baseURL.trim() !== '' &&
          (config.rerank.protocol === 'tei' || config.rerank.model.trim() !== ''),
      },
      extraction: {
        configured:
          config.extraction.enabled === true &&
          (config.extraction.model.trim() === 'session' ||
            (config.extraction.provider.trim() !== '' &&
              config.extraction.model.trim() !== '')),
      },
    }
    const healthNow = nowMs()
    const extractEmptyRow = db
      .prepare("SELECT COUNT(*) AS total FROM audit_log WHERE action = 'extract-empty' AND at >= ? AND at <= ?")
      .get(healthNow - HEALTH_EXTRACT_EMPTY_WINDOW_MS, healthNow) as { total?: unknown } | undefined
    const extractEmptyRecent = finiteNumber(extractEmptyRow?.total, 0)
    const alerts: MemoryHealthAlert[] = []
    if (vault.degradation !== undefined) {
      alerts.push({ code: 'vault-degraded', severity: 'warn' })
    }
    if (vault.lostKeyfile) {
      alerts.push({
        code: 'vault-lost-keyfile',
        severity: 'error',
        detail: String(vault.entryCount),
      })
    }
    if (!providers.embedding.configured) {
      alerts.push({ code: 'embedding-not-configured', severity: 'warn' })
    }
    if (!providers.rerank.configured) {
      alerts.push({ code: 'rerank-not-configured', severity: 'warn' })
    }
    if (!providers.extraction.configured) {
      alerts.push({ code: 'extraction-not-configured', severity: 'warn' })
    }
    if (extractEmptyRecent > 0) {
      alerts.push({ code: 'extract-empty', severity: 'warn', detail: String(extractEmptyRecent) })
    }
    if (lastRunFailed) alerts.push({ code: 'dream-last-failed', severity: 'warn' })
    if (dbBytes > HEALTH_DB_WARN_BYTES) {
      alerts.push({ code: 'db-too-large', severity: 'warn', detail: String(dbBytes) })
    }
    if (walBytes > HEALTH_WAL_WARN_BYTES) {
      alerts.push({ code: 'wal-too-large', severity: 'warn', detail: String(walBytes) })
    }
    const recentHits = db
      .prepare(
        `SELECT h.memory_id AS id, m.l0 AS l0, h.at AS at, h.kind AS kind
           FROM memory_hits h
           JOIN memories m ON m.id = h.memory_id
          WHERE m.status = 'active'
          ORDER BY h.at DESC, h.id DESC
          LIMIT ?`,
      )
      .all(HEALTH_RECENT_HITS) as Array<Record<string, unknown>>
    const cold = await coldHealthOf(this.deps.coldIndex)
    return {
      dbBytes,
      walBytes,
      counts: {
        memories: count('SELECT COUNT(*) AS total FROM memories'),
        byTier,
        byStatus,
        projectIndex: count("SELECT COUNT(*) AS total FROM memories WHERE kind = 'project_index'"),
        extractEmptyRecent,
      },
      vault,
      dream: { lastRun },
      providers,
      alerts,
      recentHits: recentHits.map((row) => ({
        id: String(row.id ?? ''),
        l0: String(row.l0 ?? ''),
        at: finiteNumber(row.at, 0),
        kind: String(row.kind ?? ''),
      })),
      cold,
    }
  }
}

// Attach the Remote markers once, before any instance is constructed.
markRemoteMethods(MemoryRemote.prototype, REMOTE_METHOD_NAMES, (service) =>
  (service as MemoryRemote).startCall(),
)

/**
 * Create the Host Remote service in the given plugin context.
 *
 * @param ctx Plugin context (real Cordis context; supplies the service registry).
 * @param deps Live database, configuration and vault state.
 * @returns The registered service instance.
 */
export function createMemoryRemote(ctx: Context, deps: RemoteDeps): MemoryRemote {
  return new MemoryRemote(ctx, deps)
}

/** Validate the status filter. */
function statusFilter(value: unknown): 'active' | 'archived' | 'all' {
  if (value === undefined) return 'active'
  if (value === 'active' || value === 'archived' || value === 'all') return value
  throw invalidInput('status', 'must be active, archived or all')
}

/** Validate an optional scope filter. */
function optionalScope(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && (MEMORY_SCOPES as readonly string[]).includes(value)) return value
  throw invalidInput('scope', `must be one of ${MEMORY_SCOPES.join(', ')}`)
}

/** Validate an optional kind filter. */
function optionalKind(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value)) return value
  throw invalidInput('kind', `must be one of ${MEMORY_KINDS.join(', ')}`)
}

/** Validate an optional tier filter. */
function optionalTier(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3) return value
  throw invalidInput('tier', 'must be 1, 2 or 3')
}

/** Validate an optional retrieval-role filter. */
function optionalRole(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && (MEMORY_ROLES as readonly string[]).includes(value)) return value
  throw invalidInput('role', `must be one of ${MEMORY_ROLES.join(', ')}`)
}

/** Require a string query (empty allowed for search). */
function requireQuery(value: unknown): string {
  if (typeof value !== 'string') throw invalidInput('query', 'must be a string')
  return value
}

/** Validate the dream trigger label the UI may pass. */
function dreamTrigger(value: unknown): 'manual' | 'daily' | 'idle' {
  if (value === undefined) return 'manual'
  if (value === 'manual' || value === 'daily' || value === 'idle') return value
  throw invalidInput('trigger', 'must be manual, daily or idle')
}

/**
 * Bounded, redacted copy of a fresh dream report.
 *
 * The report is model/tool output that may quote provider diagnostics; the UI
 * only needs its counts, but the wire should still carry no unbounded or
 * secret-shaped warning text.
 */
function boundedDreamStats(stats: DreamStats): DreamStats {
  const bounded: DreamStats = {
    ...stats,
    // Count-bounded as well as text-bounded: a report with thousands of warning
    // strings must not travel over the wire.
    warnings: runTextList(stats.warnings),
  }
  const semantic = stats.semantic
  if (semantic !== undefined) {
    bounded.semantic = {
      ...semantic,
      warnings: runTextList(semantic.warnings),
      errors: runTextList(semantic.errors),
    }
  }
  return bounded
}

/** Bounded stats summary of one stored dream report. */
/**
 * Read the stored role-transition details of one dream run.
 *
 * The stored shape is untrusted JSON written by an older or newer build, so each
 * field is validated and anything unrecognisable is dropped rather than surfaced.
 *
 * @param value Raw `stats.roleChangeDetails`.
 * @returns Validated transitions; an empty list when the value is not an array.
 */
function changeDetailsOf(
  value: unknown,
): Array<{ id: string; from: string; to: string; reason: string }> {
  if (!Array.isArray(value)) return []
  const details: Array<{ id: string; from: string; to: string; reason: string }> = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const id = record.id
    const from = record.from
    const to = record.to
    const reason = record.reason
    if (typeof id !== 'string' || typeof from !== 'string' || typeof to !== 'string') continue
    details.push({ id, from, to, reason: typeof reason === 'string' ? reason : 'unknown' })
  }
  return details
}

function dreamStatsViewOf(value: unknown): DreamRunStatsView | null {  const record = jsonRecordOf(value)
  if (record === null) return null
  const view: DreamRunStatsView = {
    tierChanges: finiteNumber(record.tierChanges, 0),
    roleChanges: finiteNumber(record.roleChanges, 0),
    roleChangeDetails: changeDetailsOf(record.roleChangeDetails),
    roleChangeDetailsTruncated: finiteNumber(record.roleChangeDetailsTruncated, 0),
    forgotten: finiteNumber(record.forgotten, 0),
    hitsPruned: finiteNumber(record.hitsPruned, 0),
    vacuumed: record.vacuumed === true,
    warnings: runTextList(record.warnings),
  }
  const semanticValue = record.semantic
  if (
    semanticValue !== null &&
    typeof semanticValue === 'object' &&
    !Array.isArray(semanticValue)
  ) {
    const semantic = semanticValue as Record<string, unknown>
    const semanticView: NonNullable<DreamRunStatsView['semantic']> = {
      merges: finiteNumber(semantic.merges, 0),
      // Runs stored before this field existed project as 0 rather than failing.
      mergeCandidates: finiteNumber(semantic.mergeCandidates, 0),
      superseded: finiteNumber(semantic.superseded, 0),
      summarized: finiteNumber(semantic.summarized, 0),
      llmCalls: finiteNumber(semantic.llmCalls, 0),
      projectIndexed: finiteNumber(semantic.projectIndexed, 0),
      aborted: semantic.aborted === true,
      truncated: semantic.truncated === true,
      warnings: runTextList(semantic.warnings),
      errors: runTextList(semantic.errors),
    }
    // The route is optional history: a run stored before it existed (or one
    // whose route never resolved) must not project a made-up provider/model.
    const route = semantic.route
    if (route !== null && typeof route === 'object' && !Array.isArray(route)) {
      const parts = route as Record<string, unknown>
      if (
        typeof parts.provider === 'string' &&
        parts.provider !== '' &&
        typeof parts.model === 'string' &&
        parts.model !== ''
      ) {
        semanticView.route = { provider: parts.provider, model: parts.model }
      }
    }
    view.semantic = semanticView
  }
  return view
}

/** Bounded error text of one stored dream run, or `null` when it succeeded. */
function dreamErrorText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return runText(String(value)) ?? 'error'
  const record = jsonRecordOf(value)
  if (record !== null) {
    if (typeof record.message === 'string') return runText(record.message) ?? 'error'
    return runText(JSON.stringify(record)) ?? 'error'
  }
  return runText(value) ?? 'error'
}

/** Project one stored `dream_runs` row into its public view. */
function dreamRunViewOf(row: Record<string, unknown>): DreamRunView {
  const startedAt = nullableNumber(row.started_at)
  const finishedAt = nullableNumber(row.finished_at)
  const errors = dreamErrorText(row.errors)
  return {
    id: finiteNumber(row.id, 0),
    trigger: String(row.trigger ?? ''),
    startedAt: startedAt ?? 0,
    finishedAt,
    durationMs:
      startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null,
    ok: finishedAt !== null && errors === null,
    stats: dreamStatsViewOf(row.stats),
    errors,
  }
}
