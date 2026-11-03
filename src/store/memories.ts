import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { newId } from '../util/ids.ts'
import { nowMs } from '../util/time.ts'
import { cjkBigram } from '../util/token.ts'

/** Scopes a memory can belong to (design §6). */
export const MEMORY_SCOPES = ['global', 'user', 'project'] as const
export type MemoryScope = (typeof MEMORY_SCOPES)[number]

/** Memory kinds produced by extraction or by hand (design §6). */
export const MEMORY_KINDS = [
  'fact',
  'preference',
  'decision',
  'event',
  'lesson',
  'pattern',
  'profile',
  'project_index',
] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** Input accepted by {@link saveMemory}. */
export interface SaveMemoryInput {
  scope: MemoryScope
  kind: MemoryKind
  /** One-line summary used by lists and injection. */
  l0: string
  /** Structured overview used by `memory_get` and detail views. */
  l1: string
  /** Optional full text; defaults to NULL (design §8.2). */
  l2?: string | null
  /** Required when `scope` is `project`. */
  projectKey?: string | null
  tags?: readonly string[]
  importance?: number
  confidence?: number
  provenance?: unknown
}

/** One memory row, with JSON columns decoded into JavaScript values. */
export interface MemoryRow {
  id: string
  scope: string
  kind: string
  projectKey: string | null
  tier: number
  status: string
  l0: string
  l1: string
  l2: string | null
  category: string | null
  importance: number
  confidence: number
  tags: string[]
  provenance: unknown
  searchText: string
  createdAt: number
  updatedAt: number
  lastHitAt: number | null
  lastInjectedAt: number | null
  hitCount: number
  promoteScore: number
  embeddingSignature: string | null
  vector: Uint8Array | null
}

/**
 * Build the FTS source text from the summary, overview and tags. Each part is
 * CJK-bigram tokenized (see {@link cjkBigram}) so Chinese queries can match
 * words inside a sentence; the parts stay newline-separated.
 *
 * @param input One-line summary, structured overview and free-form tags.
 * @returns Newline-joined search text.
 */
export function buildSearchText(input: { l0: string; l1: string; tags?: string[] }): string {
  return [input.l0, input.l1, ...(input.tags ?? [])]
    .map((part) => cjkBigram(part))
    .filter((part) => part !== '')
    .join('\n')
}

/**
 * Insert one memory and its FTS row (the `memories_ai` trigger keeps the
 * external-content index in sync).
 *
 * @param db Open database.
 * @param input Memory fields; `l2` is optional and defaults to NULL.
 * @returns The generated UUID v7 id.
 */
export function saveMemory(db: DatabaseSync, input: SaveMemoryInput): string {
  const id = newId()
  const now = nowMs()
  const scope = input.scope
  const kind = input.kind
  if (!MEMORY_SCOPES.includes(scope)) {
    throw new Error(`memory scope must be one of ${MEMORY_SCOPES.join(', ')}`)
  }
  if (!MEMORY_KINDS.includes(kind)) {
    throw new Error(`memory kind must be one of ${MEMORY_KINDS.join(', ')}`)
  }
  if (typeof input.l0 !== 'string' || input.l0.trim() === '') {
    throw new Error('memory l0 must be a non-empty string')
  }
  if (typeof input.l1 !== 'string' || input.l1.trim() === '') {
    throw new Error('memory l1 must be a non-empty string')
  }
  const projectKey = input.projectKey?.trim() || null
  if (scope === 'project' && projectKey === null) {
    throw new Error('memory projectKey is required when scope is "project"')
  }
  const tags = input.tags ?? []

  db.prepare(
    `INSERT INTO memories (
       id, scope, kind, project_key, tier, status, l0, l1, l2, category,
       importance, confidence, tags, provenance, search_text, created_at, updated_at,
       last_hit_at, last_injected_at, hit_count, promote_score, embedding_signature, vector
     ) VALUES (?, ?, ?, ?, 2, 'active', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, NULL, NULL)`,
  ).run(
    id,
    scope,
    kind,
    projectKey,
    input.l0,
    input.l1,
    input.l2 ?? null,
    input.importance ?? 0.5,
    input.confidence ?? 0.5,
    JSON.stringify(tags),
    input.provenance === undefined ? null : JSON.stringify(input.provenance),
    buildSearchText({ l0: input.l0, l1: input.l1, tags: [...tags] }),
    now,
    now,
  )

  return id
}

function asText(value: SQLOutputValue): string {
  return typeof value === 'string' ? value : ''
}

function asNullableText(value: SQLOutputValue): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: SQLOutputValue, fallback: number): number {
  return typeof value === 'number' ? value : fallback
}

function asNullableNumber(value: SQLOutputValue): number | null {
  return typeof value === 'number' ? value : null
}

function parseJson(value: SQLOutputValue, fallback: unknown): unknown {
  if (typeof value !== 'string') return fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function decodeTags(value: SQLOutputValue): string[] {
  const parsed = parseJson(value, [])
  return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : []
}

/**
 * Decode one `SELECT * FROM memories` row into the typed shape.
 *
 * Exported for batch readers that share one SQL statement across many ids
 * (the injector and the retrieval pipeline) instead of calling {@link getMemory}
 * once per id.
 *
 * @param row Raw row keyed by column name.
 * @returns The decoded memory.
 */
export function toMemoryRow(row: Record<string, SQLOutputValue>): MemoryRow {
  return {
    id: asText(row.id),
    scope: asText(row.scope),
    kind: asText(row.kind),
    projectKey: asNullableText(row.project_key),
    tier: asNumber(row.tier, 2),
    status: asText(row.status),
    l0: asText(row.l0),
    l1: asText(row.l1),
    l2: asNullableText(row.l2),
    category: asNullableText(row.category),
    importance: asNumber(row.importance, 0.5),
    confidence: asNumber(row.confidence, 0.5),
    tags: decodeTags(row.tags),
    provenance: parseJson(row.provenance, null),
    searchText: asText(row.search_text),
    createdAt: asNumber(row.created_at, 0),
    updatedAt: asNumber(row.updated_at, 0),
    lastHitAt: asNullableNumber(row.last_hit_at),
    lastInjectedAt: asNullableNumber(row.last_injected_at),
    hitCount: asNumber(row.hit_count, 0),
    promoteScore: asNumber(row.promote_score, 0),
    embeddingSignature: asNullableText(row.embedding_signature),
    vector: row.vector instanceof Uint8Array ? row.vector : null,
  }
}

/**
 * Read one memory by id.
 *
 * @param db Open database.
 * @param id Memory id.
 * @returns The decoded row, or `undefined` when it does not exist.
 */
export function getMemory(db: DatabaseSync, id: string): MemoryRow | undefined {
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
  return row === undefined ? undefined : toMemoryRow(row)
}

/**
 * Store a memory's embedding bytes together with the signature of the model
 * that produced them. The two columns are written in one statement so a reader
 * can never see vector bytes that belong to another model.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param vector Little-endian float32 bytes, normally from `encodeVector`.
 * @param signature `${protocol}|${model}|${dim}` of the producing model, or
 *   `null` when the embedder is unknown.
 * @returns `true` when a row was updated, `false` when the id is unknown.
 */
export function setMemoryVector(
  db: DatabaseSync,
  id: string,
  vector: Buffer,
  signature: string | null,
): boolean {
  const result = db
    .prepare('UPDATE memories SET vector = ?, embedding_signature = ? WHERE id = ?')
    .run(vector, signature, id)
  return Number(result.changes) > 0
}

/**
 * Drop a memory's embedding and signature, leaving the rest of the row intact.
 * Removing an unknown id is a no-op.
 *
 * @param db Open database.
 * @param id Memory id.
 */
export function clearMemoryVector(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE memories SET vector = NULL, embedding_signature = NULL WHERE id = ?').run(id)
}

/**
 * Permanently delete one memory. The `memories_ad` trigger removes its FTS row,
 * and the row is deleted with one statement so no read-then-write window remains.
 *
 * @param db Open database.
 * @param id Memory id.
 * @returns `true` when a row was deleted, `false` when the id was already gone.
 */
export function deleteMemory(db: DatabaseSync, id: string): boolean {
  const result = db.prepare('DELETE FROM memories WHERE id = ?').run(id)
  return Number(result.changes) > 0
}
