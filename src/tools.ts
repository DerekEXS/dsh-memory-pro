import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type { DatabaseSync } from 'node:sqlite'
import type { SearchInput, SearchOutput } from './retrieval/pipeline.ts'
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  deleteMemory,
  getMemory,
  saveMemory,
  type MemoryKind,
  type MemoryRow,
  type MemoryScope,
  type SaveMemoryInput,
} from './store/memories.ts'
import { pinMemory, unpinMemory } from './tiers.ts'
import { normalizeProjectKey } from './util/project-key.ts'
import { redactSecrets } from './util/redact.ts'
import { nowMs } from './util/time.ts'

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
      enum: [...MEMORY_KINDS],
      description: 'Memory kind.',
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
  properties: { id: { type: 'string', description: 'Memory id.' } },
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
        'Restrict to one pool: 2 = normal memories, 3 = cold storage. Omit to search L2 and fall back to L3.',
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
          provenance: { description: 'Source pointer, when the memory records one.' },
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
  if (Object.keys(filter).length > 0) input.filter = filter

  const tier = record.tier
  if (tier !== undefined) {
    if (tier === 2 || tier === 'L2') input.tier = 'L2'
    else if (tier === 3 || tier === 'L3') input.tier = 'L3'
    else throw new Error('argument "tier" must be 2 (L2) or 3 (L3)')
  }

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
): Pick<MemoryStats, 'total' | 'byTier' | 'byScope' | 'dbBytes'> {
  const totalRow = db.prepare('SELECT COUNT(*) AS total FROM memories').get()
  const total = countValue(totalRow?.total)

  const byTier: Record<string, number> = { '1': 0, '2': 0, '3': 0 }
  for (const row of db
    .prepare('SELECT tier AS tier, COUNT(*) AS total FROM memories GROUP BY tier')
    .all()) {
    byTier[String(row.tier)] = countValue(row.total)
  }

  const byScope: Record<string, number> = {}
  for (const scope of MEMORY_SCOPES) byScope[scope] = 0
  for (const row of db
    .prepare('SELECT scope AS scope, COUNT(*) AS total FROM memories GROUP BY scope')
    .all()) {
    byScope[String(row.scope)] = countValue(row.total)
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

/**
 * Redact a manually saved memory before it is stored.
 *
 * The extraction pipeline scans the conversation before the model sees it, but
 * `memory_save` is called directly by the agent with text that may quote a
 * credential from anywhere. The stored `l0`/`l1`/`l2` therefore pass the same
 * scanner: a secret becomes `[REDACTED:<pattern>]` instead of living in the
 * database (and in every later prompt or export).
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
  return input
}

function parseIdArgs(args: unknown): string {
  return requireString(requireRecord(args), 'id')
}

/** Public JSON projection of a memory row (the vector stays internal). */
function publicMemory(row: MemoryRow): Record<string, unknown> {
  return {
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    projectKey: row.projectKey,
    tier: row.tier,
    status: row.status,
    pinned: row.pinned,
    l0: row.l0,
    l1: row.l1,
    l2: row.l2,
    category: row.category,
    importance: row.importance,
    confidence: row.confidence,
    tags: row.tags,
    provenance: row.provenance,
    searchText: row.searchText,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastHitAt: row.lastHitAt,
    lastInjectedAt: row.lastInjectedAt,
    hitCount: row.hitCount,
    promoteScore: row.promoteScore,
    embeddingSignature: row.embeddingSignature,
  }
}

function text(value: unknown): Array<{ type: 'text'; text: string }> {
  const rendered = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return [{ type: 'text', text: rendered ?? String(value ?? '') }]
}

/**
 * Build the memory tools against one database connection.
 *
 * @param db Open memory database.
 * @param options Optional retrieval service and provider configuration flags.
 * @returns Definitions for `memory_save`, `memory_get`, `memory_delete`,
 *   `memory_search` and `memory_stats`.
 */
export function createMemoryTools(
  db: DatabaseSync,
  options: MemoryToolsOptions = {},
): ToolDefinition[] {
  return [
    {
      name: 'memory_save',
      description:
        'Store one long-term memory that should survive this session. Use a short l0 summary and a structured l1 overview; set l2 only when the source cannot be revisited.',
      parameters: SAVE_PARAMETERS,
      output: {
        schema: SAVE_OUTPUT,
        render: (_args, value) => text(`Saved memory ${(value as { id: string }).id}`),
      },
      async execute(args: unknown): Promise<unknown> {
        return { id: saveMemory(db, redactSaveInput(parseSaveArgs(args))) }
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
      async execute(args: unknown): Promise<unknown> {
        const row = getMemory(db, parseIdArgs(args))
        return row === undefined ? { found: false } : { found: true, memory: publicMemory(row) }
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
      async execute(args: unknown): Promise<unknown> {
        const id = parseIdArgs(args)
        return { deleted: deleteMemory(db, id), id }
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
      async execute(args: unknown): Promise<unknown> {
        const id = parseIdArgs(args)
        return { pinned: pinMemory(db, id, nowMs()), id }
      },
    },
    {
      name: 'memory_unpin',
      description:
        'Release the pin of one long-term memory so the automatic tier rules apply to it again. It stays at its current tier until the next evaluation.',
      parameters: PIN_PARAMETERS,
      output: {
        schema: PIN_OUTPUT,
        render: (_args, value) => text(`Unpinned memory ${(value as { id: string }).id}`),
      },
      async execute(args: unknown): Promise<unknown> {
        const id = parseIdArgs(args)
        // An unknown id is a no-op with the same resulting state as a success:
        // the memory is not pinned.
        unpinMemory(db, id, nowMs())
        return { pinned: false, id }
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
      async execute(args: unknown): Promise<unknown> {
        const input = parseSearchArgs(args)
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
            },
          }
        }
        return await service.search(input)
      },
    },
    {
      name: 'memory_stats',
      description:
        'Report the long-term memory store: total memories, tier and scope distribution, database size, overall degraded state, and whether embedding/rerank providers are configured.',
      parameters: STATS_PARAMETERS,
      output: {
        schema: STATS_OUTPUT,
        render: (_args, value) => text(value),
      },
      async execute(): Promise<unknown> {
        const counts = collectCounts(db)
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
  ]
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
