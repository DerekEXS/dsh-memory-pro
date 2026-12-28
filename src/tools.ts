import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type { DatabaseSync } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SearchInput, SearchOutput } from './retrieval/pipeline.ts'
import { encodeVector } from './retrieval/vectors.ts'
import type { Embedder } from './model/embedding.ts'
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  deleteMemory,
  getMemory,
  saveMemory,
  saveMemoryWithVector,
  setMemoryVector,
  type MemoryKind,
  type MemoryRole,
  type MemoryRow,
  type MemoryScope,
  type SaveMemoryInput,
} from './store/memories.ts'
import { updateMemoryFields, deleteMemoryWithPolicy } from './store/update.ts'
import {
  assertModelSave,
  assertModelUpdate,
  assertLifecycleWrite,
  assertRowAccess,
  canAccessRow,
  intersectScopes,
  resolveActorPolicy,
  requireCapability,
  type AccessConfig,
  type ActorKind,
  type ActorPolicy,
} from './access-policy.ts'
import { resolveDataDir } from './store/db.ts'
import { recordAudit } from './store/audit.ts'
import {
  ExportError,
  MAX_IMPORT_BYTES,
  exportJson,
  importJson,
  type ExportSeams,
} from './export.ts'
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
import { normalizeProjectKey } from './util/project-key.ts'
import { redactSecrets } from './util/redact.ts'
import { nowMs } from './util/time.ts'
import {
  addVaultEntry,
  findByFingerprint,
  getVaultEntry,
  listVaultEntries,
  touchVaultEntry,
  updateVaultEntry,
  type VaultRow,
} from './store/vault.ts'
import { VaultCryptoError, type ScryptParams } from './vault/crypto.ts'
import {
  VaultExecError,
  execVaultEntry,
  type VaultExecConfig,
  type VaultExecInput,
} from './vault/exec.ts'
import { assertEntrySize, VaultError } from './vault/keyguard.ts'
import { makePlaceholder } from './vault/placeholders.ts'
import {
  VaultApprovalError,
  VaultEntryError,
  VaultExportError,
  VaultUseError,
  exportVault,
  fingerprintVaultSecret,
  httpVaultUse,
  importVault,
  newVaultId,
  openEntryForRow,
  removeVaultEntry,
  requestVaultApproval,
  revealVaultEntry,
  vaultAuditSink,
  vaultEntryAad,
  type VaultApproval,
  type VaultAuditSink,
  type VaultImportLimits,
  type VaultRuntime,
  type VaultUseOptions,
} from './vault/use.ts'

const SAVE_PARAMETERS = {
  type: 'object',
  properties: {
    scope: {
      type: 'string',
      enum: [...MEMORY_SCOPES],
      description: 'Memory scope: global, user or project.',
    },
    kind: {
      type: 'string',
      enum: MEMORY_KINDS.filter((kind) => !['decision', 'profile', 'project_index', 'thread_digest'].includes(kind)),
      description:
        'Memory kind. A decision cannot be stored directly: extraction creates those, and only from a user turn.',
    },
    l0: {
      type: 'string',
      description: 'One-line summary used by memory lists and injection.',
    },
    l1: {
      type: 'string',
      description: 'Structured overview used by memory_get and detail views.',
    },
    l2: {
      type: 'string',
      description: 'Optional full text; omit unless the source cannot be revisited.',
    },
    projectKey: {
      type: 'string',
      description: 'Workspace identifier; required when scope is project.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Free-form tags for retrieval.',
    },
    importance: {
      type: 'number',
      description: 'Importance between 0 and 1 (default 0.5).',
    },
    confidence: {
      type: 'number',
      description: 'Confidence between 0 and 1 (default 0.5).',
    },
    provenance: {
      type: 'object',
      description: 'Source pointer: sessionId, messageIds, file, lineRange, url or agentId.',
    },
    role: {
      type: 'string',
      enum: ['project', 'broad'],
      description:
        'Retrieval role. core and thread are machine-managed and cannot be created by a model.',
    },
    threadKey: {
      type: 'string',
      description: 'Stable cross-session thread key (not a session id).',
    },
    source: {
      type: 'string',
      description: 'Writer source, for example desktop, acp or wechat.',
    },
    pin: {
      type: 'boolean',
      description: 'Pin the new memory into core (injected every turn). Requires scope global or user.',
    },
  },
  required: ['scope', 'kind', 'l0', 'l1'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const SAVE_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Id of the stored memory.' } },
  required: ['id'],
  additionalProperties: false,
}

const GET_PARAMETERS = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Memory id.' },
    includeEvidence: {
      type: 'boolean',
      description: 'Include the original l2 evidence text. Omit for summaries and provenance only.',
    },
  },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const GET_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    found: { type: 'boolean' },
    memory: { oneOf: [{ type: 'object' }, { type: 'null' }] },
  },
  required: ['found'],
  additionalProperties: false,
}

const DELETE_PARAMETERS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Memory id.' } },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const DELETE_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    deleted: { type: 'boolean' },
    id: { type: 'string' },
  },
  required: ['deleted', 'id'],
  additionalProperties: false,
}

const PIN_PARAMETERS = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Memory id.' },
    mode: {
      type: 'string',
      enum: ['permanent', 'decaying'],
      description:
        'Pin lifetime: permanent never decays; decaying (default) demotes after inactivity.',
    },
    untilDays: {
      type: 'integer',
      description: 'Optional explicit expiry in days; overrides the inactivity rule.',
    },
  },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

/** `memory_unpin` takes only an id: the pin lifetime arguments belong to pin. */
const UNPIN_PARAMETERS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Memory id.' } },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

/** `memory_restore` takes only an id; restoring never grants a pin. */
const UPDATE_PARAMETERS = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Memory id.' },
    kind: {
      type: 'string',
      enum: ['fact', 'preference', 'event', 'lesson', 'pattern'],
      description:
        'Correct the classification. "decision" is not settable: only extraction may create one, and only after the user has actually decided.',
    },
    scope: {
      type: 'string',
      enum: ['user', 'global', 'project'],
      description:
        'Environment the memory belongs under. "project" requires projectKey; the other scopes clear it.',
    },
    projectKey: {
      type: 'string',
      description: 'Project key, required when scope is "project".',
    },
    importance: { type: 'number', description: 'New usefulness in [0, 1].' },
    role: {
      type: 'string',
      enum: ['broad', 'project'],
      description:
        '"core" is produced by pinning and "thread" by digests, so neither is settable here.',
    },
    visibility: {
      type: 'string',
      enum: ['project', 'shared', 'global'],
      description: 'Who may see it. Retrieval keys on this, not on scope.',
    },
  },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const UPDATE_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    kind: { type: 'string' },
    scope: { type: 'string' },
    projectKey: { type: 'string', description: 'Null when the memory is not project-scoped.' },
    importance: { type: 'number' },
    role: { type: 'string' },
    visibility: { type: 'string' },
  },
  required: ['id', 'kind', 'scope', 'importance', 'role', 'visibility'],
  additionalProperties: false,
}

const RESTORE_PARAMETERS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Memory id.' } },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const PIN_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    pinned: { type: 'boolean', description: 'Whether the memory is pinned after the call.' },
    id: { type: 'string' },
  },
  required: ['pinned', 'id'],
  additionalProperties: false,
}

const RESTORE_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    restored: {
      type: 'boolean',
      description: 'Whether the archived memory is active again after the call.',
    },
    id: { type: 'string' },
  },
  required: ['restored', 'id'],
  additionalProperties: false,
}

const SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'What to search for, in natural language.' },
    scope: {
      type: 'string',
      enum: [...MEMORY_SCOPES],
      description: 'Restrict to one memory scope.',
    },
    kind: {
      type: 'string',
      enum: [...MEMORY_KINDS],
      description: 'Restrict to one memory kind.',
    },
    project: {
      type: 'string',
      description: 'Restrict to one project key (the workspace identifier memories were saved with).',
    },
    tier: {
      type: 'integer',
      enum: [2, 3],
      description:
        'Restrict to one legacy tier: 2 = normal memories, 3 = cold storage. Omit to search L2 and fall back to L3.',
    },
    pool: {
      type: 'string',
      enum: ['active', 'cold'],
      description:
        'Physical pool a memory lives in. Cold is never searched by default. This does NOT select archived rows — use status for that.',
    },
    status: {
      type: 'string',
      enum: ['active', 'archived', 'all'],
      description:
        'Lifecycle status. Defaults to active. Use "archived" to search memories that were archived by the dream pass, or "all" for both.',
    },
    limit: { type: 'integer', description: 'Maximum number of memories to return.' },
  },
  required: ['query'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const SEARCH_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          l0: { type: 'string' },
          l1: { type: 'string' },
          tier: { type: 'integer' },
          score: { type: 'number' },
          evidenceId: { type: 'string', description: 'Original evidence identifier, when recorded.' },
          decisionId: { type: 'string', description: 'Decision identifier for decision rows.' },
          evidenceMatch: {
            type: 'string',
            enum: ['summary', 'evidence'],
            description: 'Which layer supplied the strongest text match.',
          },
          evidenceSnippet: {
            type: 'string',
            description: 'Short original-evidence excerpt; full evidence requires memory_get(includeEvidence).',
          },
        },
        required: ['id', 'l0', 'l1', 'tier', 'score'],
        additionalProperties: false,
      },
    },
    diagnostics: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: ['L2', 'L3'] },
        degraded: { type: 'boolean' },
        reasons: { type: 'array', items: { type: 'string' } },
        l3Fallback: { type: 'boolean' },
        hasRelevantSignal: { type: 'boolean' },
        maxVectorScore: {
          type: 'number',
          description: 'Best raw cosine the primary pool observed (R8 evidence).',
        },
        l3Consulted: { type: 'boolean' },
        l3HasRelevantSignal: { type: 'boolean' },
        l3MaxVectorScore: { type: 'number' },
        revivedFromL3: { type: 'array', items: { type: 'string' } },
        cold: {
          type: 'string',
          enum: ['lancedb', 'bruteforce', 'fallback', 'empty', 'off'],
          description: 'Cold L3 vector-mirror path used by this search.',
        },
      },
      required: [
        'tier',
        'degraded',
        'reasons',
        'l3Fallback',
        'hasRelevantSignal',
        'maxVectorScore',
        'l3Consulted',
        'l3HasRelevantSignal',
        'l3MaxVectorScore',
        'revivedFromL3',
        'cold',
      ],
      additionalProperties: false,
    },
  },
  required: ['items', 'diagnostics'],
  additionalProperties: false,
}

const STATS_PARAMETERS = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
} satisfies JsonSchemaNode

const STATS_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    total: { type: 'integer' },
    byTier: { type: 'object', description: 'Memory count keyed by tier number.' },
    byScope: { type: 'object', description: 'Memory count keyed by scope name.' },
    dbBytes: { type: 'integer', description: 'Database size in bytes (pages × page size).' },
    degraded: {
      type: 'boolean',
      description: 'True when embedding or rerank is unavailable or not configured.',
    },
    embeddingConfigured: { type: 'boolean' },
    rerankConfigured: { type: 'boolean' },
  },
  required: [
    'total',
    'byTier',
    'byScope',
    'dbBytes',
    'degraded',
    'embeddingConfigured',
    'rerankConfigured',
  ],
  additionalProperties: false,
}

/** Storage statistics reported by `memory_stats`. */
export interface MemoryStats {
  /** Total number of memories. */
  total: number
  /** Count per tier number, keyed as a string. */
  byTier: Record<string, number>
  /** Count per scope name. */
  byScope: Record<string, number>
  /** Database size in bytes derived from `page_count * page_size`. */
  dbBytes: number
  /** `true` when embedding or rerank capability is unavailable/not configured. */
  degraded: boolean
  /** Whether embedding is configured well enough to be attempted. */
  embeddingConfigured: boolean
  /** Whether reranking is configured well enough to be attempted. */
  rerankConfigured: boolean
}

/** The retrieval service the search tool calls. */
export interface MemorySearchService {
  search(input: SearchInput): Promise<SearchOutput>
}

/** Static facts `memory_stats` reports alongside the row counts. */
export interface MemoryToolProviders {
  /** Whether embedding is configured (R8/health reporting). */
  embeddingConfigured?: boolean
  /** Whether reranking is configured (R8/health reporting). */
  rerankConfigured?: boolean
}

/** Optional collaborators the tools can be built with. */
export interface MemoryToolsOptions {
  /** Retrieval pipeline; omitted means `memory_search` reports unavailability. */
  search?: MemorySearchService
  /** Provider configuration snapshot for `memory_stats`. */
  providers?: MemoryToolProviders
  /** Tool execution ACL; omitted preserves root access but still restricts subagents/projectOnly actors. */
  access?: AccessConfig
  /** Server-declared actor kind for trusted non-model integrations, never tool arguments. */
  actor?: ActorKind
  /** Conservative subagent default inherited by tool and injection ACLs. */
  subagentIncludeUser?: boolean
  /** v0.2: reject non-project writes (ACP worker policy). */
  writeProjectOnly?: boolean
  /** Vault collaborators; omitted means the vault tools are not registered. */
  vault?: VaultToolsOptions
  /**
   * Directory that holds `memory.db`. `memory_export` writes its default file
   * under `<dataDir>/exports` and resolves relative paths against it; omitted
   * falls back to the configured store location.
   */
  dataDir?: string
  /**
   * Lazy embedder used by `memory_reindex`. Omitted, `null`, or a thrown
   * construction error makes the tool report `degraded: true` instead of
   * failing: keyword retrieval stays usable without an embedding provider.
   */
  embedder?: () => Embedder | null
  /**
   * DSH approval service for `memory_export({includeVault: true})`.
   *
   * A backup that carries every vault secret is the same disclosure
   * `vault_export` gates (R17a), so the model-callable path asks on every call.
   * Production passes the resolver used by the vault tools (`() => ctx.get(...)`)
   * so a service mounted after apply is noticed; absent resolves to fail closed.
   * The user-driven `exportBackup` Remote method never goes through this.
   */
  approval?: VaultApprovalSource
  /**
   * Audit sink of the data tools; defaults to `audit_log` with `actor='tool'`.
   * Both a granted and a refused vault-secret disclosure are recorded, never a
   * secret and never the document.
   */
  audit?: VaultAuditSink
  /** Refuse new tool work once plugin unload starts. */
  isStopping?: () => boolean
  /** Register one admitted tool call before its method starts. */
  onCallStart?: () => void
  /** Release one admitted tool call after its method resolves or rejects. */
  onCallEnd?: () => void
}

/** A fixed approval service or a resolver read at every call. */
export type VaultApprovalSource = VaultApproval | (() => VaultApproval | undefined)

/** Collaborators of the eight vault tools (T15). */
export interface VaultToolsOptions {
  /** Unlocked runtime, or `null` when the vault feature is disabled. */
  runtime: VaultRuntime | null
  /**
   * DSH approval service for `vault_reveal`/`vault_export`/`vault_delete`.
   *
   * Production passes a resolver (`() => ctx.get('approval')`) so the service is
   * looked up at call time: a host may mount `approval` after this plugin
   * applied, and a value captured once at apply would be permanently missing
   * (R17a). Absent resolves to fail closed.
   */
  approval?: VaultApprovalSource
  /** Fetch implementation for `vault_use`; tests inject a fake. */
  fetchImpl?: typeof fetch
  /** Clock override. */
  now?: () => number
  /** Audit sink override; defaults to `audit_log` with `actor='vault'`. */
  audit?: VaultAuditSink
  /** Test-only scrypt cost override for export/import. */
  scrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
  /** Network policy for vault_use. */
  use?: VaultUseOptions
  /** Resource ceilings for vault_import. */
  importLimits?: Partial<VaultImportLimits>
  /** Local executor configuration; `vault_exec` is registered only when enabled. */
  exec?: VaultExecConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(args: unknown): Record<string, unknown> {
  if (!isRecord(args)) throw new Error('tool arguments must be an object')
  return args
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`argument "${key}" must be a non-empty string`)
  }
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`argument "${key}" must be a string`)
  return value
}

function optionalScore(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`argument "${key}" must be a number between 0 and 1`)
  }
  return value
}

/**
 * Read an optional positive integer argument.
 *
 * @param args Tool arguments.
 * @param key Argument name.
 * @returns The floored value, or `undefined` when omitted.
 * @throws {Error} when present but not a positive finite number.
 */
function optionalPositiveInteger(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new Error(`argument "${key}" must be a positive integer`)
  }
  return Math.floor(value)
}

/**
 * Parse `memory_search` arguments into a pipeline input.
 *
 * @param args Raw tool arguments.
 * @returns Validated search input.
 * @throws {Error} on an unknown scope/kind/tier or a non-string filter.
 */
function parseSearchArgs(args: unknown): SearchInput {
  const record = requireRecord(args)
  const input: SearchInput = { query: requireString(record, 'query') }

  const filter: NonNullable<SearchInput['filter']> = {}
  const scope = optionalString(record, 'scope')
  if (scope !== undefined) {
    if (!(MEMORY_SCOPES as readonly string[]).includes(scope)) {
      throw new Error(`argument "scope" must be one of ${MEMORY_SCOPES.join(', ')}`)
    }
    filter.scopes = [scope]
  }
  const kind = optionalString(record, 'kind')
  if (kind !== undefined) {
    if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`argument "kind" must be one of ${MEMORY_KINDS.join(', ')}`)
    }
    filter.kind = kind
  }
  const project = optionalString(record, 'project')
  // The filter is compared against stored project keys, so it goes through the
  // same canonicalizer every writer uses (R14a).
  if (project !== undefined) filter.projectKey = normalizeProjectKey(project)
  const pool = optionalString(record, 'pool')
  if (pool !== undefined) {
    if (pool !== 'active' && pool !== 'cold') {
      throw new Error('argument "pool" must be "active" or "cold"')
    }
    filter.pool = [pool]
  }
  // `pool` selects where a memory lives; `status` selects whether it is still in play.
  // They are independent: archived rows are 619 `pool='active'` and 44 `pool='cold'`, so
  // "search the archive" cannot be expressed as a pool filter. Until v0.5.0 the tool
  // description claimed otherwise and the claim never held.
  const status = optionalString(record, 'status')
  if (status !== undefined) {
    if (status !== 'active' && status !== 'archived' && status !== 'all') {
      throw new Error('argument "status" must be "active", "archived" or "all"')
    }
    filter.status = status
  }
  if (Object.keys(filter).length > 0) input.filter = filter

  const tier = record.tier
  if (tier !== undefined) {
    if (tier === 2 || tier === 'L2') input.tier = 'L2'
    else if (tier === 3 || tier === 'L3') input.tier = 'L3'
    else throw new Error('argument "tier" must be 2 (L2) or 3 (L3)')
  }
  // An explicit cold pool is a direct cold search: skip the L2 → L3 fallback.
  if (pool === 'cold') input.tier = 'L3'

  const limit = optionalPositiveInteger(record, 'limit')
  if (limit !== undefined) input.limit = limit
  return input
}

/**
 * Coerce a SQLite counter value to a number.
 *
 * @param value Raw column value.
 * @returns The numeric value, or `0` when it is not numeric.
 */
function countValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Collect the storage counters `memory_stats` reports.
 *
 * @param db Open database.
 * @returns Totals by tier and scope plus the database size in bytes.
 */
function collectCounts(
  db: DatabaseSync,
  policy: ActorPolicy,
): Pick<MemoryStats, 'total' | 'byTier' | 'byScope' | 'dbBytes'> {
  const byTier: Record<string, number> = { '1': 0, '2': 0, '3': 0 }
  const byScope: Record<string, number> = {}
  for (const scope of MEMORY_SCOPES) byScope[scope] = 0
  let total = 0
  if (policy.restricted) {
    const rows = db.prepare('SELECT tier, scope, project_key, visibility FROM memories').all()
    for (const row of rows) {
      if (!canAccessRow(policy, {
        scope: String(row.scope ?? ''),
        projectKey: typeof row.project_key === 'string' ? row.project_key : null,
        visibility: typeof row.visibility === 'string' ? row.visibility : null,
      })) continue
      total += 1
      const tier = String(row.tier)
      const scope = String(row.scope)
      byTier[tier] = (byTier[tier] ?? 0) + 1
      byScope[scope] = (byScope[scope] ?? 0) + 1
    }
  } else {
    total = countValue(db.prepare('SELECT COUNT(*) AS total FROM memories').get()?.total)
    for (const row of db.prepare('SELECT tier, COUNT(*) AS total FROM memories GROUP BY tier').all()) {
      byTier[String(row.tier)] = countValue(row.total)
    }
    for (const row of db.prepare('SELECT scope, COUNT(*) AS total FROM memories GROUP BY scope').all()) {
      byScope[String(row.scope)] = countValue(row.total)
    }
  }

  let dbBytes = 0
  try {
    const sizeRow = db
      .prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size')
      .get()
    dbBytes = countValue(sizeRow?.bytes)
  } catch {
    // Size reporting must never fail the statistics tool.
    dbBytes = 0
  }

  return { total, byTier, byScope, dbBytes }
}

/** Redact every string leaf without changing provenance's JSON shape. */
function redactStringLeaves(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map(redactStringLeaves)
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStringLeaves(item)]))
  }
  return value
}

/**
 * Redact a manually saved memory before it is stored.
 *
 * The extraction pipeline scans the conversation before the model sees it, but
 * `memory_save` is called directly by the agent with text that may quote a
 * credential from anywhere. The stored text, tags and provenance therefore pass
 * the same scanner: a secret becomes `[REDACTED:<pattern>]` instead of living in
 * the database (and in every later prompt or export).
 *
 * @param input Validated save arguments.
 * @returns The same fields with every detected secret replaced.
 */
function redactSaveInput(input: SaveMemoryInput): SaveMemoryInput {
  const redacted: SaveMemoryInput = {
    ...input,
    l0: redactSecrets(input.l0),
    l1: redactSecrets(input.l1),
  }
  if (typeof input.l2 === 'string') redacted.l2 = redactSecrets(input.l2)
  if (input.tags !== undefined) redacted.tags = input.tags.map((tag) => redactSecrets(tag))
  if (input.provenance !== undefined) redacted.provenance = redactStringLeaves(input.provenance)
  return redacted
}

function parseSaveArgs(args: unknown): SaveMemoryInput {
  const record = requireRecord(args)
  const scope = requireString(record, 'scope')
  if (!(MEMORY_SCOPES as readonly string[]).includes(scope)) {
    throw new Error(`argument "scope" must be one of ${MEMORY_SCOPES.join(', ')}`)
  }
  const kind = requireString(record, 'kind')
  if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`argument "kind" must be one of ${MEMORY_KINDS.join(', ')}`)
  }

  let tags: string[] | undefined
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags) || record.tags.some((tag) => typeof tag !== 'string')) {
      throw new Error('argument "tags" must be an array of strings')
    }
    tags = record.tags as string[]
  }

  let provenance: unknown
  if (record.provenance !== undefined) {
    if (!isRecord(record.provenance)) {
      throw new Error('argument "provenance" must be an object')
    }
    provenance = record.provenance
  }

  const input: SaveMemoryInput = {
    // An explicit tool call is its own kind of evidence: not the owner speaking in conversation,
    // and not the model's own output. Recorded so the injection gate can tell the three apart.
    basis: 'manual',
    scope: scope as MemoryScope,
    kind: kind as MemoryKind,
    l0: requireString(record, 'l0'),
    l1: requireString(record, 'l1'),
  }
  const l2 = optionalString(record, 'l2')
  if (l2 !== undefined) input.l2 = l2
  const projectKey = optionalString(record, 'projectKey')
  // A manual save derives its key from model input; canonicalizing here keeps it
  // visible to the injector, which only ever compares the canonical form (R14a).
  if (projectKey !== undefined) input.projectKey = normalizeProjectKey(projectKey)
  if (tags !== undefined) input.tags = tags
  const importance = optionalScore(record, 'importance')
  if (importance !== undefined) input.importance = importance
  const confidence = optionalScore(record, 'confidence')
  if (confidence !== undefined) input.confidence = confidence
  if (provenance !== undefined) input.provenance = provenance
  const role = optionalString(record, 'role')
    if (role !== undefined) {
    if (!['project', 'broad'].includes(role)) {
      throw new Error('argument "role" must be one of project, broad (core and thread are machine-managed)')
    }
    input.role = role as SaveMemoryInput['role']
  }
  const threadKey = optionalString(record, 'threadKey')
  if (threadKey !== undefined) input.threadKey = threadKey
  const source = optionalString(record, 'source')
  if (source !== undefined) input.source = source
  return input
}

/**
 * Embed one manually saved memory before it is written.
 *
 * A missing provider or a failed call must not cost the memory: the row is then
 * stored unembedded and `memory_reindex` can fill the vector later, the same
 * degradation extraction uses when its embedding call fails.
 *
 * @param embedder Configured embedder, or `null` when none is available.
 * @param input Validated memory fields.
 * @returns The encoded vector and its signature, or `undefined` to store none.
 */
async function embeddingForSave(
  embedder: Embedder | null,
  input: SaveMemoryInput,
): Promise<{ bytes: Uint8Array; signature: string } | undefined> {
  if (embedder === null) return undefined
  try {
    const values = await embedder.embedOne(`${input.l0}\n${input.l1}`, { inputType: 'document' })
    return { bytes: encodeVector(new Float32Array(values)), signature: embedder.signature }
  } catch {
    return undefined
  }
}

/**
 * Read the optional `memory_save.pin` flag.
 *
 * Kept outside {@link parseSaveArgs} so its `SaveMemoryInput` contract stays a
 * column-for-column store input: `pin` is a tool-layer instruction, not a
 * value handed to `saveMemory`.
 *
 * @param record Raw tool arguments.
 * @returns The flag; `false` when omitted.
 * @throws {Error} when present but not a boolean.
 */
function parsePinFlag(record: Record<string, unknown>): boolean {
  const value = record.pin
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new Error('argument "pin" must be a boolean')
  return value
}

/**
 * Read the optional pin lifetime arguments of `memory_pin`.
 *
 * @param record Raw tool arguments.
 * @returns Validated pin options, omitting absent fields.
 * @throws {Error} on an unknown mode or a non-positive `untilDays`.
 */
function parsePinOptions(record: Record<string, unknown>): PinOptions {
  let mode: PinOptions['mode']
  if (record.mode !== undefined) {
    if (record.mode !== 'permanent' && record.mode !== 'decaying') {
      throw new Error('argument "mode" must be one of permanent, decaying')
    }
    mode = record.mode
  }
  const untilDays = optionalPositiveInteger(record, 'untilDays')
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(untilDays === undefined ? {} : { untilDays }),
  }
}

function parseIdArgs(args: unknown): string {
  return requireString(requireRecord(args), 'id')
}

/** Public JSON projection of a memory row (the vector stays internal). */
function publicMemory(row: MemoryRow, includeEvidence = false): Record<string, unknown> {
  let provenance = row.provenance
  if (!includeEvidence && provenance !== null && typeof provenance === 'object' && !Array.isArray(provenance)) {
    const {
      grounding: _grounding,
      speakerEvidence: _speakerEvidence,
      evidenceHistory: _evidenceHistory,
      ...safe
    } = provenance as Record<string, unknown>
    provenance = safe
  }
  const memory: Record<string, unknown> = {
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    projectKey: row.projectKey,
    tier: row.tier,
    status: row.status,
    pinned: row.pinned,
    role: row.role,
    pinMode: row.pinMode,
    coreUntil: row.coreUntil,
    l0: row.l0,
    l1: row.l1,
    l2: includeEvidence ? row.l2 : undefined,
    category: row.category,
    importance: row.importance,
    confidence: row.confidence,
    tags: row.tags,
    provenance,
    ...(includeEvidence ? { searchText: row.searchText } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastHitAt: row.lastHitAt,
    lastInjectedAt: row.lastInjectedAt,
    hitCount: row.hitCount,
    promoteScore: row.promoteScore,
    embeddingSignature: row.embeddingSignature,
  }
  return memory
}

function text(value: unknown): Array<{ type: 'text'; text: string }> {
  const rendered = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return [{ type: 'text', text: rendered ?? String(value ?? '') }]
}

// ---------------------------------------------------------------------------
// Import/export tools (T18)
// ---------------------------------------------------------------------------

/** Largest file path the data tools accept, in characters. */
const MAX_DATA_PATH_CHARS = 1024

/** Capability refusals keep their stable code through the data-tool failure mappers. */
class AccessDeniedError extends Error {}

/** In-band failure shape shared by `memory_export` and `memory_import`. */
interface DataToolFailure {
  ok: false
  error: string
  message: string
}

function dataFailure(error: string, message: string): DataToolFailure {
  return { ok: false, error, message }
}

/**
 * Object-rooted output schema of one data tool: a success object or an
 * `{ok:false, error, message}` failure. A failure is data, never a throw, so a
 * model can react to `vault-locked` or `wrong-passphrase` without a retry loop.
 */
function dataToolOutput(
  properties: Record<string, JsonSchemaNode>,
  required: readonly string[],
): JsonSchemaNode {
  return {
    oneOf: [
      {
        type: 'object',
        properties: { ok: { type: 'boolean', enum: [true] }, ...properties },
        required: ['ok', ...required],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: {
          ok: { type: 'boolean', enum: [false] },
          error: { type: 'string', description: 'Machine-readable failure code.' },
          message: { type: 'string', description: 'Human-readable failure summary.' },
        },
        required: ['ok', 'error', 'message'],
        additionalProperties: false,
      },
    ],
  }
}

const MEMORY_EXPORT_PARAMETERS = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description:
        'Destination file, relative to <dataDir>/exports. Absolute paths, ~ and .. escapes are refused with path-not-allowed. Defaults to <dataDir>/exports/memory-<timestamp>.json.',
    },
    passphrase: {
      type: 'string',
      description:
        'Encrypts the whole document; required to include vault secrets (the secrets blob is nested inside the sealed document).',
    },
    includeVault: {
      type: 'boolean',
      description:
        'Also export vault secrets, encrypted with passphrase (requires an unlocked vault). Vault entry metadata is always exported; ciphertext, nonces, tags, fingerprints and plaintext secrets never are.',
    },
  },
  required: [],
  additionalProperties: false,
} satisfies JsonSchemaNode

const MEMORY_EXPORT_OUTPUT = dataToolOutput(
  {
    path: { type: 'string', description: 'Absolute path the document was written to.' },
    bytes: { type: 'integer', description: 'Size of the written document in bytes.' },
    memories: { type: 'integer' },
    links: { type: 'integer' },
    vaultEntries: { type: 'integer' },
    encrypted: {
      type: 'boolean',
      description:
        'Whether the whole document is encrypted; the optional vault secrets blob is nested inside it.',
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
      description: 'Value-free notes about content truncated or normalized to fit the import limits.',
    },
  },
  ['path', 'bytes', 'memories', 'links', 'vaultEntries', 'encrypted', 'warnings'],
)

const MEMORY_IMPORT_PARAMETERS = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description:
        'Document to import, relative to <dataDir>/exports (where memory_export writes). Absolute paths, ~, .. escapes, Windows drive/UNC forms and symlinked paths are refused with path-not-allowed.',
    },
    passphrase: {
      type: 'string',
      description:
        'Passphrase of an encrypted document or of the encrypted vault secrets blob inside it.',
    },
    strategy: {
      type: 'string',
      enum: ['merge', 'replace'],
      description:
        'merge (default) upserts by id and keeps unrelated local rows; replace first clears memories, links and hits, but never the vault.',
    },
  },
  required: ['path'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const MEMORY_IMPORT_OUTPUT = dataToolOutput(
  {
    imported: { type: 'integer', description: 'New memories inserted.' },
    updated: { type: 'integer', description: 'Existing memories rewritten from the file.' },
    skipped: { type: 'integer', description: 'Rows already identical to the file.' },
    links: { type: 'integer', description: 'Links inserted.' },
    vaultImported: { type: 'integer', description: 'Vault entries restored from the secrets blob.' },
    warnings: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Value-free notes about work that did not happen (for example vault secrets skipped because the vault is locked).',
    },
  },
  ['imported', 'updated', 'skipped', 'links', 'vaultImported', 'warnings'],
)

/** Thrown when an import source escapes `<dataDir>/exports` (R18a). */
class ImportPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportPathError'
  }
}

/** Thrown when a legal import name names no readable file. */
class ImportMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportMissingError'
  }
}

/** Thrown when an export destination escapes `<dataDir>/exports` (R18a). */
class ExportPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExportPathError'
  }
}

/** Whether `target` is `directory` itself or one of its descendants. */
function isInsideDirectory(directory: string, target: string): boolean {
  const caseFold = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value
  const root = caseFold(directory)
  const candidate = caseFold(target)
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

/** Whether two absolute paths name the same location (case-insensitive on Windows). */
function samePath(left: string, right: string): boolean {
  const caseFold = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value
  return caseFold(left) === caseFold(right)
}

/**
 * Create `<dataDir>/exports` and return its real (link-resolved) path.
 *
 * R18f: the confinement check has to happen on the filesystem, not only on the
 * string. Creating the directory first and resolving it means a `..`-free path
 * can still be rejected when the directory it names is a junction to somewhere
 * else.
 */
function exportDirectoryOf(dataDir: string): string {
  const directory = resolve(dataDir, 'exports')
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    return realpathSync(directory)
  } catch {
    throw new ExportPathError('the export directory is unavailable')
  }
}

/**
 * Reject any existing path component that is a symbolic link or junction.
 *
 * On Windows a junction is reported by `lstat` as a symbolic link; on POSIX the
 * same check covers directory symlinks. Components that do not exist yet are
 * allowed - the caller creates them afterwards and re-checks the resolved
 * parent.
 */
function rejectLinkedComponents(root: string, absolute: string): void {
  const relativePath = relative(root, absolute)
  let current = root
  for (const part of relativePath.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue
    current = join(current, part)
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new ExportPathError('the export path cannot be resolved')
    }
    if (info.isSymbolicLink()) {
      throw new ExportPathError('the export path must not traverse a symbolic link')
    }
  }
}

/** Whether a tool-supplied path names a location instead of a relative file name. */
function isLocationPath(value: string): boolean {
  return (
    value === '~' ||
    value.startsWith('~/') ||
    value.startsWith('~\\') ||
    isAbsolute(value) ||
    // Windows drive-relative (`C:backup.json`) and UNC (`\\\\host\\share`) forms
    // are not always `isAbsolute`, and resolving either would leave the data
    // directory (UNC also starts an SMB connection on Windows).
    /^[A-Za-z]:/.test(value) ||
    /^[\\/]{2}/.test(value)
  )
}

/**
 * Resolve one `memory_export` destination inside `<dataDir>/exports`.
 *
 * R18a: the model may name a file, never a location. Absolute paths, `~`
 * expansion and any `..` escape are refused, so one tool call can never
 * overwrite `memory.db`, `vault-key.json` or an arbitrary user file. The
 * default path uses the same directory.
 *
 * R18f: the lexical check is not enough. The export directory is created and
 * resolved with `realpathSync`, existing symlink/junction components under it
 * are refused, and the parent's real location is required to stay inside the
 * resolved root before the final path is returned.
 *
 * @param dataDir Resolved plugin data directory.
 * @param requested Model-supplied path.
 * @returns An absolute path guaranteed to be inside the real `<dataDir>/exports`.
 * @throws {ExportPathError} when the path is empty, absolute, linked or escapes.
 */
function exportPathOf(dataDir: string, requested: string): string {
  const trimmed = requested.trim()
  if (trimmed === '') throw new ExportPathError('the export path must not be empty')
  if (trimmed.length > MAX_DATA_PATH_CHARS) throw new ExportPathError('the export path is too long')
  if (isLocationPath(trimmed)) {
    throw new ExportPathError('the export path must be a relative path inside <dataDir>/exports')
  }
  const root = exportDirectoryOf(dataDir)
  const target = resolve(root, trimmed)
  if (samePath(target, root) || !isInsideDirectory(root, target)) {
    throw new ExportPathError('the export path must name a file inside <dataDir>/exports')
  }
  rejectLinkedComponents(root, target)
  const parent = dirname(target)
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  } catch {
    throw new ExportPathError('the export path cannot be created')
  }
  // Resolve again after creation: a component swapped for a link between the
  // first check and the write must not redirect the file outside the root.
  let realParent: string
  try {
    realParent = realpathSync(parent)
  } catch {
    throw new ExportPathError('the export path cannot be resolved')
  }
  if (!samePath(realParent, parent) || !isInsideDirectory(root, realParent)) {
    throw new ExportPathError('the export path must not traverse a symbolic link')
  }
  return join(realParent, basename(target))
}

/**
 * Resolve one `memory_import` source inside `<dataDir>/exports`.
 *
 * The import half of R18a: a tool may only read a document the export half
 * could have written under `<dataDir>/exports`, so a prompt-injected
 * `memory_import({path})` cannot read `~/.ssh/id_rsa`, a UNC share (which would
 * start an SMB connection) or an arbitrary local file. Absolute, `~`, drive and
 * UNC forms and any `..` escape are refused before the file is touched. The
 * resolved parent must stay inside the real export directory, and the file
 * itself must be a regular file reached without a symlink: the same guard the
 * write path uses, applied to reads.
 *
 * @param dataDir Resolved plugin data directory.
 * @param requested Model-supplied path.
 * @returns An absolute path guaranteed to be inside the real `<dataDir>/exports`.
 * @throws {ImportPathError} when the path is empty, absolute, linked or escapes.
 */
function importPathOf(dataDir: string, requested: string): string {
  const trimmed = requested.trim()
  if (trimmed === '') throw new ImportPathError('the import path must not be empty')
  if (trimmed.length > MAX_DATA_PATH_CHARS) throw new ImportPathError('the import path is too long')
  if (isLocationPath(trimmed)) {
    throw new ImportPathError('the import path must be a relative path inside <dataDir>/exports')
  }
  const root = exportDirectoryOf(dataDir)
  const target = resolve(root, trimmed)
  if (samePath(target, root) || !isInsideDirectory(root, target)) {
    throw new ImportPathError('the import path must name a file inside <dataDir>/exports')
  }
  const parent = dirname(target)
  let realParent: string
  try {
    realParent = realpathSync(parent)
  } catch {
    throw new ImportMissingError('the import file does not exist')
  }
  if (!samePath(realParent, parent) || !isInsideDirectory(root, realParent)) {
    throw new ImportPathError('the import path must not traverse a symbolic link')
  }
  const resolved = join(realParent, basename(target))
  let info
  try {
    info = lstatSync(resolved)
  } catch {
    throw new ImportMissingError('the import file does not exist')
  }
  if (info.isSymbolicLink()) {
    throw new ImportPathError('the import path must not be a symbolic link')
  }
  let realFile: string
  try {
    realFile = realpathSync(resolved)
  } catch {
    throw new ImportPathError('the import path cannot be resolved')
  }
  if (!samePath(realFile, resolved) || !isInsideDirectory(root, realFile)) {
    throw new ImportPathError('the import path must not traverse a symbolic link')
  }
  return realFile
}

/** Default export path: `<dataDir>/exports/memory-<ISO timestamp>.json`. */
function defaultExportPath(dataDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let candidate = join(dataDir, 'exports', `memory-${stamp}.json`)
  for (let index = 1; existsSync(candidate); index += 1) {
    candidate = join(dataDir, 'exports', `memory-${stamp}-${index}.json`)
  }
  return candidate
}

/**
 * Write one file atomically: a 0600 temp file in the destination directory is
 * renamed over the target, so a reader never sees a half-written backup.
 *
 * The mode is best effort: POSIX honours it, while Windows only models the
 * read-only bit. The file still lives under the user's data directory.
 */
function writeFileAtomic(path: string, content: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
  let created = false
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    created = true
    try {
      chmodSync(temp, 0o600)
    } catch {
      // Windows has no POSIX permission bits; the write is still owner-only.
    }
    renameSync(temp, path)
  } catch (error) {
    if (created) {
      try {
        unlinkSync(temp)
      } catch {
        // The temp file may already be gone; the original failure is reported.
      }
    }
    throw error
  }
}

/** Map any export failure to the tool's stable error code. */
function exportFailure(error: unknown): DataToolFailure {
  if (error instanceof AccessDeniedError) {
    return dataFailure('access-denied', error.message)
  }
  if (error instanceof ExportPathError) {
    return dataFailure('path-not-allowed', error.message)
  }
  if (error instanceof ExportError) {
    if (
      error.code === 'vault-locked' ||
      error.code === 'wrong-passphrase' ||
      error.code === 'invalid-passphrase'
    ) {
      return dataFailure(error.code, error.message)
    }
    if (error.code === 'export-too-large') {
      return dataFailure('export-too-large', error.message)
    }
    return dataFailure('export-failed', error.message)
  }
  if (error instanceof VaultExportError) {
    return dataFailure(
      error.code === 'wrong-export-passphrase' ? 'wrong-passphrase' : 'export-failed',
      'the vault export failed',
    )
  }
  if (error instanceof VaultError) {
    return dataFailure(error.code === 'locked' ? 'vault-locked' : 'export-failed', 'the vault is unavailable')
  }
  return dataFailure('export-failed', 'the memory export failed')
}

/** Map any import failure to the tool's stable error code. */
function importFailure(error: unknown): DataToolFailure {
  if (error instanceof AccessDeniedError) {
    return dataFailure('access-denied', error.message)
  }
  if (error instanceof ImportMissingError) {
    return dataFailure('import-failed', error.message)
  }
  if (error instanceof ImportPathError) {
    return dataFailure('path-not-allowed', error.message)
  }
  if (error instanceof ExportError) {
    switch (error.code) {
      case 'vault-locked':
      case 'wrong-passphrase':
      case 'invalid-passphrase':
      case 'invalid-document':
      case 'unsupported-version':
        return dataFailure(error.code, error.message)
      default:
        return dataFailure('invalid-document', error.message)
    }
  }
  if (error instanceof VaultExportError) {
    return error.code === 'wrong-export-passphrase'
      ? dataFailure('wrong-passphrase', 'the vault secrets passphrase is wrong')
      : dataFailure('invalid-document', 'the vault secrets blob is invalid')
  }
  if (error instanceof VaultError) {
    return dataFailure(error.code === 'locked' ? 'vault-locked' : 'import-failed', 'the vault is unavailable')
  }
  return dataFailure('import-failed', 'the memory import failed')
}

const MEMORY_REINDEX_PARAMETERS = {
  type: 'object',
  properties: {
    limit: {
      type: 'integer',
      default: 100,
      description:
        'Maximum number of memories to embed in this run (default 100; values above 500 are rejected).',
    },
  },
  required: [],
  additionalProperties: false,
} satisfies JsonSchemaNode

const MEMORY_REINDEX_OUTPUT = dataToolOutput(
  {
    embedded: { type: 'integer', description: 'Memories that received a fresh embedding.' },
    skipped: {
      type: 'integer',
      description: 'Active memories that already had a vector and were left alone.',
    },
    degraded: {
      type: 'boolean',
      description: 'True when no embedder ran; keyword retrieval keeps working.',
    },
    reason: {
      type: 'string',
      enum: ['no-embedding-provider', 'embedding-failed'],
      description:
        'Why the run degraded: no provider is configured or its embedding call failed. Present only with degraded=true.',
    },
  },
  ['embedded', 'skipped', 'degraded'],
)

/** Default and hard cap of one `memory_reindex` run. */
const DEFAULT_REINDEX_LIMIT = 100
const MAX_REINDEX_LIMIT = 500

/**
 * Parse and bound the `limit` argument of `memory_reindex`.
 */
function reindexLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_REINDEX_LIMIT
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_REINDEX_LIMIT
  ) {
    throw new Error(`argument "limit" must be an integer between 1 and ${MAX_REINDEX_LIMIT}`)
  }
  return value
}

/** Count active memories whose vector is usable for the active signature. */
function vectorizedActiveCount(db: DatabaseSync, signature: string | null): number {
  const row =
    signature === null
      ? (db
          .prepare("SELECT COUNT(*) AS total FROM memories WHERE status = 'active' AND vector IS NOT NULL")
          .get() as { total?: number } | undefined)
      : (db
          .prepare(
            "SELECT COUNT(*) AS total FROM memories WHERE status = 'active' AND vector IS NOT NULL AND embedding_signature = ?",
          )
          .get(signature) as { total?: number } | undefined)
  return typeof row?.total === 'number' ? row.total : 0
}

/** The signature that makes a stored vector usable, when the embedder has one. */
function activeSignatureOf(embedder: Embedder | null): string | null {
  const signature = embedder?.signature
  return typeof signature === 'string' && signature.trim() !== '' ? signature.trim() : null
}

/**
 * Embed active memories whose vector is missing or belongs to another model.
 *
 * R18f: the selection is signature-aware. After a model or dimension change,
 * rows still carry a vector from the previous provider; selecting only
 * `vector IS NULL` left them permanently unusable (the index filters by the
 * active signature). Such rows are re-embedded and overwritten here.
 *
 * `project_index` rows are never embedded: they are path pointers, not
 * semantic memories, and a vector on one would let extraction merge content
 * over the project knowledge index (the merge/supersede target check in
 * `src/index.ts` also refuses such a target).
 *
 * The whole batch is embedded before the transaction opens, so a provider
 * failure leaves every row untouched instead of a half-updated store. Missing
 * or failing embedders are a `degraded` result, never a tool error: keyword
 * search remains usable and the model can retry after configuring a provider.
 *
 * @param db Open memory database.
 * @param limit Maximum rows this run processes.
 * @param embedder Embedding client, or `null` when none is configured.
 * @returns Counts, the degraded flag and its reason.
 */
async function reindexMemories(
  db: DatabaseSync,
  limit: number,
  embedder: Embedder | null,
): Promise<{
  ok: true
  embedded: number
  skipped: number
  degraded: boolean
  reason?: 'no-embedding-provider' | 'embedding-failed'
}> {
  const signature = activeSignatureOf(embedder)
  const skipped = vectorizedActiveCount(db, signature)
  if (embedder === null) {
    return { ok: true, embedded: 0, skipped, degraded: true, reason: 'no-embedding-provider' }
  }
  const rows =
    signature === null
      ? (db
          .prepare(
            `SELECT id, l0, l1 FROM memories
              WHERE status = 'active' AND vector IS NULL AND kind <> ?
              ORDER BY updated_at DESC, id ASC
              LIMIT ?`,
          )
          .all(PROJECT_INDEX_KIND, limit) as Array<{ id: unknown; l0: unknown; l1: unknown }>)
      : (db
          .prepare(
            `SELECT id, l0, l1 FROM memories
              WHERE status = 'active' AND (vector IS NULL OR embedding_signature IS NOT ?)
                AND kind <> ?
              ORDER BY updated_at DESC, id ASC
              LIMIT ?`,
          )
          .all(
            signature,
            PROJECT_INDEX_KIND,
            limit,
          ) as Array<{ id: unknown; l0: unknown; l1: unknown }>)
  if (rows.length === 0) return { ok: true, embedded: 0, skipped, degraded: false }

  let encoded: Buffer[]
  try {
    const result = await embedder.embed(
      rows.map((row) => `${typeof row.l0 === 'string' ? row.l0 : ''}\n${typeof row.l1 === 'string' ? row.l1 : ''}`),
      { inputType: 'document' },
    )
    if (!Array.isArray(result?.vectors) || result.vectors.length !== rows.length) {
      throw new Error('the embedder returned a mismatched vector list')
    }
    // Validate every vector before writing anything: a provider that answers
    // with one malformed vector must not leave a partially embedded batch.
    encoded = result.vectors.map((vector) => encodeVector(vector))
  } catch {
    return { ok: true, embedded: 0, skipped, degraded: true, reason: 'embedding-failed' }
  }

  let embedded = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    rows.forEach((row, index) => {
      const id = typeof row.id === 'string' ? row.id : ''
      if (id === '') return
      if (setMemoryVector(db, id, encoded[index], embedder.signature)) embedded += 1
    })
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one worth reporting.
    }
    throw error
  }
  return { ok: true, embedded, skipped, degraded: false }
}

/** Vault seams of one export/import call; omitted when the vault is disabled. */
function vaultSeamsOf(options: MemoryToolsOptions): ExportSeams {
  const vault = options.vault
  if (vault?.runtime === null || vault?.runtime === undefined) return {}
  return {
    vault: vault.runtime,
    ...(vault.scrypt === undefined ? {} : { scrypt: vault.scrypt }),
  }
}

// ---------------------------------------------------------------------------
// Vault tools (T15)
// ---------------------------------------------------------------------------

/** JSON shape every vault tool returns on failure. */
const VAULT_ERROR_OUTPUT: JsonSchemaNode = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', enum: [false] },
    error: { type: 'string', description: 'Machine-readable failure code.' },
  },
  required: ['ok', 'error'],
  additionalProperties: false,
}

/**
 * Build the object-rooted output schema of one vault tool.
 *
 * Every vault tool has exactly two shapes: a success object with `ok: true` and
 * its own fields, or `{ok: false, error}` — a failure is data, never a throw.
 *
 * @param properties Extra success fields.
 * @param required Required success fields.
 * @returns A `oneOf` schema accepted by the tool registry.
 */
function vaultOutputSchema(
  properties: Record<string, JsonSchemaNode>,
  required: readonly string[],
): JsonSchemaNode {
  return {
    oneOf: [
      {
        type: 'object',
        properties: { ok: { type: 'boolean', enum: [true] }, ...properties },
        required: ['ok', ...required],
        additionalProperties: false,
      },
      VAULT_ERROR_OUTPUT,
    ],
  }
}

const VAULT_ID_PARAMETERS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'Vault entry id.' } },
  required: ['id'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const VAULT_ADD_PARAMETERS = {
  type: 'object',
  properties: {
    label: { type: 'string', description: 'User-visible name of the secret.' },
    secret: {
      type: 'string',
      description:
        'The secret to encrypt. It is never returned in a tool result, model context or log.',
    },
    meta: {
      type: 'object',
      description: 'Small JSON provenance object; never put the secret itself here.',
    },
    proposedUse: {
      type: 'object',
      description:
        'Suggested hosts/programs for the user to authorize in the Vault UI. Never applied automatically; the user confirms each grant.',
      properties: {
        hosts: { type: 'array', items: { type: 'string' } },
        commands: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              program: { type: 'string' },
              argsPrefix: { type: 'array', items: { type: 'string' } },
            },
            required: ['program'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  required: ['label', 'secret'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const VAULT_LIST_OUTPUT = vaultOutputSchema(
  {
    entries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          allowlist: { type: 'array', items: { type: 'string' } },
          commandAllowlist: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                program: { type: 'string' },
                argsPrefix: { type: 'array', items: { type: 'string' } },
              },
              required: ['program'],
              additionalProperties: false,
            },
          },
          auto: { type: 'boolean' },
          sealKind: { type: 'string', enum: ['mk', 'write-key-v1'] },
          pending: {
            type: 'boolean',
            description: 'Auto-captured and not yet authorized for any host or program.',
          },
          meta: { description: 'Provenance metadata, or null.' },
          uses: { type: 'integer' },
          createdAt: { type: 'integer' },
          updatedAt: { type: 'integer' },
          lastUsedAt: {
            description: 'Unix epoch milliseconds of the last use, or null.',
          },
        },
        required: [
          'id',
          'name',
          'allowlist',
          'commandAllowlist',
          'auto',
          'sealKind',
          'pending',
          'meta',
          'uses',
          'createdAt',
          'updatedAt',
        ],
        additionalProperties: false,
      },
    },
  },
  ['entries'],
)

const VAULT_ADD_OUTPUT = vaultOutputSchema(
  {
    id: { type: 'string', description: 'New entry id.' },
    placeholder: {
      type: 'string',
      description: 'Placeholder that references the entry, `{{vault:<id>}}`.',
    },
  },
  ['id', 'placeholder'],
)

const VAULT_ROTATE_OUTPUT = vaultOutputSchema(
  {
    id: { type: 'string' },
    placeholder: { type: 'string' },
  },
  ['id', 'placeholder'],
)

const VAULT_DELETE_OUTPUT = vaultOutputSchema(
  {
    id: { type: 'string' },
    deleted: { type: 'boolean', description: 'Whether the entry existed and was removed.' },
  },
  ['id', 'deleted'],
)

const VAULT_USE_PARAMETERS = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Vault entry holding the secret.' },
    url: {
      type: 'string',
      description: 'Absolute http(s) URL; `{{secret}}` is substituted after the allowlist check.',
    },
    method: {
      type: 'string',
      enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      description: 'HTTP method; defaults to GET.',
    },
    headers: {
      type: 'object',
      description: 'Extra request headers; `{{secret}}` is substituted in values.',
    },
  },
  required: ['id', 'url'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const VAULT_USE_OUTPUT = vaultOutputSchema(
  {
    status: { type: 'integer', description: 'HTTP status code.' },
    host: { type: 'string' },
    contentType: { type: 'string' },
    bodyExcerpt: {
      type: 'string',
      description: 'At most 64 KiB of the response body, with the secret redacted.',
    },
    truncated: { type: 'boolean' },
  },
  ['status', 'host', 'bodyExcerpt', 'truncated'],
)

const VAULT_REVEAL_OUTPUT = vaultOutputSchema(
  { secret: { type: 'string', description: 'The plaintext secret, after user approval.' } },
  ['secret'],
)

const VAULT_EXPORT_PARAMETERS = {
  type: 'object',
  properties: {
    passphrase: {
      type: 'string',
      description: 'New passphrase protecting the exported blob; required to import it later.',
    },
  },
  required: ['passphrase'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const VAULT_EXPORT_OUTPUT = vaultOutputSchema(
  {
    blob: { type: 'string', description: 'Base64 AES-256-GCM export envelope, no plaintext.' },
    entries: { type: 'integer', description: 'Number of exported entries.' },
  },
  ['blob', 'entries'],
)

const VAULT_IMPORT_PARAMETERS = {
  type: 'object',
  properties: {
    blob: { type: 'string', description: 'Base64 blob produced by vault_export.' },
    passphrase: { type: 'string', description: 'Passphrase the blob was exported with.' },
  },
  required: ['blob', 'passphrase'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const VAULT_IMPORT_OUTPUT = vaultOutputSchema(
  {
    imported: { type: 'integer' },
    skipped: { type: 'integer', description: 'Entries already present by id or fingerprint.' },
  },
  ['imported', 'skipped'],
)

const VAULT_EXEC_PARAMETERS = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Vault entry holding the secret.' },
    argv: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Program and arguments. argv[0] is an absolute path or a program on PATH; no shell is used and {{secret}} is never substituted in arguments.',
    },
    inject: {
      type: 'string',
      enum: ['env', 'stdin', 'file'],
      description:
        'How the secret reaches the program: an environment variable (default), stdin, or a short-lived 0600 file referenced by {{vaultFile}}.',
    },
    envName: {
      type: 'string',
      description: 'Environment variable used with inject=env; defaults to VAULT_SECRET.',
    },
    cwd: { type: 'string', description: 'Working directory of the child process.' },
    timeoutMs: {
      type: 'integer',
      description: 'Timeout in milliseconds; defaults to the configured default.',
    },
  },
  required: ['id', 'argv'],
  additionalProperties: false,
} satisfies JsonSchemaNode

const VAULT_EXEC_OUTPUT = vaultOutputSchema(
  {
    exitCode: { description: 'Exit code, or null when the process was signalled.' },
    signal: { description: 'Signal that terminated the process, or null.' },
    stdout: { type: 'string', description: 'Bounded stdout with the secret redacted.' },
    stderr: { type: 'string', description: 'Bounded stderr with the secret redacted.' },
    truncated: { type: 'boolean' },
    program: { type: 'string', description: 'Resolved absolute program path.' },
    durationMs: { type: 'integer' },
  },
  ['exitCode', 'signal', 'stdout', 'stderr', 'truncated', 'program', 'durationMs'],
)

/** Parse tool arguments into an object, rejecting anything else. */
function vaultArgs(args: unknown): Record<string, unknown> {
  if (!isRecord(args)) throw new VaultEntryError('invalid-argument')
  return args
}

function vaultStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new VaultEntryError('invalid-argument')
  }
  return value
}

function vaultOptionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new VaultEntryError('invalid-argument')
  }
  return value
}

function vaultOptionalRecord(
  args: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new VaultEntryError('invalid-argument')
  return value
}

function vaultHeadersArg(args: Record<string, unknown>): Record<string, string> | undefined {
  const value = args.headers
  if (value === undefined) return undefined
  if (!isRecord(value) || Object.values(value).some((entry) => typeof entry !== 'string')) {
    throw new VaultEntryError('invalid-argument')
  }
  return value as Record<string, string>
}

/** Largest label fragment an audit row records, in characters. */
const MAX_AUDIT_LABEL_CHARS = 120

/**
 * Make a model-supplied label safe to write into an audit row.
 *
 * The label is untrusted text: control characters could reflow a log view and a
 * model may have pasted a credential into the label by mistake. The value is
 * stripped of control characters, run through the shared secret scanner and
 * length-capped before it is audited; the stored entry name keeps the original
 * label (the settings UI shows it, not the model). No secret is returned.
 *
 * @param label Raw label from the tool arguments.
 * @returns A printable, redacted, bounded label.
 */
function auditLabel(label: string): string {
  const cleaned = redactSecrets(label.replace(/[\u0000-\u001f\u007f]/g, ' ')).trim()
  return cleaned.length <= MAX_AUDIT_LABEL_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_AUDIT_LABEL_CHARS - 3)}...`
}

/** Map any vault failure to the stable code the tool result reports. */
function vaultErrorCode(error: unknown): string {
  if (error instanceof VaultError) {
    if (error.code === 'locked') return 'vault-locked'
    if (error.code === 'write-unavailable') return 'vault-write-unavailable'
    return 'vault-error'
  }
  if (error instanceof VaultExecError) return error.code
  if (error instanceof VaultUseError) return error.code
  if (error instanceof VaultApprovalError) return error.code
  if (error instanceof VaultExportError) return error.code
  if (error instanceof VaultEntryError) return error.code
  if (error instanceof VaultCryptoError) return 'entry-unreadable'
  if (error instanceof RangeError) return 'secret-too-large'
  return 'vault-error'
}

/** Metadata-only projection of one entry; never ciphertext or a secret. */
function publicVaultEntry(row: VaultRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    allowlist: row.allowlist,
    commandAllowlist: row.commandAllowlist,
    auto: row.auto,
    sealKind: row.sealKind,
    pending:
      row.auto && row.allowlist.length === 0 && row.commandAllowlist.length === 0,
    meta: row.meta,
    uses: row.uses,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUsedAt: row.lastUsedAt,
  }
}

/** Execution context fields the vault tools read (agent, call id, cancellation). */
interface VaultToolExec {
  agent?: unknown
  callId?: string
  signal?: AbortSignal
}

/**
 * Build the eight vault tools.
 *
 * Every tool returns `{ok: false, error}` instead of throwing, and a disabled or
 * locked vault is reported as `vault-disabled` / `vault-locked`. Results never
 * carry a secret except `vault_reveal` after an explicit approval.
 *
 * @param db Open memory database.
 * @param options Runtime, approval service, fetch, clock and audit overrides.
 * @returns Tool definitions; empty when no vault options were supplied.
 */
export function createVaultTools(
  db: DatabaseSync,
  options: VaultToolsOptions,
): ToolDefinition[] {
  const now = options.now ?? nowMs
  const audit = options.audit ?? vaultAuditSink(db)
  const runtime = options.runtime === null ? null : options.runtime

  /**
   * Resolve the approval service for one call.
   *
   * A resolver is re-run on every execution so a service mounted after this
   * plugin applied is still found (R17a). A throwing lookup fails closed, which
   * is the same result as a host without the service.
   *
   * @returns The approval service, or `undefined`.
   */
  function approvalNow(): VaultApproval | undefined {
    try {
      return typeof options.approval === 'function' ? options.approval() : options.approval
    } catch {
      return undefined
    }
  }

  /** Run one tool body with the disabled/locked/failed mapping. */
  async function guard(
    body: (runtime: VaultRuntime) => Promise<unknown> | unknown,
  ): Promise<unknown> {
    if (runtime === null) return { ok: false, error: 'vault-disabled' }
    try {
      // One check for every vault tool: a locked vault must report the same
      // code no matter which entry point the model used (R16a).
      if (!runtime.isUnlocked()) throw new VaultError('locked')
      return await body(runtime)
    } catch (error) {
      return { ok: false, error: vaultErrorCode(error) }
    }
  }

  /**
   * Ask for approval of one data-destroying or data-disclosing operation.
   *
   * `vault_export` reveals every stored secret and `vault_delete` destroys one;
   * both are model-callable, so both ask on every call exactly like reveal
   * (R17a). Both the grant and the refusal are audited without a secret; the
   * operation itself writes its own audit row after a grant.
   *
   * @param action Audit/tool name (`vault_export` or `vault_delete`).
   * @param exec Tool execution context: agent, call id and signal.
   * @param reason Value-free explanation shown in the prompt.
   * @param entryId Entry the question is about, when there is one.
   * @returns `null` after a grant, or the failure result to return.
   */
  async function approvedOrFailure(
    action: 'vault_export' | 'vault_delete',
    exec: VaultToolExec,
    reason: string,
    entryId?: string,
  ): Promise<{ ok: false; error: string } | null> {
    const detailBase = entryId === undefined ? {} : { id: entryId }
    const approval = approvalNow()
    try {
      await requestVaultApproval({
        ...(approval === undefined ? {} : { approval }),
        agent: exec.agent,
        toolName: action,
        ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
        reason,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
    } catch (error) {
      if (error instanceof VaultApprovalError) {
        audit({
          action,
          memoryId: entryId ?? null,
          at: now(),
          detail: { ...detailBase, outcome: error.code, ok: false, error: error.code },
        })
        return { ok: false, error: error.code }
      }
      throw error
    }
    // The grant is itself an auditable decision; the operation adds its own row.
    audit({
      action,
      memoryId: entryId ?? null,
      at: now(),
      detail: { ...detailBase, outcome: 'allowed-once', ok: true },
    })
    return null
  }

  const tools: ToolDefinition[] = [
    {
      name: 'vault_add',
      description:
        'Store one credential in the encrypted vault and return its id and {{vault:<id>}} placeholder. Call it as soon as a credential appears in the conversation or tool output, before writing it anywhere else; it works even while the vault is locked. The secret never appears in the result, the model context or any log. The user authorizes hosts (vault_use) and programs (vault_exec) for the entry in the Vault page; propose them with proposedUse.',
      parameters: VAULT_ADD_PARAMETERS,
      output: {
        schema: VAULT_ADD_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; id?: string }
          if (result !== null && typeof result === 'object' && result.ok === false) return text(value)
          return text(`Stored vault entry ${result.id}`)
        },
      },
      async execute(args: unknown): Promise<unknown> {
        if (runtime === null) return { ok: false, error: 'vault-disabled' }
        try {
          const record = vaultArgs(args)
          // R17b: the allowlist is user-authoritative. The model cannot create
          // an entry that already authorizes a host; a model-created (or
          // auto-captured) entry always starts with `[]` and refuses vault_use
          // until the user adds a host in the settings UI.
          if (record.allowlist !== undefined) throw new VaultEntryError('invalid-argument')
          const label = vaultStringArg(record, 'label')
          const secret = vaultStringArg(record, 'secret')
          const meta = vaultOptionalRecord(record, 'meta')
          const proposedUse = vaultOptionalRecord(record, 'proposedUse')
          assertEntrySize(secret, runtime.cfg.maxEntryBytes ?? 65536)
          const at = now()
          const id = newVaultId()
          const aad = vaultEntryAad(id)
          const entryMeta: Record<string, unknown> = { ...(meta ?? {}) }
          if (proposedUse !== undefined) entryMeta.proposedUse = proposedUse
          const storedMeta = Object.keys(entryMeta).length === 0 ? null : entryMeta
          if (runtime.isUnlocked()) {
            const fingerprint = fingerprintVaultSecret(runtime, secret)
            // The same secret is one entry: reuse the existing id and count the
            // call as a use, exactly like automatic capture does.
            if (fingerprint !== null) {
              const existing = findByFingerprint(db, fingerprint)
              if (existing !== null) {
                touchVaultEntry(db, existing.id, at)
                audit({
                  action: 'vault_add',
                  memoryId: existing.id,
                  at,
                  detail: { id: existing.id, label: auditLabel(label), deduplicated: true },
                })
                return { ok: true, id: existing.id, placeholder: makePlaceholder(existing.id) }
              }
            }
            const blob = runtime.sealEntry(secret, aad)
            addVaultEntry(db, {
              id,
              name: label,
              ciphertext: blob.ciphertext,
              nonce: blob.nonce,
              tag: blob.tag,
              allowlist: [],
              auto: false,
              fingerprint,
              sealKind: 'mk',
              meta: storedMeta,
              createdAt: at,
              updatedAt: at,
            })
            audit({
              action: 'vault_add',
              memoryId: id,
              at,
              detail: { id, label: auditLabel(label), deduplicated: false, sealed: 'mk' },
            })
            return { ok: true, id, placeholder: makePlaceholder(id) }
          }
          // v0.8.1: a locked vault with a usable write key can still accept a
          // new secret. The entry cannot be deduplicated (no fingerprint) or
          // read until the next unlock. No write key is `write-unavailable`
          // (not `locked`): the vault is fine, only this capability is missing.
          if (typeof runtime.sealWhileLocked !== 'function') {
            throw new VaultError('write-unavailable')
          }
          const blob = await runtime.sealWhileLocked(secret, aad)
          addVaultEntry(db, {
            id,
            name: label,
            ciphertext: blob.ciphertext,
            nonce: blob.nonce,
            tag: blob.tag,
            allowlist: [],
            auto: false,
            fingerprint: null,
            sealKind: 'write-key-v1',
            epk: blob.epk,
            meta: storedMeta,
            createdAt: at,
            updatedAt: at,
          })
          audit({
            action: 'vault_add',
            memoryId: id,
            at,
            detail: {
              id,
              label: auditLabel(label),
              deduplicated: false,
              sealed: 'write-key-v1',
            },
          })
          return { ok: true, id, placeholder: makePlaceholder(id) }
        } catch (error) {
          return { ok: false, error: vaultErrorCode(error) }
        }
      },
    },
    {
      name: 'vault_list',
      description:
        'List vault entries with their labels, allowlists, program grants, seal kind and pending-authorization flag. Works while locked. Never returns a secret or ciphertext.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      } satisfies JsonSchemaNode,
      output: { schema: VAULT_LIST_OUTPUT, render: (_args, value) => text(value) },
      async execute(): Promise<unknown> {
        // Listing metadata needs no key; a locked vault still shows what it
        // holds, including its pending authorizations.
        if (runtime === null) return { ok: false, error: 'vault-disabled' }
        try {
          return { ok: true, entries: listVaultEntries(db).map(publicVaultEntry) }
        } catch (error) {
          return { ok: false, error: vaultErrorCode(error) }
        }
      },
    },
    {
      name: 'vault_rotate',
      description:
        'Re-encrypt one vault entry with a fresh nonce. The secret and its id stay the same; the returned placeholder is unchanged.',
      parameters: VAULT_ID_PARAMETERS,
      output: {
        schema: VAULT_ROTATE_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; id?: string }
          if (result !== null && typeof result === 'object' && result.ok === false) return text(value)
          return text(`Rotated vault entry ${result.id}`)
        },
      },
      async execute(args: unknown): Promise<unknown> {
        return guard(async (vault) => {
          const id = vaultStringArg(vaultArgs(args), 'id')
          const row = getVaultEntry(db, id)
          if (row === null) throw new VaultEntryError('not-found')
          const secret = openEntryForRow(vault, row)
          const blob = vault.sealEntry(secret, vaultEntryAad(id))
          updateVaultEntry(db, id, {
            ciphertext: blob.ciphertext,
            nonce: blob.nonce,
            tag: blob.tag,
            // A rotate always re-seals under the master key, so the entry must
            // stop being a write-key row.
            sealKind: 'mk',
            epk: null,
            updatedAt: now(),
          })
          audit({ action: 'vault_rotate', memoryId: id, at: now(), detail: { id } })
          return { ok: true, id, placeholder: makePlaceholder(id) }
        })
      },
    },
    {
      name: 'vault_delete',
      description:
        'Permanently delete one vault entry after the DSH user approves the call. The operation is idempotent.',
      parameters: VAULT_ID_PARAMETERS,
      output: {
        schema: VAULT_DELETE_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; id?: string; deleted?: boolean }
          if (result !== null && typeof result === 'object' && result.ok === false) return text(value)
          return text(result.deleted ? `Deleted vault entry ${result.id}` : `Vault entry ${result.id} not found`)
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        return guard(async () => {
          const id = vaultStringArg(vaultArgs(args), 'id')
          // R17a: deletion destroys data, so the model-callable path asks every
          // time; `removeVaultEntry` is the no-prompt operation the T16 UI uses.
          const denied = await approvedOrFailure(
            'vault_delete',
            exec,
            `vault entry ${id} deletion destroys the stored secret`,
            id,
          )
          if (denied !== null) return denied
          const result = removeVaultEntry({ db, audit, now }, id)
          return { ok: true, id: result.id, deleted: result.deleted }
        })
      },
    },
    {
      name: 'vault_use',
      description:
        'Send one HTTP(S) request that carries a vault secret, substituted for {{secret}} in the URL or header values. The host must be listed in the entry allowlist, redirects are not followed, the timeout is 10 seconds and at most 64 KiB of the response is read. Returns a redacted response summary, never the secret.',
      parameters: VAULT_USE_PARAMETERS,
      output: { schema: VAULT_USE_OUTPUT, render: (_args, value) => text(value) },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        return guard(async (vault) => {
          const record = vaultArgs(args)
          const id = vaultStringArg(record, 'id')
          const url = vaultStringArg(record, 'url')
          const method = vaultOptionalStringArg(record, 'method')
          const headers = vaultHeadersArg(record)
          const result = await httpVaultUse(
            {
              db,
              runtime: vault,
              ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
              ...(options.use === undefined ? {} : { options: options.use }),
              now,
              audit,
            },
            {
              id,
              url,
              ...(method === undefined ? {} : { method }),
              ...(headers === undefined ? {} : { headers }),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            },
          )
          return { ok: true, ...result }
        })
      },
    },
    {
      name: 'vault_reveal',
      description:
        'Reveal one vault secret in plaintext. The DSH user must approve every single call; the plaintext appears only in this tool result. Prefer vault_use when the secret is meant for an HTTP request.',
      parameters: VAULT_ID_PARAMETERS,
      output: { schema: VAULT_REVEAL_OUTPUT, render: (_args, value) => text(value) },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        return guard(async (vault) => {
          const id = vaultStringArg(vaultArgs(args), 'id')
          const approval = approvalNow()
          const secret = await revealVaultEntry(
            {
              db,
              runtime: vault,
              ...(approval === undefined ? {} : { approval }),
              agent: exec.agent,
              toolName: 'vault_reveal',
              ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
              ...(exec.signal === undefined ? {} : { signal: exec.signal }),
              now,
              audit,
            },
            id,
          )
          return { ok: true, secret }
        })
      },
    },
    {
      name: 'vault_export',
      description:
        'Export every vault entry as a base64 AES-256-GCM blob protected by a new passphrase, after the DSH user approves the call. The blob contains no plaintext and can be imported on another machine with vault_import.',
      parameters: VAULT_EXPORT_PARAMETERS,
      output: {
        schema: VAULT_EXPORT_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; entries?: number }
          if (result !== null && typeof result === 'object' && result.ok === false) return text(value)
          return text(`Exported ${result.entries} vault entries`)
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        return guard(async (vault) => {
          const passphrase = vaultStringArg(vaultArgs(args), 'passphrase')
          // R17a: an export blob is every secret under an offline-crackable
          // passphrase, so the model-callable path asks on every call.
          const denied = await approvedOrFailure(
            'vault_export',
            exec,
            'a vault export discloses every stored secret under one passphrase',
          )
          if (denied !== null) return denied
          const exported = await exportVault({
            db,
            runtime: vault,
            passphrase,
            now,
            audit,
            ...(exec.signal === undefined ? {} : { signal: exec.signal }),
            ...(options.scrypt === undefined ? {} : { scrypt: options.scrypt }),
          })
          return { ok: true, blob: exported.blob, entries: exported.entries }
        })
      },
    },
    {
      name: 'vault_import',
      description:
        'Import an encrypted vault export blob. Entries already present by id or by secret fingerprint are skipped; the counts are reported without any secret.',
      parameters: VAULT_IMPORT_PARAMETERS,
      output: {
        schema: VAULT_IMPORT_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; imported?: number; skipped?: number }
          if (result !== null && typeof result === 'object' && result.ok === false) return text(value)
          return text(`Imported ${result.imported} vault entries, skipped ${result.skipped}`)
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        return guard(async (vault) => {
          const record = vaultArgs(args)
          const blob = vaultStringArg(record, 'blob')
          const passphrase = vaultStringArg(record, 'passphrase')
          const imported = await importVault({
            db,
            runtime: vault,
            passphrase,
            blob,
            now,
            audit,
            ...(options.importLimits === undefined ? {} : { limits: options.importLimits }),
            ...(exec.signal === undefined ? {} : { signal: exec.signal }),
          })
          return { ok: true, imported: imported.imported, skipped: imported.skipped }
        })
      },
    },
  ]
  if (options.exec?.enabled === true) {
    tools.push({
      name: 'vault_exec',
      description:
        'Run one local program authorized for this vault entry. The secret is injected through an environment variable, stdin or a short-lived file and never appears in argv, output, the audit row or the model context. Only the exact program and argument prefix the user granted is accepted; interpreters are refused. Use vault_use for HTTP instead.',
      parameters: VAULT_EXEC_PARAMETERS,
      output: {
        schema: VAULT_EXEC_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; exitCode?: number | null; stdout?: string; stderr?: string }
          if (result !== null && typeof result === 'object' && result.ok === false) return text(value)
          const stdout = typeof result.stdout === 'string' && result.stdout !== '' ? `\n${result.stdout}` : ''
          const stderr = typeof result.stderr === 'string' && result.stderr !== '' ? `\n[stderr]\n${result.stderr}` : ''
          return text(`vault_exec exited ${String(result.exitCode)}${stdout}${stderr}`)
        },
      },
      async execute(args: unknown): Promise<unknown> {
        return guard(async (vault) => {
          const record = vaultArgs(args)
          const argv = record.argv
          if (!Array.isArray(argv)) throw new VaultEntryError('invalid-argument')
          const input: VaultExecInput = {
            id: vaultStringArg(record, 'id'),
            argv: argv as string[],
            ...(typeof record.inject === 'string' ? { inject: record.inject as VaultExecInput['inject'] } : {}),
            ...(typeof record.envName === 'string' ? { envName: record.envName } : {}),
            ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {}),
            ...(typeof record.timeoutMs === 'number' ? { timeoutMs: record.timeoutMs } : {}),
          }
          const result = await execVaultEntry(
            {
              db,
              runtime: vault,
              config: options.exec ?? {},
              now,
              audit,
            },
            input,
          )
          return { ok: true, ...result }
        })
      },
    })
  }
  return tools
}


/**
 * @param db Open memory database.
 * @param options Optional retrieval service and provider configuration flags.
 * @returns Definitions for `memory_save`, `memory_get`, `memory_delete`,
 *   `memory_pin`, `memory_unpin`, `memory_restore`, `memory_search`,
 *   `memory_stats`, `memory_reindex`, `memory_export` and `memory_import`.
 */
export function createMemoryTools(
  db: DatabaseSync,
  options: MemoryToolsOptions = {},
): ToolDefinition[] {
  const dataDir = options.dataDir ?? resolveDataDir('')

  const policyFor = (exec: VaultToolExec): ActorPolicy => resolveActorPolicy(exec.agent, options.access, {
    writeProjectOnly: options.writeProjectOnly,
    subagentIncludeUser: options.subagentIncludeUser,
    ...(options.actor === undefined ? {} : { actor: options.actor }),
  })

  /** Refusals are audited without arguments, memory text or secrets. */
  const deny = (action: string, exec: VaultToolExec, error: unknown): never => {
    auditData({ action, at: nowMs(), detail: { outcome: 'access-denied', ok: false } })
    throw error
  }

  const authorize = (action: string, exec: VaultToolExec, capability?: 'delete' | 'update' | 'import' | 'export'): ActorPolicy => {
    const policy = policyFor(exec)
    try {
      if (capability !== undefined) requireCapability(policy, capability)
    } catch (error) {
      return deny(action, exec, new AccessDeniedError(error instanceof Error ? error.message : String(error)))
    }
    return policy
  }

  /** Re-read and authorize under the write lock so lifecycle checks cannot race a concurrent mutation. */
  const lifecycleWrite = (
    action: string,
    exec: VaultToolExec,
    id: string,
    write: (row: MemoryRow | undefined) => unknown,
  ): unknown => {
    const policy = authorize(action, exec, 'update')
    let denial: unknown
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = getMemory(db, id)
      if (row !== undefined) {
        try {
          assertLifecycleWrite(policy, row)
        } catch (error) {
          denial = error
        }
        if (denial !== undefined) throw denial
      }
      const result = write(row)
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The original failure is the one to report.
      }
      if (denial !== undefined) return deny(action, exec, denial)
      throw error
    }
  }

  /** Append one data-tool audit row; a failed audit never fails the tool. */
  const auditData = (entry: Parameters<VaultAuditSink>[0]): void => {
    try {
      if (options.audit !== undefined) {
        options.audit(entry)
        return
      }
      recordAudit(db, {
        actor: 'tool',
        action: entry.action,
        memoryId: entry.memoryId ?? null,
        ...(entry.detail === undefined ? {} : { detail: entry.detail }),
        ...(entry.at === undefined ? {} : { at: entry.at }),
      })
    } catch {
      // The audit trail is observability, not a precondition of the action.
    }
  }

  /**
   * Ask for approval of one `memory_export` that carries vault secrets.
   *
   * Mirrors the vault tools' `approvedOrFailure` (R17a): exactly one
   * `allowed-once` grant, a resolver read at call time, the caller's signal
   * forwarded and both outcomes audited without a secret. A missing service
   * fails closed, and the export never starts before the grant.
   *
   * @param exec Tool execution context: agent, call id and signal.
   * @returns `null` after a grant, or the failure result to return.
   */
  async function approvedVaultExport(exec: VaultToolExec): Promise<DataToolFailure | null> {
    let approval: VaultApproval | undefined
    try {
      approval =
        typeof options.approval === 'function' ? options.approval() : options.approval
    } catch {
      approval = undefined
    }
    const at = nowMs()
    try {
      await requestVaultApproval({
        ...(approval === undefined ? {} : { approval }),
        agent: exec.agent,
        toolName: 'memory_export',
        ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
        reason: 'a backup with vault secrets discloses every stored secret under one passphrase',
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
    } catch (error) {
      if (error instanceof VaultApprovalError) {
        auditData({
          action: 'memory_export',
          at,
          detail: { includeVault: true, outcome: error.code, ok: false, error: error.code },
        })
        return dataFailure(error.code, 'the vault secret disclosure was not approved')
      }
      // Not an approval decision: surface the Host/approval-service error exactly
      // as `vault_export`/`vault_delete` do instead of reporting approval-denied.
      throw error
    }
    auditData({
      action: 'memory_export',
      at,
      detail: { includeVault: true, outcome: 'allowed-once', ok: true },
    })
    return null
  }

  const tools: ToolDefinition[] = [
    {
      name: 'memory_save',
      description:
        'Store one long-term memory that should survive this session. Use a short l0 summary and a structured l1 overview; set l2 only when the source cannot be revisited.',
      parameters: SAVE_PARAMETERS,
      output: {
        schema: SAVE_OUTPUT,
        render: (_args, value) => text(`Saved memory ${(value as { id: string }).id}`),
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const policy = authorize('memory_save', exec)
        const record = requireRecord(args)
        const input = redactSaveInput(parseSaveArgs(args))
        // A decision may only come from extraction, where the attribution guard has
        // checked that the user actually said it. Accepting one here makes that guard a
        // formality: the row is stored, and the next turn reads it back from the
        // injected block as consent. The schema no longer offers the kind; this refuses
        // it at the trust boundary as well.
        if (input.kind === 'decision') {
          throw new Error(
            "a decision cannot be stored directly: it is recorded from the user's own turn by extraction, not written by the agent",
          )
        }
        const pin = parsePinFlag(record)
        try {
          assertModelSave(policy, input)
        } catch (error) {
          return deny('memory_save', exec, error)
        }
        if (policy.restricted && input.projectKey !== undefined && input.projectKey !== null &&
          !policy.projectKeys.includes(input.projectKey)) {
          return deny('memory_save', exec, new Error('access denied: projectKey is outside this actor\'s projects'))
        }
        if (pin) {
          // One shared predicate keeps the pre-insert error in step with the
          // authoritative refusal inside pinMemory.
          const refusal = pinRefusalReason(input.scope, input.kind)
          if (refusal !== null) throw new Error(`argument "pin" is not allowed: ${refusal}`)
        }
        if (options.writeProjectOnly === true && input.scope !== 'project') {
          throw new Error('this profile may only write project-scoped memories')
        }
        // The embedding is computed before the write (and before the pin
        // transaction opens) so a slow provider never holds the write lock.
        const embedding = await embeddingForSave(options.embedder?.() ?? null, input)
        if (!pin) {
          return {
            id:
              embedding === undefined
                ? saveMemory(db, input)
                : saveMemoryWithVector(db, input, embedding.bytes, embedding.signature),
          }
        }

        // Saving and pinning is one user-visible action: a failure between the
        // two statements must not leave a row the caller believes is pinned.
        db.exec('BEGIN IMMEDIATE')
        try {
          const id =
            embedding === undefined
              ? saveMemory(db, input)
              : saveMemoryWithVector(db, input, embedding.bytes, embedding.signature)
          if (!pinMemory(db, id, nowMs(), { mode: 'decaying' })) {
            // Scope and kind were checked above, so a fresh row is always
            // pinnable; a false here is a contract violation, not a no-op.
            throw new Error('argument "pin" could not pin the saved memory')
          }
          db.exec('COMMIT')
          return { id }
        } catch (error) {
          try {
            db.exec('ROLLBACK')
          } catch {
            // The original failure is the one to report.
          }
          throw error
        }
      },
    },
    {
      name: 'memory_get',
      description: 'Read one long-term memory by its id.',
      parameters: GET_PARAMETERS,
      output: {
        schema: GET_OUTPUT,
        render: (_args, value) => text(value),
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const record = requireRecord(args)
        const id = requireString(record, 'id')
        const includeEvidence = record.includeEvidence
        if (includeEvidence !== undefined && typeof includeEvidence !== 'boolean') {
          throw new Error('argument "includeEvidence" must be a boolean')
        }
        const policy = authorize('memory_get', exec)
        const row = getMemory(db, id)
        if (row === undefined) return { found: false }
        try {
          assertRowAccess(policy, row)
        } catch (error) {
          return deny('memory_get', exec, error)
        }
        return { found: true, memory: publicMemory(row, includeEvidence === true) }
      },
    },
    {
      name: 'memory_delete',
      description: 'Permanently delete one long-term memory by its id.',
      parameters: DELETE_PARAMETERS,
      output: {
        schema: DELETE_OUTPUT,
        render: (_args, value) => {
          const result = value as { deleted: boolean; id: string }
          return text(result.deleted ? `Deleted memory ${result.id}` : `Memory ${result.id} not found`)
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const id = parseIdArgs(args)
        const result = deleteMemoryWithPolicy(db, id, nowMs(), { policy: authorize('memory_delete', exec, 'delete') })
        return { deleted: result.deleted, id }
      },
    },
    {
      name: 'memory_pin',
      description:
        'Pin one long-term memory at L1: it is injected automatically and exempt from every automatic tier change (demotion and forgetting). An archived memory is restored to active. Use memory_unpin to release it.',
      parameters: PIN_PARAMETERS,
      output: {
        schema: PIN_OUTPUT,
        render: (_args, value) => {
          const result = value as { pinned: boolean; id: string }
          return text(
            result.pinned ? `Pinned memory ${result.id}` : `Memory ${result.id} not found`,
          )
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const record = requireRecord(args)
        const id = requireString(record, 'id')
        return lifecycleWrite('memory_pin', exec, id, (row) => {
          if (row === undefined) return { pinned: false, id }
          if (pinMemory(db, id, nowMs(), parsePinOptions(record))) return { pinned: true, id }
          const reason = pinRefusalReason(row.scope, row.kind)
          throw new Error(`memory ${id} cannot be pinned${reason === null ? '' : `: ${reason}`}`)
        })
      },
    },
    {
      name: 'memory_unpin',
      description:
        'Release the pin of one long-term memory so the automatic tier rules apply to it again. It stays at its current tier until the next evaluation.',
      parameters: UNPIN_PARAMETERS,
      output: {
        schema: PIN_OUTPUT,
        render: (_args, value) => text(`Unpinned memory ${(value as { id: string }).id}`),
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const id = parseIdArgs(args)
        return lifecycleWrite('memory_unpin', exec, id, (row) => {
          if (unpinMemory(db, id, nowMs())) return { pinned: false, id }
          // A missing id, or a row that is already unpinned, is a no-op with the
          // same resulting state as a success: the memory is not pinned. An
          // existing index row is refused instead.
          if (row === undefined) return { pinned: false, id }
          const reason = unpinRefusalReason(row.kind)
          if (reason !== null) {
            throw new Error(`memory ${id} cannot be unpinned: ${reason}`)
          }
          return { pinned: false, id }
        })
      },
    },
    {
      name: 'memory_restore',
      description:
        'Restore one archived long-term memory: it becomes active again with its retrieval role derived from its project key, without becoming a pin. Project index rows are managed by the scanner and thread digest rows by the dream task, so both are refused.',
      parameters: RESTORE_PARAMETERS,
      output: {
        schema: RESTORE_OUTPUT,
        render: (_args, value) => text(`Restored memory ${(value as { id: string }).id}`),
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const id = parseIdArgs(args)
        return lifecycleWrite('memory_restore', exec, id, (row) => {
          if (restoreMemory(db, id, nowMs())) return { restored: true, id }
          if (row === undefined) throw new Error(`memory ${id} not found`)
          // An existing row may be unrestorable for a real reason; name it instead
          // of reporting "not found", which would read as a deleted memory.
          const reason = restoreRefusalReason(row.kind)
          if (reason !== null) throw new Error(`memory ${id} cannot be restored: ${reason}`)
          throw new Error(
            `memory ${id} cannot be restored: the memory is not archived (status: ${String(row.status ?? '')})`,
          )
        })
      },
    },
    {
      name: 'memory_update',
      description:
        'Correct one memory\'s classification without rewriting it: kind, scope/projectKey, importance, role or visibility. Content is not editable here. Use this instead of delete-and-re-save, which would break memory links and lose hit history. "decision" cannot be set: only extraction creates one, after the user has actually decided.',
      parameters: UPDATE_PARAMETERS,
      output: {
        schema: UPDATE_OUTPUT,
        render: (_args, value) => {
          const row = value as { id: string; kind: string; scope: string; visibility: string }
          return text(
            `Updated memory ${row.id}: kind=${row.kind} scope=${row.scope} visibility=${row.visibility}`,
          )
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const policy = authorize('memory_update', exec, 'update')
        const record = (args ?? {}) as Record<string, unknown>
        const id = parseIdArgs(args)
        const before = getMemory(db, id)
        if (before === undefined) throw new Error(`memory ${id} not found`)
        const nextScope = typeof record.scope === 'string' ? record.scope : before.scope
        const requestedKey = typeof record.projectKey === 'string' ? record.projectKey : before.projectKey
        const next = {
          scope: nextScope,
          projectKey: nextScope === 'project' ? requestedKey : null,
          visibility: typeof record.visibility === 'string' ? record.visibility : before.visibility,
        }
        try {
          assertModelUpdate(policy, before, next)
          if (policy.actor === 'model' && record.visibility === 'global') {
            throw new Error('model cannot set visibility=global')
          }
        } catch (error) {
          return deny('memory_update', exec, error)
        }
        const updated = updateMemoryFields(
          db,
          id,
          {
            ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
            ...(typeof record.scope === 'string' ? { scope: record.scope } : {}),
            ...(typeof record.projectKey === 'string' ? { projectKey: record.projectKey } : {}),
            ...(typeof record.importance === 'number' ? { importance: record.importance } : {}),
            ...(typeof record.role === 'string' ? { role: record.role as MemoryRole } : {}),
            ...(typeof record.visibility === 'string'
              ? { visibility: record.visibility }
              : {}),
          },
          nowMs(),
          { policy },
        )
        try {
          assertModelUpdate(policy, before, updated)
        } catch (error) {
          return deny('memory_update', exec, error)
        }
        return {
          id: updated.id,
          kind: updated.kind,
          scope: updated.scope,
          projectKey: updated.projectKey ?? '',
          importance: updated.importance,
          role: updated.role,
          visibility: updated.visibility,
        }
      },
    },
    {
      name: 'memory_search',
      description:
        'Search long-term memories by meaning and keywords. Searches L2 first and falls back to the L3 cold pool when nothing relevant matches; returned memories are recorded as hits. Use scope/kind/project/tier to narrow.',
      parameters: SEARCH_PARAMETERS,
      output: {
        schema: SEARCH_OUTPUT,
        render: (_args, value) => text(value),
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const policy = authorize('memory_search', exec)
        const input = parseSearchArgs(args)
        input.accessPolicy = policy
        const filter = input.filter ?? {}
        filter.scopes = intersectScopes(policy, filter.scopes)
        if (filter.scopes.length === 0) return { items: [], diagnostics: { tier: 'L2', degraded: false, reasons: [], l3Fallback: false, hasRelevantSignal: false, maxVectorScore: 0, l3Consulted: false, l3HasRelevantSignal: false, l3MaxVectorScore: 0, revivedFromL3: [], cold: 'off' } }
        if (filter.projectKey != null && policy.restricted && !policy.projectKeys.includes(filter.projectKey)) {
          return deny('memory_search', exec, new Error('access denied: project is outside this actor\'s projects'))
        }
        if (Object.keys(filter).length > 0) input.filter = filter
        const service = options.search
        if (service === undefined) {
          return {
            items: [],
            diagnostics: {
              tier: 'L2',
              degraded: true,
              reasons: ['memory search is unavailable: the retrieval pipeline is not configured'],
              l3Fallback: false,
              hasRelevantSignal: false,
              maxVectorScore: 0,
              l3Consulted: false,
              l3HasRelevantSignal: false,
              l3MaxVectorScore: 0,
              revivedFromL3: [],
              cold: 'off',
            },
          }
        }
        return await service.search(input)
      },
    },
    {
      name: 'memory_stats',
      description:
        'Report the long-term memories visible to this actor: total, tier and scope distribution, database size, overall degraded state, and whether embedding/rerank providers are configured.',
      parameters: STATS_PARAMETERS,
      output: {
        schema: STATS_OUTPUT,
        render: (_args, value) => text(value),
      },
      async execute(_args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const policy = authorize('memory_stats', exec)
        const counts = collectCounts(db, policy)
        const embeddingConfigured = options.providers?.embeddingConfigured ?? false
        const rerankConfigured = options.providers?.rerankConfigured ?? false
        return {
          ...counts,
          degraded: !embeddingConfigured || !rerankConfigured,
          embeddingConfigured,
          rerankConfigured,
        }
      },
    },
    {
      name: 'memory_reindex',
      description:
        'Recompute embeddings for active memories whose vector is missing or was produced by a different embedding model or dimension. This whole-store maintenance is limited to root/UI actors; restricted actors are refused. Project index rows are path pointers and are never embedded. Run it again for more rows; each run processes at most limit memories. Without a configured embedding provider, or when the provider call fails, it reports degraded=true with a reason instead of failing and keyword search keeps working.',
      parameters: MEMORY_REINDEX_PARAMETERS,
      output: {
        schema: MEMORY_REINDEX_OUTPUT,
        render: (_args, value) => {
          const result = value as {
            ok: boolean
            error?: string
            embedded?: number
            skipped?: number
            degraded?: boolean
            reason?: string
          }
          if (result.ok !== true) return text(`Memory reindex failed (${result.error})`)
          const note =
            result.degraded === true
              ? result.reason === 'embedding-failed'
                ? ' (degraded: the embedding provider failed)'
                : ' (degraded: no embedding provider is configured)'
              : ''
          return text(
            `Embedded ${result.embedded} memories (${result.skipped} already embedded for the active model)${note}`,
          )
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        const policy = authorize('memory_reindex', exec)
        if (policy.restricted) {
          return deny('memory_reindex', exec, new Error('access denied: memory reindex is limited to root/UI actors'))
        }
        const record = args === undefined ? {} : requireRecord(args)
        const limit = reindexLimit(record.limit)
        let embedder: Embedder | null = null
        try {
          embedder = options.embedder?.() ?? null
        } catch {
          // A provider that cannot even be constructed is a degradation, not a
          // failed tool: the memories are still fully readable through FTS.
          embedder = null
        }
        return await reindexMemories(db, limit, embedder)
      },
    },
    {
      name: 'memory_export',
      description:
        'Write the long-term memory store to one JSON file under <dataDir>/exports and return its path, counts and truncation warnings, never its content. The path must be a file name relative to that directory: absolute paths, ~, .. escapes and symlinked/junction paths are refused. A passphrase encrypts the whole document; the export is reduced (full text first) to stay under the 50 MiB import limit, with warnings. The export can contain sensitive memory text, so use a passphrase before moving it off this machine (an explicitly empty passphrase is rejected). Vault entry metadata is always exported; vault secrets require includeVault + passphrase + an unlocked vault and a per-call DSH approval, and even then only as a passphrase-encrypted blob. Ciphertext, nonces, tags, fingerprints and plaintext secrets are never exported.',
      parameters: MEMORY_EXPORT_PARAMETERS,
      output: {
        schema: MEMORY_EXPORT_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok: boolean; error?: string; path?: string; memories?: number }
          return text(
            result.ok
              ? `Exported ${result.memories} memories to ${result.path}`
              : `Memory export failed (${result.error})`,
          )
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        try {
          const policy = authorize('memory_export', exec, 'export')
          if (policy.restricted && policy.actor === 'model') {
            auditData({ action: 'memory_export', at: nowMs(), detail: { outcome: 'access-denied', ok: false } })
            return dataFailure('access-denied', 'whole-store backups are limited to root/UI actors')
          }
          const record = args === undefined ? {} : requireRecord(args)
          const requested = optionalString(record, 'path')
          const passphrase = optionalString(record, 'passphrase')
          const includeVault = record.includeVault
          if (includeVault !== undefined && typeof includeVault !== 'boolean') {
            throw new Error('argument "includeVault" must be a boolean')
          }
          // R17a: a backup that carries the vault secrets is the same
          // disclosure `vault_export` gates. The user-driven exportBackup
          // method stays prompt-free because this is the model-callable path.
          if (includeVault === true) {
            const denied = await approvedVaultExport(exec)
            if (denied !== null) return denied
          }
          let target: string
          try {
            // R18a: the model chooses a file name, never a location.
            target =
              requested === undefined ? defaultExportPath(dataDir) : exportPathOf(dataDir, requested)
          } catch (error) {
            return exportFailure(error)
          }
          const exported = await exportJson(
            db,
            {
              ...(passphrase === undefined ? {} : { passphrase }),
              ...(includeVault === undefined ? {} : { includeVault }),
              now: nowMs(),
            },
            vaultSeamsOf(options),
          )
          writeFileAtomic(target, exported.text)
          return {
            ok: true,
            path: target,
            bytes: exported.bytes,
            memories: exported.memories,
            links: exported.links,
            vaultEntries: exported.vaultEntries,
            encrypted: exported.encrypted,
            warnings: exported.warnings,
          }
        } catch (error) {
          return exportFailure(error)
        }
      },
    },
    {
      name: 'memory_import',
      description:
        'UI/internal-only whole-store restore: import a JSON document written by memory_export (or the UI backup). Every model actor, including a trusted root or subagent, is refused with access-denied; only UI and internal actors can run this tool. The path must be a file name relative to <dataDir>/exports: absolute paths, ~, .. escapes, Windows drive/UNC forms and symlinked/junction paths are refused with path-not-allowed, so only a backup file inside the plugin data directory can be read. merge upserts by id and leaves unrelated local memories alone; replace first clears memories, links and hits but never the vault. A whole-document encryption envelope is opened automatically with passphrase, and vault secrets are restored from their encrypted blob when the vault is unlocked. Vectors, hit history, audit rows and dream runs are not part of the document: keyword search works immediately after an import, and memory_reindex rebuilds the vectors. A locked vault or wrong secrets passphrase is reported as a partial result with warning entries, never as a silent success.',
      parameters: MEMORY_IMPORT_PARAMETERS,
      output: {
        schema: MEMORY_IMPORT_OUTPUT,
        render: (_args, value) => {
          const result = value as {
            ok: boolean
            error?: string
            imported?: number
            updated?: number
          }
          return text(
            result.ok
              ? `Imported ${result.imported} memories (${result.updated} updated)`
              : `Memory import failed (${result.error})`,
          )
        },
      },
      async execute(args: unknown, exec: VaultToolExec = {}): Promise<unknown> {
        try {
          const policy = authorize('memory_import', exec, 'import')
          if (policy.actor === 'model') {
            auditData({ action: 'memory_import', at: nowMs(), detail: { outcome: 'access-denied', ok: false } })
            return dataFailure('access-denied', 'whole-store restores are limited to UI/internal actors')
          }
          const record = requireRecord(args)
          const requested = requireString(record, 'path')
          const passphrase = optionalString(record, 'passphrase')
          const strategyValue = record.strategy
          if (strategyValue !== undefined && strategyValue !== 'merge' && strategyValue !== 'replace') {
            throw new Error('argument "strategy" must be "merge" or "replace"')
          }
          const strategy: 'merge' | 'replace' = strategyValue === 'replace' ? 'replace' : 'merge'
          // R18a: the model chooses a backup file inside <dataDir>/exports,
          // never a location. Every guard runs before the content is read.
          let source: string
          try {
            source = importPathOf(dataDir, requested)
          } catch (error) {
            if (error instanceof ImportPathError) return importFailure(error)
            throw error
          }
          let info
          try {
            info = statSync(source)
          } catch {
            return dataFailure('import-failed', 'the import file does not exist')
          }
          if (!info.isFile()) {
            return dataFailure('import-failed', 'the import path is not a regular file')
          }
          if (info.size > MAX_IMPORT_BYTES) {
            return dataFailure(
              'import-failed',
              `the import file exceeds the ${Math.floor(MAX_IMPORT_BYTES / (1024 * 1024))} MiB limit`,
            )
          }
          const content = readFileSync(source, 'utf8')
          const imported = await importJson(
            db,
            content,
            {
              strategy,
              ...(passphrase === undefined ? {} : { passphrase }),
              now: nowMs(),
            },
            vaultSeamsOf(options),
          )
          return { ok: true, ...imported }
        } catch (error) {
          return importFailure(error)
        }
      },
    },
  ]
  const guard = (tool: ToolDefinition): ToolDefinition => ({
    ...tool,
    async execute(...args: Parameters<ToolDefinition['execute']>): Promise<unknown> {
      if (options.isStopping?.()) throw new Error('memory plugin is stopping')
      options.onCallStart?.()
      try {
        return await tool.execute(...args)
      } finally {
        options.onCallEnd?.()
      }
    },
  })
  const guarded = tools.map(guard)
  if (options.vault === undefined) return guarded
  return [...guarded, ...createVaultTools(db, options.vault).map(guard)]
}

/**
 * Register the memory tools on the plugin context. The host auto-disposes each
 * registration with the plugin fiber.
 *
 * @param ctx Plugin context providing `ctx.tools`.
 * @param db Open memory database.
 * @param options Optional retrieval service and provider configuration flags.
 */
export function registerMemoryTools(
  ctx: Context,
  db: DatabaseSync,
  options: MemoryToolsOptions = {},
): void {
  for (const tool of createMemoryTools(db, options)) ctx.tools.register(tool)
}
