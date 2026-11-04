/**
 * Host Remote surface of the memory plugin (Task 16, design §13).
 *
 * The class is the single business entry point behind the wire namespace
 * `memory`: the Web settings page and the memory browser call these methods
 * through `ctx.remote.memory.*`. Every method is read-only or an explicit user
 * action, and no method returns a credential, a key reference, a provider URL
 * or raw vector bytes.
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
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { PluginConfig } from './config.ts'
import { recordAudit, type AuditEntry } from './store/audit.ts'
import { resolveDataDir } from './store/db.ts'
import { buildFtsMatch, searchFts } from './store/fts.ts'
import { loadMemoriesByIds } from './store/hits.ts'
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  buildSearchText,
  deleteMemory as deleteMemoryRow,
  getMemory as getMemoryRow,
  toMemoryRow,
  type MemoryRow,
} from './store/memories.ts'
import { countVaultEntries } from './store/vault.ts'
import { nowMs } from './util/time.ts'

/** Remote failure codes owned by this plugin, merged into the shared map. */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A requested memory id does not exist. */
    'memory/not-found': { readonly id: string }
    /** A request field failed validation; `field` names it when known. */
    'memory/invalid-input': { readonly field?: string; readonly reason?: string }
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
    embedding: { enabled: boolean; protocol: string; model: string; dimensions: number }
    rerank: { enabled: boolean; protocol: string; model: string; topN: number }
    extraction: { enabled: boolean; model: string }
  }
  injection: {
    enabled: boolean
    injectMaxTokens: number
    l1MaxItems: number
    l1MaxTokens: number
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
    semantic: {
      enabled: boolean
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
 * Whitelist of settings fields the UI may persist. Everything else is
 * read-only: it belongs to the Loader config row and a patch naming it is
 * reported as rejected.
 */
const MUTABLE_FIELDS: readonly MutableField[] = [
  booleanField('injection.enabled'),
  integerField('injection.l1MaxItems', 0, 1000),
  integerField('injection.l1MaxTokens', 0, 100000),
  integerField('retrieval.topK', 1, 100),
  integerField('retrieval.candidateLimit', 1, 500),
  integerField('retrieval.decayHalfLifeDays', 0, 3650),
  booleanField('project.enabled'),
  integerField('project.refreshMinutes', 1, 1440),
  booleanField('dream.enabled'),
  integerField('dream.idleMinutes', 0, 1440),
  clockField('dream.dailyAt'),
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
 */
export function markRemoteMethods(prototype: object, names: readonly string[]): void {
  const initializers: Array<() => void> = []
  for (const name of names) {
    const method = Reflect.get(prototype, name)
    if (typeof method !== 'function') {
      throw new TypeError(`memory remote: ${name} must be a method`)
    }
    Remote(
      method as (this: object, ...args: unknown[]) => unknown,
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

  /** Append one audit entry through the injected writer or the store. */
  private audit(entry: AuditEntry): void {
    if (this.deps.audit !== undefined) this.deps.audit(entry)
    else recordAudit(this.deps.db, entry)
  }

  /**
   * Public settings summary.
   *
   * Secrets never enter this view: provider URLs, key references and raw key
   * material are omitted; only enabled flags, protocol and model names are
   * exposed. Persisted overrides from the settings page are projected here so
   * the page can round-trip its saved values before the next plugin reload.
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
          model: textOf(read, 'embedding.model'),
          dimensions: numberOf(read, 'embedding.dimensions'),
        },
        rerank: {
          enabled: booleanOf(read, 'rerank.enabled'),
          protocol: textOf(read, 'rerank.protocol'),
          model: textOf(read, 'rerank.model'),
          topN: numberOf(read, 'rerank.topN'),
        },
        extraction: {
          enabled: booleanOf(read, 'extraction.enabled'),
          model: textOf(read, 'extraction.model'),
        },
      },
      injection: {
        enabled: booleanOf(read, 'injection.enabled'),
        injectMaxTokens: numberOf(read, 'injection.injectMaxTokens'),
        l1MaxItems: numberOf(read, 'injection.l1MaxItems'),
        l1MaxTokens: numberOf(read, 'injection.l1MaxTokens'),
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
        semantic: {
          enabled: booleanOf(read, 'dream.semantic.enabled'),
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
   * matches the exact project key. An empty or tokenless query returns an empty
   * page.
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
    const project =
      raw.project === undefined ? undefined : requiredText(raw.project, 'project', 1024)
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
    if (project !== undefined) {
      conditions.push('m.project_key = ?')
      parameters.push(project)
    }
    if (tags !== undefined && tags.length > 0) {
      // Match any requested tag. `IN` over json_each keeps every tag
      // parameterized; a LIKE pattern would need JSON escaping for `%`/`_`.
      conditions.push(
        `EXISTS (SELECT 1 FROM json_each(m.tags) AS tag WHERE tag.value IN (${tags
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
    if (Object.hasOwn(record, 'l0')) {
      l0 = requiredText(record.l0, 'l0', MAX_L0_CHARS)
      if (l0 !== existing.l0) changed.push('l0')
    }
    if (Object.hasOwn(record, 'l1')) {
      l1 = requiredText(record.l1, 'l1', MAX_L1_CHARS)
      if (l1 !== existing.l1) changed.push('l1')
    }
    if (Object.hasOwn(record, 'l2')) {
      if (record.l2 !== null && typeof record.l2 !== 'string') {
        throw invalidInput('l2', 'must be a string or null')
      }
      const trimmed = typeof record.l2 === 'string' ? record.l2.trim() : ''
      if (trimmed.length > MAX_L2_CHARS) {
        throw invalidInput('l2', `must be at most ${MAX_L2_CHARS} characters`)
      }
      l2 = trimmed === '' ? null : trimmed
      if (l2 !== existing.l2) changed.push('l2')
    }
    if (Object.hasOwn(record, 'tags')) {
      tags = tagList(record.tags)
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
      kind = value
      if (kind !== existing.kind) changed.push('kind')
    }
    if (changed.length === 0) return { ok: true, id, vectorStale: false }
    // `kind` participates in the search text (a project index indexes its body),
    // so it invalidates the embedding like the text fields do.
    const textChanged = changed.some((field) => field !== 'importance')

    const searchText = buildSearchText({
      l0,
      l1,
      ...(kind === 'project_index' && l2 !== null ? { body: l2 } : {}),
      tags,
    })
    const sets = [
      'l0 = ?',
      'l1 = ?',
      'l2 = ?',
      'tags = ?',
      'importance = ?',
      'kind = ?',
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
    const db = this.deps.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const deleted = deleteMemoryRow(db, id)
      let hits = 0
      let links = 0
      if (deleted) {
        const hitResult = db.prepare('DELETE FROM memory_hits WHERE memory_id = ?').run(id)
        const linkResult = db
          .prepare('DELETE FROM memory_links WHERE from_id = ? OR to_id = ?')
          .run(id, id)
        hits = Number(hitResult.changes)
        links = Number(linkResult.changes)
        this.audit({
          actor: 'ui',
          action: 'memory.delete',
          memoryId: id,
          detail: { hits, links },
        })
      }
      db.exec('COMMIT')
      return { ok: true, deleted }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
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
    const hits = searchFts(this.deps.db, query, { limit })
    if (hits.length === 0) return { items: [], total: 0 }
    const totalRow = this.deps.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? AND m.status = 'active'`,
      )
      .get(match) as { total?: unknown } | undefined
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
}

// Attach the Remote markers once, before any instance is constructed.
markRemoteMethods(MemoryRemote.prototype, REMOTE_METHOD_NAMES)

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

/** Require a string query (empty allowed for search). */
function requireQuery(value: unknown): string {
  if (typeof value !== 'string') throw invalidInput('query', 'must be a string')
  return value
}
