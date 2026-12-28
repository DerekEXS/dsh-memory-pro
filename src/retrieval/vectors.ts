/**
 * Brute-force vector index over the `memories.vector` BLOB column (design §8/§9).
 *
 * Vectors are stored as little-endian float32 and the model that produced them
 * is recorded in `memories.embedding_signature`. Storing the signature next to
 * the bytes is what makes a model switch safe: a search with an index created
 * for model A silently skips rows embedded by model B instead of comparing
 * numbers that live in different vector spaces.
 *
 * Scanning is brute force on purpose. The candidate set is filtered in SQL
 * (scope, project, kind, tier, status), ordered newest first, and read page by
 * page until `maxScan` rows have been examined or the candidates run out. Only
 * the id, the vector blob and the signature are read — never the text columns —
 * so a capped scan touches a bounded amount of memory. Scores are cosine
 * similarity in [-1, 1]; the whole result set is sorted in memory and then cut
 * to the requested limit.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { clearMemoryVector, setMemoryVector } from '../store/memories.ts'

/** Which stored rows a vector search may consider. */
export type VectorStatus = 'active' | 'archived' | 'all'

/** Filters that narrow a vector search to part of the store. */
export interface VectorFilter {
  /** Allowed memory scopes; an empty or omitted list means every scope. */
  scopes?: string[]
  /** Restrict to one project key; `null`/`undefined` means every project. */
  projectKey?: string | null
  /** Allowed memory kinds; an empty list means every kind. */
  kind?: string | string[]
  /** Kinds excluded from the search; used to keep project pointers out. */
  excludeKind?: string | string[]
  /** Physical pools to search; omitted means active. */
  pool?: string | string[]
  /** Retrieval roles to search; omitted means every role. */
  role?: string | string[]
  /** Allowed memory tiers; an empty or omitted list means every tier. */
  tiers?: number[]
  /** Status to consider; defaults to `'active'`, `'all'` disables the check. */
  status?: VectorStatus
}

/** One ranked vector hit. `score` is cosine similarity in [-1, 1]. */
export interface VectorHit {
  id: string
  score: number
}

/** Everything one vector search observed. */
export interface VectorSearchResult {
  /** Best hits first, at most the requested limit. */
  hits: VectorHit[]
  /** Rows read from the database; never above {@link VectorIndex.maxScan}. */
  scanned: number
  /** Rows whose signature belongs to a different embedding model. */
  skippedSignature: number
  /** Rows whose stored bytes are unreadable or do not fit the query. */
  skippedInvalid: number
}

/** The index handed to retrieval code. */
export interface VectorIndex {
  /** `${protocol}|${model}|${dim}` this index was created for, when known. */
  readonly signature?: string
  /** Maximum number of candidate rows one search reads. */
  readonly maxScan: number
  /**
   * Store one memory's vector and signature.
   *
   * The signature argument wins over {@link VectorIndex.signature}; without
   * either, the row is stored without a signature and is compared by every
   * index.
   *
   * @throws {Error} when the vector is unusable or the memory does not exist.
   */
  upsert(db: DatabaseSync, id: string, vector: Float32Array | number[], signature?: string): void
  /** Clear one memory's vector and signature; unknown ids are ignored. */
  remove(db: DatabaseSync, id: string): void
  /** Rank stored vectors against `query`; see the module comment for the cap. */
  search(db: DatabaseSync, query: Float32Array, filter?: VectorFilter, limit?: number): VectorSearchResult
  /** Count rows a search with the same filter would consider. */
  count(db: DatabaseSync, filter?: VectorFilter): number
}

/** Candidate cap applied when the caller configures no usable `maxScan`. */
export const DEFAULT_MAX_SCAN = 20_000

/** Result cap applied when the caller passes no positive limit. */
export const DEFAULT_VECTOR_LIMIT = 20

/** Candidates read per `SELECT ... LIMIT ? OFFSET ?` page while scanning. */
const CANDIDATE_PAGE_SIZE = 1000

/** Resolved `WHERE` fragment plus its positional parameters. */
interface WhereClause {
  sql: string
  params: Array<string | number>
}

/**
 * Clamp a requested hit limit to a positive integer.
 *
 * @param limit Caller-supplied limit, possibly missing or invalid.
 * @returns A usable `LIMIT` value.
 */
function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 1) return DEFAULT_VECTOR_LIMIT
  return Math.floor(limit)
}

/**
 * Clamp a configured candidate cap.
 *
 * @param maxScan Configured cap, possibly missing or invalid.
 * @returns A non-negative integer; `0` scans nothing.
 */
function normalizeMaxScan(maxScan: number | undefined): number {
  if (maxScan === undefined || !Number.isFinite(maxScan) || maxScan < 0) return DEFAULT_MAX_SCAN
  return Math.floor(maxScan)
}

/**
 * Validate an explicitly requested vector size.
 *
 * @param expectedDim Requested size, or `undefined` for "accept any".
 * @param caller Name to put in the error message.
 * @returns The normalized size, or `undefined`.
 */
function normalizeDimension(expectedDim: number | undefined, caller: string): number | undefined {
  if (expectedDim === undefined) return undefined
  if (!Number.isFinite(expectedDim) || expectedDim < 1) {
    throw new Error(`${caller}: expectedDim must be a positive integer`)
  }
  return Math.floor(expectedDim)
}

/**
 * Read the vector size out of an embedding signature. The format is
 * `${protocol}|${model}|${dim}`, so only a trailing all-digit segment counts;
 * an unrecognized signature simply yields no size check.
 *
 * @param signature Signature stored next to a vector, or `undefined`.
 * @returns The declared size, or `undefined` when it cannot be read.
 */
function dimensionFromSignature(signature: string | null | undefined): number | undefined {
  if (typeof signature !== 'string') return undefined
  const separator = signature.lastIndexOf('|')
  if (separator < 0) return undefined
  const tail = signature.slice(separator + 1)
  if (!/^\d+$/.test(tail)) return undefined
  const dimension = Number.parseInt(tail, 10)
  return dimension > 0 ? dimension : undefined
}

/**
 * Reject vectors whose entries are not usable numbers.
 *
 * @param vector Vector to check.
 * @param caller Name to put in the error message.
 * @throws {Error} on a `NaN`, infinite or non-numeric entry.
 */
function assertFiniteVector(vector: ArrayLike<number>, caller: string): void {
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${caller}: value at index ${index} must be a finite number`)
    }
  }
}

/**
 * Check that a decoded vector holds only finite numbers.
 *
 * @param vector Decoded vector.
 * @returns `true` when every entry is finite.
 */
function isFiniteVector(vector: Float32Array): boolean {
  for (let index = 0; index < vector.length; index += 1) {
    if (!Number.isFinite(vector[index])) return false
  }
  return true
}

/**
 * Euclidean norm of a vector.
 *
 * @param vector Vector to measure.
 * @returns Its length; `0` for an all-zero vector.
 */
function normOf(vector: Float32Array): number {
  let sum = 0
  for (let index = 0; index < vector.length; index += 1) sum += vector[index] * vector[index]
  return Math.sqrt(sum)
}

/**
 * Cosine similarity between the query and one stored vector.
 *
 * A zero-norm side contributes `0` (the angle is undefined), and the result is
 * clamped so float32 rounding cannot leak outside [-1, 1].
 *
 * @param query Query vector.
 * @param queryNorm Precomputed {@link normOf} the query.
 * @param stored Stored vector, same length as the query.
 * @param storedNorm Precomputed {@link normOf} the stored vector.
 * @returns Cosine similarity in [-1, 1].
 */
function cosineSimilarity(
  query: Float32Array,
  queryNorm: number,
  stored: Float32Array,
  storedNorm: number,
): number {
  if (queryNorm === 0 || storedNorm === 0) return 0
  let dot = 0
  for (let index = 0; index < query.length; index += 1) dot += query[index] * stored[index]
  const score = dot / (queryNorm * storedNorm)
  if (!Number.isFinite(score)) return 0
  return Math.min(1, Math.max(-1, score))
}

/**
 * Compare two memory ids so equal scores sort by id ascending.
 *
 * @param left First id.
 * @param right Second id.
 * @returns A negative number, `0` or a positive number.
 */
function compareIds(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * View a BLOB column as a `Buffer` without copying.
 *
 * @param value Raw column value.
 * @returns A buffer over the stored bytes, or `undefined` for a non-BLOB value.
 */
function asBuffer(value: SQLOutputValue): Buffer | undefined {
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return undefined
}

/**
 * Normalize a kind filter to the list a SQL `IN` clause needs.
 *
 * @param kind One kind, a list of kinds, or nothing.
 * @returns The kinds to match, or `undefined` when every kind is allowed.
 */
function normalizeKinds(kind: string | string[] | undefined): string[] | undefined {
  if (kind === undefined) return undefined
  const kinds = Array.isArray(kind) ? kind : [kind]
  return kinds.length > 0 ? kinds : undefined
}

/**
 * Build the `WHERE` fragment for one filter.
 *
 * `vector IS NOT NULL` is always applied: a row without bytes cannot be
 * ranked. The signature check is deliberately *not* part of the search
 * predicate so that skipped rows can be counted and reported; `count` asks for
 * it and lets SQLite do the filtering.
 *
 * @param filter Search filter, possibly omitted.
 * @param signature Signature to require, or `undefined` to accept any.
 * @returns The fragment and its parameters.
 */
function buildWhereClause(
  filter: VectorFilter | undefined,
  signature: string | undefined,
): WhereClause {
  const conditions: string[] = ['vector IS NOT NULL']
  const params: Array<string | number> = []

  const status = filter?.status ?? 'active'
  if (status !== 'all') {
    conditions.push('status = ?')
    params.push(status)
  }

  const scopes = filter?.scopes
  if (scopes !== undefined && scopes.length > 0) {
    conditions.push(`scope IN (${scopes.map(() => '?').join(', ')})`)
    params.push(...scopes)
  }

  const projectKey = filter?.projectKey
  if (projectKey !== undefined && projectKey !== null) {
    conditions.push('project_key = ?')
    params.push(projectKey)
  }

  const kinds = normalizeKinds(filter?.kind)
  if (kinds !== undefined) {
    conditions.push(`kind IN (${kinds.map(() => '?').join(', ')})`)
    params.push(...kinds)
  }

  const excludedKinds = normalizeKinds(filter?.excludeKind)
  if (excludedKinds !== undefined) {
    conditions.push(`kind NOT IN (${excludedKinds.map(() => '?').join(', ')})`)
    params.push(...excludedKinds)
  }

  const pools = normalizeKinds(filter?.pool)
  if (pools !== undefined) {
    conditions.push(`pool IN (${pools.map(() => '?').join(', ')})`)
    params.push(...pools)
  }
  const roles = normalizeKinds(filter?.role)
  if (roles !== undefined) {
    conditions.push(`role IN (${roles.map(() => '?').join(', ')})`)
    params.push(...roles)
  }

  const tiers = filter?.tiers
  if (tiers !== undefined && tiers.length > 0) {
    conditions.push(`tier IN (${tiers.map(() => '?').join(', ')})`)
    params.push(...tiers)
  }

  if (signature !== undefined) {
    conditions.push('embedding_signature = ?')
    params.push(signature)
  }

  return { sql: conditions.join(' AND '), params }
}

/**
 * Build a brute-force vector index.
 *
 * The returned object is cheap and stateless; every method reads and writes the
 * database it is handed, so one index can serve several connections.
 *
 * @param options Fixed signature and candidate cap; both are optional.
 * @returns A {@link VectorIndex} over the `memories` table.
 */
export function createBruteForceIndex(options: {
  signature?: string
  maxScan?: number
} = {}): VectorIndex {
  const signature =
    typeof options.signature === 'string' && options.signature.trim() !== ''
      ? options.signature
      : undefined
  const maxScan = normalizeMaxScan(options.maxScan)
  const expectedDim = dimensionFromSignature(signature)

  function upsert(
    db: DatabaseSync,
    id: string,
    vector: Float32Array | number[],
    rowSignature?: string,
  ): void {
    const resolved = rowSignature ?? signature ?? null
    const bytes = encodeVector(vector, dimensionFromSignature(resolved))
    if (!setMemoryVector(db, id, bytes, resolved)) {
      throw new Error(`memory ${id} was not found; its embedding cannot be stored`)
    }
  }

  function remove(db: DatabaseSync, id: string): void {
    clearMemoryVector(db, id)
  }

  function search(
    db: DatabaseSync,
    query: Float32Array,
    filter?: VectorFilter,
    limit?: number,
  ): VectorSearchResult {
    if (!(query instanceof Float32Array)) throw new Error('search: query must be a Float32Array')
    if (query.length === 0) throw new Error('search: query vector must not be empty')
    assertFiniteVector(query, 'search query')
    if (expectedDim !== undefined && query.length !== expectedDim) {
      throw new Error(
        `search: query vector has ${query.length} dimensions but the signature "${signature}" expects ${expectedDim}`,
      )
    }

    const queryNorm = normOf(query)
    const where = buildWhereClause(filter, undefined)
    const statement = db.prepare(
      `SELECT id, vector, embedding_signature FROM memories
       WHERE ${where.sql}
       ORDER BY updated_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )

    const hits: VectorHit[] = []
    let scanned = 0
    let skippedSignature = 0
    let skippedInvalid = 0
    let offset = 0

    while (scanned < maxScan) {
      const pageSize = Math.min(CANDIDATE_PAGE_SIZE, maxScan - scanned)
      const rows = statement.all(...where.params, pageSize, offset)
      if (rows.length === 0) break

      for (const row of rows) {
        scanned += 1
        const rowSignature =
          typeof row.embedding_signature === 'string' ? row.embedding_signature : null
        if (signature !== undefined && rowSignature !== signature) {
          skippedSignature += 1
          continue
        }

        const bytes = asBuffer(row.vector)
        if (bytes === undefined) {
          skippedInvalid += 1
          continue
        }
        let stored: Float32Array
        try {
          stored = decodeVector(bytes)
        } catch {
          skippedInvalid += 1
          continue
        }
        if (stored.length !== query.length || !isFiniteVector(stored)) {
          skippedInvalid += 1
          continue
        }

        hits.push({
          id: typeof row.id === 'string' ? row.id : '',
          score: cosineSimilarity(query, queryNorm, stored, normOf(stored)),
        })
      }

      offset += rows.length
      if (rows.length < pageSize) break
    }

    hits.sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
    return { hits: hits.slice(0, normalizeLimit(limit)), scanned, skippedSignature, skippedInvalid }
  }

  function count(db: DatabaseSync, filter?: VectorFilter): number {
    const where = buildWhereClause(filter, signature)
    const row = db
      .prepare(`SELECT COUNT(*) AS total FROM memories WHERE ${where.sql}`)
      .get(...where.params)
    const total = row?.total
    return typeof total === 'number' ? total : Number(total ?? 0)
  }

  return { signature, maxScan, upsert, remove, search, count }
}

/**
 * Encode a vector as little-endian float32 bytes.
 *
 * @param vector Values to encode.
 * @param expectedDim Required size, when the caller knows it.
 * @returns A `Buffer` of exactly `vector.length * 4` bytes.
 * @throws {Error} on an empty vector, a non-finite entry or a size mismatch.
 */
export function encodeVector(vector: Float32Array | number[], expectedDim?: number): Buffer {
  if (!Array.isArray(vector) && !(vector instanceof Float32Array)) {
    throw new Error('encodeVector: vector must be an array of numbers or a Float32Array')
  }
  const dimension = vector.length
  if (dimension === 0) throw new Error('encodeVector: vector must not be empty')
  const expected = normalizeDimension(expectedDim, 'encodeVector')
  if (expected !== undefined && dimension !== expected) {
    throw new Error(`encodeVector: expects ${expected} dimensions but received ${dimension}`)
  }
  assertFiniteVector(vector, 'encodeVector')

  const buffer = Buffer.alloc(dimension * 4)
  for (let index = 0; index < dimension; index += 1) buffer.writeFloatLE(vector[index], index * 4)
  return buffer
}

/**
 * Decode little-endian float32 bytes back into a vector.
 *
 * @param buffer Bytes produced by {@link encodeVector}.
 * @param expectedDim Required size, when the caller knows it.
 * @returns The decoded vector.
 * @throws {Error} on an empty buffer, a length that is not a multiple of four
 *   or a size mismatch.
 */
export function decodeVector(buffer: Buffer, expectedDim?: number): Float32Array {
  if (!(buffer instanceof Uint8Array)) {
    throw new Error('decodeVector: buffer must be a Buffer or Uint8Array')
  }
  const byteLength = buffer.byteLength
  if (byteLength === 0) throw new Error('decodeVector: buffer is empty')
  if (byteLength % 4 !== 0) {
    throw new Error(`decodeVector: byte length ${byteLength} is not a multiple of 4`)
  }
  const dimension = byteLength / 4
  const expected = normalizeDimension(expectedDim, 'decodeVector')
  if (expected !== undefined && dimension !== expected) {
    throw new Error(`decodeVector: expects ${expected} dimensions but the buffer holds ${dimension}`)
  }

  const decoded = new Float32Array(dimension)
  const view = new DataView(buffer.buffer, buffer.byteOffset, byteLength)
  for (let index = 0; index < dimension; index += 1) {
    decoded[index] = view.getFloat32(index * 4, true)
  }
  return decoded
}
