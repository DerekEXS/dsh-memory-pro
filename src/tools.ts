import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type { DatabaseSync } from 'node:sqlite'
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
      description: 'Structured overview used by injection and detail views.',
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
  if (projectKey !== undefined) input.projectKey = projectKey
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
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

/**
 * Build the memory tools against one database connection.
 *
 * @param db Open memory database.
 * @returns Definitions for `memory_save`, `memory_get` and `memory_delete`.
 */
export function createMemoryTools(db: DatabaseSync): ToolDefinition[] {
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
        return { id: saveMemory(db, parseSaveArgs(args)) }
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
        const existed = getMemory(db, id) !== undefined
        deleteMemory(db, id)
        return { deleted: existed, id }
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
 */
export function registerMemoryTools(ctx: Context, db: DatabaseSync): void {
  for (const tool of createMemoryTools(db)) ctx.tools.register(tool)
}
