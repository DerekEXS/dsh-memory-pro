import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canMergeInto } from '../model/kind-policy.ts'
import { newId } from '../util/ids.ts'
import { nowMs } from '../util/time.ts'
import { cjkBigram } from '../util/token.ts'
import { hashMemorySummary } from '../model/evidence.ts'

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
  'thread_digest',
] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** Physical pool of a memory row (v0.2). */
export const MEMORY_POOLS = ['active', 'cold'] as const
export type MemoryPool = (typeof MEMORY_POOLS)[number]

/** Retrieval/injection role of an active memory (v0.2). */
export const MEMORY_ROLES = ['core', 'project', 'thread', 'broad'] as const
export type MemoryRole = (typeof MEMORY_ROLES)[number]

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
  /** v0.2 role; omitted means derive from kind/scope (pinned rows are set later). */
  role?: MemoryRole
  /** v0.2 stable cross-session thread key. */
  threadKey?: string | null
  /**
   * Who may see this memory: `project` / `shared` / `global`.
   *
   * Omitted means derive it: a project key implies `project`, otherwise `shared`.
   * `global` is never inferred — that is a decision a human makes.
   */
  /**
   * Whose words this row rests on.
   *
   * `user` — the owner said it; `assistant` — the model produced it; `manual` — written through an
   * explicit tool call. Omitted means unknown, which is what every pre-v16 row is.
   */
  basis?: 'user' | 'assistant' | 'manual'
  visibility?: 'project' | 'shared' | 'global'
  /** v0.2 writer source: desktop/acp/wechat/... */
  source?: string | null
  /**
   * Legacy scanner flag retained for source compatibility. Project index rows
   * are never indexed; ordinary semantic rows always include `l2` as evidence.
   */
  indexBody?: boolean
}

/** Fresh evidence appended to a merged memory's provenance. */
export interface MergeProvenanceAppend {
  /** Session the new evidence came from; kept only when none is stored yet. */
  sessionId?: string
  /** Message ids of the new evidence; unioned with the stored ids. */
  messageIds?: readonly string[]
  /** Verbatim quote supporting the merge; kept only when none is stored yet. */
  grounding?: string
  /** Whose words the new evidence rests on; kept only when none is stored yet. */
  speaker?: 'user' | 'assistant'
}

/**
 * Fields a merge may rewrite.
 *
 * The caller resolves every value before opening the extraction transaction, so
 * this patch is applied as one statement with no read-modify-write window.
 */
export interface MergePatch {
  /** New one-line summary. */
  l0: string
  /** New structured overview. */
  l1: string
  /**
   * New full text. When absent (or blank) the stored `l2` is kept: a merge that
   * has no better source must not erase the full text it already had.
   */
  l2?: string
  /** Complete replacement tag set. */
  tags: readonly string[]
  /** New usefulness score in [0, 1]. */
  importance: number
  /** Provenance of the merge evidence; appended to the stored provenance. */
  provenanceAppend?: MergeProvenanceAppend
  /** Event time written to `updated_at`. */
  updatedAt: number
}

/** One memory row, with JSON columns decoded into JavaScript values. */
export interface MemoryRow {
  id: string
  scope: string
  kind: string
  projectKey: string | null
  tier: number
  status: string
  /** v0.2 physical pool; `cold` rows are never auto-injected. */
  pool: MemoryPool
  /** v0.2 retrieval/injection role. */
  role: MemoryRole
  /** v0.2 stable cross-session thread key, when known. */
  threadKey: string | null
  /** v0.2 writer source (desktop/acp/wechat/...), when known. */
  source: string | null
  /** v0.2 last real use (tool/manual); injection does not move it. */
  lastUsedAt: number | null
  /** v0.2 time the row entered the cold pool. */
  coldSince: number | null
  /** Manually pinned: exempt from automatic tier transitions (design §7.3). */
  pinned: boolean
  /** v9 pin lifetime mode; `null` when the row has no pin semantics. */
  pinMode: 'permanent' | 'decaying' | null
  /** v9 expiry of a decaying pin, in epoch milliseconds. */
  coreUntil: number | null
  /**
   * Who may see this memory: `project` / `shared` / `global`.
   *
   * Distinct from `scope`, which records the environment it was learned in. Retrieval
   * keys on this; see v0.5.0 design §4.
   */
  visibility: string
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
  /** Last time the semantic phase rewrote this row; `null` when never (schema v3). */
  summarizedAt: number | null
}

/**
 * Build the FTS source text from the summary, overview, optional body and tags.
 * Each part is CJK-bigram tokenized (see {@link cjkBigram}) so Chinese queries
 * can match words inside a sentence; the parts stay newline-separated.
 *
 * @param input One-line summary, structured overview, optional body and tags.
 * @returns Newline-joined search text.
 */
export function buildSearchText(input: {
  l0: string
  l1: string
  body?: string
  tags?: string[]
}): string {
  return [input.l0, input.l1, ...(input.body === undefined ? [] : [input.body]), ...(input.tags ?? [])]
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
  return insertMemory(db, input, null, null)
}

/**
 * Insert one memory together with its embedding.
 *
 * The vector and its signature land in the same `INSERT`, so a reader can never
 * observe a row whose bytes belong to another model (design §8.2). The caller
 * normally runs inside the extraction transaction; this function never opens a
 * transaction of its own.
 *
 * @param db Open database.
 * @param input Memory fields; `l2` is optional and defaults to NULL.
 * @param vector Little-endian float32 bytes, normally from `encodeVector`.
 * @param signature `${protocol}|${model}|${dim}` of the producing model.
 * @returns The generated UUID v7 id.
 * @throws {Error} when the vector is empty or the memory fields are invalid.
 */
export function saveMemoryWithVector(
  db: DatabaseSync,
  input: SaveMemoryInput,
  vector: Uint8Array,
  signature: string | null,
): string {
  if (!(vector instanceof Uint8Array) || vector.byteLength === 0) {
    throw new Error('memory vector must be a non-empty Uint8Array')
  }
  return insertMemory(db, input, vector, signature)
}

/**
 * Shared insert used by {@link saveMemory} and {@link saveMemoryWithVector}.
 *
 * @param db Open database.
 * @param input Memory fields.
 * @param vector Encoded vector, or `null` to store none.
 * @param signature Signature of the producing model, or `null`.
 * @returns The generated id.
 */
function insertMemory(
  db: DatabaseSync,
  input: SaveMemoryInput,
  vector: Uint8Array | null,
  signature: string | null,
): string {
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
  const role: MemoryRole =
    input.role ??
    (kind === 'thread_digest'
      ? 'thread'
      : // A project index row is a per-file browse index written by the scanner,
        // not recall material. The project role is injected every turn, so giving
        // it to index rows would let the file list crowd real project memories
        // out of the budget.
        kind === 'project_index'
        ? 'broad'
        : scope === 'project'
          ? 'project'
          : 'broad')
  const pool: MemoryPool = 'active'
  const threadKey = input.threadKey?.trim() || null
  const source = input.source?.trim() || null
  const visibility = input.visibility ?? (projectKey !== null ? 'project' : 'shared')
  const searchText =
    kind === 'project_index'
      ? ''
      : buildSearchText({
          l0: input.l0,
          l1: input.l1,
          ...(input.l2 === undefined || input.l2 === null ? {} : { body: input.l2 }),
          tags: [...tags],
        })

  // Migration tests write rows against v1/v2 fixtures before the v7 columns
  // exist; keep the legacy INSERT shape for those databases instead of making
  // `saveMemory` unusable there.
  if (!hasColumn(db, 'memories', 'pool')) {
    db.prepare(
      `INSERT INTO memories (
         id, scope, kind, project_key, tier, status, l0, l1, l2, category,
         importance, confidence, tags, provenance, search_text, created_at, updated_at,
         last_hit_at, last_injected_at, hit_count, promote_score, embedding_signature, vector
       ) VALUES (?, ?, ?, ?, 2, 'active', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)`,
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
      searchText,
      now,
      now,
      signature,
      vector,
    )
    return id
  }

  const columns = [
    'id',
    'scope',
    'kind',
    'project_key',
    'tier',
    'status',
    'l0',
    'l1',
    'l2',
    'category',
    'importance',
    'confidence',
    'tags',
    'provenance',
    'search_text',
    'created_at',
    'updated_at',
    'last_hit_at',
    'last_injected_at',
    'hit_count',
    'promote_score',
    'embedding_signature',
    'vector',
    'pool',
    'role',
    'thread_key',
    'source',
    'last_used_at',
    'cold_since',
  ]
  const values: Array<string | number | null | Uint8Array> = [
    id,
    scope,
    kind,
    projectKey,
    2,
    'active',
    input.l0,
    input.l1,
    input.l2 ?? null,
    null,
    input.importance ?? 0.5,
    input.confidence ?? 0.5,
    JSON.stringify(tags),
    input.provenance === undefined ? null : JSON.stringify(input.provenance),
    searchText,
    now,
    now,
    null,
    null,
    0,
    0,
    signature,
    vector,
    pool,
    role,
    threadKey,
    source,
    null,
    null,
  ]
  // These columns arrive in later schema versions. Append them to the same
  // INSERT when present so readers never observe a half-written row.
  if (hasColumn(db, 'memories', 'visibility')) {
    columns.push('visibility')
    values.push(visibility)
  }
  if (hasColumn(db, 'memories', 'basis')) {
    columns.push('basis')
    values.push(input.basis ?? null)
  }
  db.prepare(
    `INSERT INTO memories (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...values)

  return id
}

/** Whether a column exists; used to keep pre-v7 fixtures writable. */
function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>
    return rows.some((row) => row.name === column)
  } catch {
    return false
  }
}

function asText(value: SQLOutputValue): string {  return typeof value === 'string' ? value : ''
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
    pool: (asText(row.pool) === 'cold' ? 'cold' : 'active') as MemoryPool,
    role: (
      ['core', 'project', 'thread', 'broad'].includes(asText(row.role))
        ? asText(row.role)
        : 'broad'
    ) as MemoryRole,
    threadKey: asNullableText(row.thread_key),
    source: asNullableText(row.source),
    lastUsedAt: asNullableNumber(row.last_used_at),
    coldSince: asNullableNumber(row.cold_since),
    pinned: asNumber(row.pinned, 0) === 1,
    pinMode:
      row.pin_mode === 'permanent' || row.pin_mode === 'decaying' ? row.pin_mode : null,
    coreUntil: asNullableNumber(row.core_until),
    visibility: asText(row.visibility) === '' ? 'project' : asText(row.visibility),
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
    summarizedAt: asNullableNumber(row.summarized_at),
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

/** Embed the final summary text of one memory after a merge or rewrite. */
export type MemorySummaryEmbedder = (text: string) => Promise<Uint8Array>

/**
 * Refresh one memory's vector from its final `l0 + l1` summary.
 *
 * Call this after `applyMerge` commits. `applyMerge` clears the old vector in the
 * same update as the text change, so a failed or unavailable embedding leaves a
 * legal FTS-only row instead of a stale vector describing the previous text.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param embedSummary Encodes the final summary, or `null` when embedding is off.
 * @param signature Signature of the produced vector.
 * @returns `true` only when a vector was stored; `false` when it was cleared,
 *   failed, or the row no longer exists.
 */
export async function refreshMemoryVector(
  db: DatabaseSync,
  id: string,
  embedSummary: MemorySummaryEmbedder | null | undefined,
  signature: string | null,
): Promise<boolean> {
  const row = db.prepare('SELECT l0, l1 FROM memories WHERE id = ?').get(id)
  if (row === undefined) return false
  if (embedSummary === null || embedSummary === undefined) {
    clearMemoryVector(db, id)
    return false
  }
  try {
    const vector = await embedSummary(`${asText(row.l0)}\n${asText(row.l1)}`)
    if (!(vector instanceof Uint8Array) || vector.byteLength === 0) {
      throw new Error('memory summary embedding must be a non-empty Uint8Array')
    }
    return setMemoryVector(db, id, Buffer.from(vector), signature)
  } catch {
    clearMemoryVector(db, id)
    return false
  }
}

/**
 * Permanently delete one memory and its dependent hits and links.
 *
 * The `memories_ad` trigger removes its FTS row. A savepoint makes the cascade
 * atomic whether the caller already owns a transaction or not.
 *
 * @param db Open database.
 * @param id Memory id.
 * @returns `true` when a row was deleted, `false` when the id was already gone.
 */
export function deleteMemory(db: DatabaseSync, id: string): boolean {
  db.exec('SAVEPOINT memory_delete')
  try {
    db.prepare('DELETE FROM memory_hits WHERE memory_id = ?').run(id)
    db.prepare('DELETE FROM memory_links WHERE from_id = ? OR to_id = ?').run(id, id)
    const result = db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    db.exec('RELEASE memory_delete')
    return Number(result.changes) > 0
  } catch (error) {
    try {
      db.exec('ROLLBACK TO memory_delete')
      db.exec('RELEASE memory_delete')
    } catch {
      // The original failure is the one worth reporting.
    }
    throw error
  }
}

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Decode a provenance column into a mutable record, tolerating anything.
 *
 * @param raw Raw `provenance` column value.
 * @returns The stored object, or an empty record when there is none.
 */
function provenanceRecordOf(raw: SQLOutputValue): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Merge fresh evidence into a stored provenance value.
 *
 * Message ids are unioned in order, while the session id and the grounding quote
 * are kept from the first evidence that supplied them: both identify where the
 * memory originally came from, and a later restatement is not better evidence.
 * A stored value that is not a JSON object is left untouched when there is
 * nothing to append.
 *
 * @param raw Raw stored column value.
 * @param append New evidence, when the caller has any.
 * @returns The serialized provenance, or `null` when there is none.
 */
function mergeProvenance(
  raw: SQLOutputValue,
  append: MergeProvenanceAppend | undefined,
): string | null {
  if (append === undefined) return typeof raw === 'string' ? raw : null

  const base = provenanceRecordOf(raw)
  const merged: Record<string, unknown> = { ...base }

  const messageIds: string[] = []
  const pushId = (value: unknown): void => {
    if (typeof value !== 'string' || value === '' || messageIds.includes(value)) return
    messageIds.push(value)
  }
  for (const id of Array.isArray(base.messageIds) ? base.messageIds : []) pushId(id)
  for (const id of append.messageIds ?? []) pushId(id)
  if (messageIds.length > 0) merged.messageIds = messageIds

  const storedSession = typeof base.sessionId === 'string' ? base.sessionId : ''
  const sessionId = storedSession !== '' ? storedSession : append.sessionId
  if (typeof sessionId === 'string' && sessionId !== '') merged.sessionId = sessionId

  const storedGrounding = typeof base.grounding === 'string' ? base.grounding : ''
  const grounding = storedGrounding !== '' ? storedGrounding : append.grounding
  if (typeof grounding === 'string' && grounding !== '') merged.grounding = grounding

  if (typeof append.grounding === 'string' && append.grounding !== '') {
    const history = Array.isArray(base.evidenceHistory) ? [...base.evidenceHistory] : []
    history.push({
      sessionId: append.sessionId ?? null,
      messageIds: [...(append.messageIds ?? [])],
      grounding: append.grounding,
      speaker: append.speaker ?? null,
    })
    merged.evidenceHistory = history.slice(-20)
  }

  // A row that already records the owner speaking keeps that record: merging a later assistant
  // turn into it must not downgrade whose words the row rests on.
  const storedSpeaker = typeof base.speaker === 'string' ? base.speaker : ''
  const speaker = storedSpeaker !== '' ? storedSpeaker : append.speaker
  if (speaker === 'user' || speaker === 'assistant') merged.speaker = speaker

  return JSON.stringify(merged)
}

/**
 * Apply a merge to one memory: new text, tags, importance and provenance.
 *
 * `search_text` is rebuilt in the same statement, so the `memories_au` trigger
 * keeps the FTS index in sync and no stale text is searchable. A supplied `l2`
 * replaces the stored full text; an absent one keeps it (`COALESCE`), so a
 * merge never drops the source text without a replacement. The caller owns
 * the surrounding transaction; an unknown id reports `false` instead of
 * throwing so a decision made a moment earlier can degrade to `CREATE`.
 *
 * @param db Open database.
 * @param id Memory id to merge into.
 * @param patch Resolved merged fields.
 * @returns `true` when a row was updated, `false` when the id is unknown.
 * @throws {Error} when the merged text or tags are unusable.
 */
export function applyMerge(db: DatabaseSync, id: string, patch: MergePatch): boolean {
  // A merge rewrites the row's text in place, so a kind that records what happened cannot be a
  // target. This check lives here rather than at each caller because this is the only function
  // that rewrites text: the extraction flush already downgrades its own merges, but the dreaming
  // engine reaches the same rows by another path, and one guard at the write beats two at the
  // call sites — the second of which would eventually be forgotten.
  const existing = db
    .prepare('SELECT kind, l0, l1, l2, tags, provenance FROM memories WHERE id = ?')
    .get(id)
  if (existing !== undefined && !canMergeInto(String(existing.kind ?? ''))) {
    throw new Error(
      `memory ${id} records an event (${String(existing.kind)}); merging would rewrite it`,
    )
  }
  if (typeof patch.l0 !== 'string' || patch.l0.trim() === '') {
    throw new Error('memory l0 must be a non-empty string')
  }
  if (typeof patch.l1 !== 'string' || patch.l1.trim() === '') {
    throw new Error('memory l1 must be a non-empty string')
  }
  if (!Array.isArray(patch.tags) || patch.tags.some((tag) => typeof tag !== 'string' || tag.trim() === '')) {
    throw new Error('memory tags must be a list of non-empty strings')
  }
  const tags = patch.tags.map((tag) => tag.trim())
  const fullText = typeof patch.l2 === 'string' && patch.l2.trim() !== '' ? patch.l2.trim() : null
  const importance =
    typeof patch.importance === 'number' && Number.isFinite(patch.importance) ? patch.importance : 0.5
  const updatedAt =
    typeof patch.updatedAt === 'number' && Number.isFinite(patch.updatedAt)
      ? patch.updatedAt
      : nowMs()

  if (existing === undefined) return false

  const provenance = mergeProvenance(existing.provenance, patch.provenanceAppend)
  const provenanceRecord = provenanceRecordOf(existing.provenance)
  const revisedProvenance = JSON.stringify({
    ...provenanceRecord,
    ...(provenance === null ? {} : JSON.parse(provenance)),
    summaryRevision: (typeof provenanceRecord.summaryRevision === 'number' ? provenanceRecord.summaryRevision : 0) + 1,
    summaryUpdatedAt: updatedAt,
    summaryModel: 'merge',
    summaryPreviousHash: hashMemorySummary({
      l0: asText(existing.l0),
      l1: asText(existing.l1),
      tags: decodeTags(existing.tags),
    }),
    ...(typeof provenanceRecord.evidenceId === 'string' ? { summaryOf: provenanceRecord.evidenceId } : {}),
  })
  const finalL2 = fullText ?? asNullableText(existing.l2)
  const searchText =
    existing.kind === 'project_index'
      ? ''
      : buildSearchText({
          l0: patch.l0.trim(),
          l1: patch.l1.trim(),
          ...(finalL2 === null ? {} : { body: finalL2 }),
          tags,
        })
  const result = db
    .prepare(
      `UPDATE memories
          SET l0 = ?, l1 = ?, l2 = COALESCE(?, l2), tags = ?, importance = ?,
              provenance = ?, search_text = ?, updated_at = ?,
              vector = NULL, embedding_signature = NULL
        WHERE id = ?`,
    )
    .run(
      patch.l0.trim(),
      patch.l1.trim(),
      fullText,
      JSON.stringify(tags),
      importance,
      revisedProvenance,
      searchText,
      updatedAt,
      id,
    )
  return Number(result.changes) > 0
}

/**
 * Archive one memory without deleting it (design §7.3: forgetting is reversible).
 *
 * Only an active row is archived, so a repeated call reports `false` and cannot
 * move the `updated_at` timestamp of an already archived memory.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param at Event time written to `updated_at`.
 * @returns `true` when an active row was archived.
 */
export function archiveMemory(db: DatabaseSync, id: string, at: number): boolean {
  if (typeof id !== 'string' || id === '') return false
  const updatedAt = typeof at === 'number' && Number.isFinite(at) ? at : nowMs()
  const result = db
    .prepare("UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'active'")
    .run(updatedAt, id)
  return Number(result.changes) > 0
}

/**
 * Record one typed edge between two memories.
 *
 * Direction convention: `from_id` is the row being replaced and `to_id` is its
 * replacement, for every relation (`superseded_by`, `merged_into`). That makes
 * `WHERE from_id = ?` the single question a reader asks - has this been replaced,
 * and by what - instead of depending on whether the relation name happens to read
 * actively or passively. Links are append-only and the caller owns the transaction.
 *
 * @param db Open database.
 * @param fromId Source memory id.
 * @param toId Target memory id.
 * @param rel Relation name, e.g. `supersede`.
 * @param at Event time written to `created_at`.
 * @throws {Error} on an empty id or relation name.
 */
export function addMemoryLink(
  db: DatabaseSync,
  fromId: string,
  toId: string,
  rel: string,
  at: number,
): void {
  if (typeof fromId !== 'string' || fromId === '') {
    throw new Error('memory link fromId must be a non-empty string')
  }
  if (typeof toId !== 'string' || toId === '') {
    throw new Error('memory link toId must be a non-empty string')
  }
  if (typeof rel !== 'string' || rel.trim() === '') {
    throw new Error('memory link rel must be a non-empty string')
  }
  const createdAt = typeof at === 'number' && Number.isFinite(at) ? at : nowMs()
  db.prepare('INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)').run(
    fromId,
    toId,
    rel,
    createdAt,
  )
}
