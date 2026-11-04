/**
 * Cold-pool vector mirror (Task 19, M8, design §9.1).
 *
 * The three-tier store keeps L3/archived memories in SQLite forever: SQLite is
 * the **only authority** for text, metadata, hits and transactions. This module
 * adds an *optional* acceleration on top of it — a vector mirror of the L3 pool
 * that stores nothing but `{id, vector, signature}`. A search first asks the
 * mirror for ids, then loads the real rows from SQLite, so the mirror can never
 * answer with text of its own or make a memory exist that SQLite does not have.
 *
 * Two implementations share one interface:
 *
 * 1. **`lancedb`** — an optional native dependency (`@lancedb/lancedb`,
 *    declared in `optionalDependencies` and never required by the package, the
 *    test suite or CI). It is loaded through a *dynamic* import inside the
 *    adapter and its types are isolated as `any`, so a missing package turns
 *    into `null` instead of a module-load failure. The connection is lazy: the
 *    plugin can load without touching the native module.
 * 2. **`bruteforce`** — an in-memory `Map` with exact cosine ranking. Always
 *    available, no dependency, and the documented fallback of `auto`/`lancedb`.
 *
 * Nothing here is allowed to break retrieval or the dream task. A mirror that
 * is missing, stale, dimension-mismatched or throws is reported through
 * {@link ColdIndexHealth} and the caller keeps using the SQLite L3 pool
 * (brute-force vector scan), which is exactly what happens when the option is
 * disabled.
 *
 * `syncColdIndex` is the only writer. It reads `tier = 3` rows with a stored
 * vector, decodes them, filters rows that belong to another embedding model or
 * dimension (marking the mirror stale rather than mixing vector spaces), hands
 * the survivors to the adapter and records a small JSON document in the
 * `cold_index_meta` table. That document is what lets a later process decide
 * whether its mirror is still the one the current model wrote (first sync /
 * rebuild) or whether it can be appended to.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { createRequire } from 'node:module'
import { nowMs } from '../util/time.ts'
import { decodeVector } from './vectors.ts'

/** One vector as the cold mirror stores it. */
export interface ColdVectorEntry {
  /** Memory id; SQLite remains the owner of the row. */
  id: string
  /** Embedding values exactly as stored in SQLite. */
  vector: Float32Array
  /** `${protocol}|${model}|${dim}` of the producing model, when known. */
  signature: string | null
}

/**
 * One mirror hit.
 *
 * `score` is a cosine approximation. The brute-force adapter computes the exact
 * cosine in `[-1, 1]`; the LanceDB adapter derives an approximation in
 * `[0, 1]` from the stored L2 distance (`1 - distance / 2`, documented on
 * {@link createLanceColdIndex}) because LanceDB's default table metric is L2.
 * Both adapters therefore rank best-first and callers must treat the value as a
 * ranking signal, not as an exact similarity across adapters.
 */
export interface ColdSearchHit {
  /** Memory id. */
  id: string
  /** Cosine-like score; higher is more similar. */
  score: number
}

/** State of one mirror, as the health surface reports it. */
export interface ColdIndexHealth {
  /** `false` when the mirror is unusable (stale, corrupt or failed). */
  ok: boolean
  /** Which adapter this index is. */
  kind: 'lancedb' | 'bruteforce' | 'unavailable'
  /** Entries currently mirrored. */
  entries: number
  /** Embedding signature the mirror was written with, when known. */
  signature: string | null
  /** `true` when the mirror must not answer and the caller should fall back. */
  stale: boolean
  /** Value-free reason of the last failure, when there is one. */
  error?: string
}

/** The cold index handed to retrieval and the dream phase. */
export interface ColdVectorIndex {
  /** Which adapter is behind this index. */
  readonly kind: 'lancedb' | 'bruteforce' | 'unavailable'
  /** Replace or append the mirrored entries. */
  sync(entries: ColdVectorEntry[], opts?: { replace?: boolean }): Promise<void>
  /** Rank the mirrored vectors against `query`, best first. */
  search(query: Float32Array, opts?: { limit?: number; signal?: AbortSignal }): Promise<ColdSearchHit[]>
  /** Current mirror state; never throws. */
  health(): Promise<ColdIndexHealth>
  /** Release any native or in-memory resources. */
  close(): Promise<void>
}

/** Report of one {@link syncColdIndex} call. */
export interface ColdSyncResult {
  /** Entries written to the mirror. */
  synced: number
  /** L3 rows skipped because they belong to another model or dimension. */
  skipped: number
  /** `true` when the mirror must not be trusted for vector ranking. */
  stale: boolean
  /** Value-free notes; a dream run appends them to its warnings. */
  warnings: string[]
}

/** Persisted mirror identity, stored as one JSON row in `cold_index_meta`. */
interface ColdIndexMeta {
  kind: ColdVectorIndex['kind']
  entries: number
  signature: string | null
  dim: number | null
  syncedAt: number
}

/** Name of the SQLite table that records the mirror identity. */
export const COLD_META_TABLE = 'cold_index_meta'

/** Default number of results one cold search returns. */
export const DEFAULT_COLD_SEARCH_LIMIT = 50

/** Default cap on the rows one sync mirrors (`retrieval.cold.maxEntries`). */
export const DEFAULT_COLD_SYNC_LIMIT = 50_000

/** Hard entry cap of the in-memory adapter; beyond it the mirror is stale. */
export const BRUTEFORCE_COLD_MAX_ENTRIES = 200_000

/** Table name used when the caller configures none. */
const DEFAULT_COLD_TABLE = 'memories'

/** `CREATE TABLE` of the mirror identity row; created lazily, no migration. */
const COLD_META_DDL = `CREATE TABLE IF NOT EXISTS ${COLD_META_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
)`

/**
 * Describe an arbitrary thrown value without assuming it is an `Error`.
 *
 * @param error Thrown value.
 * @returns Its message, or its string form.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Clamp a requested result count to a positive integer.
 *
 * @param value Caller value, possibly missing or invalid.
 * @param fallback Value to use when `value` is not positive.
 * @returns A positive integer.
 */
function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback
  return Math.floor(value)
}

/**
 * Read the vector size out of an embedding signature.
 *
 * The format is `${protocol}|${model}|${dim}`; only a trailing all-digit
 * segment counts. This mirrors the parser in `vectors.ts` so a cold mirror and
 * the SQLite index never disagree about what a signature expects.
 *
 * @param signature Signature, possibly `null` or not in that format.
 * @returns The declared size, or `undefined` when it cannot be read.
 */
function dimensionFromSignature(signature: string | null): number | undefined {
  if (typeof signature !== 'string') return undefined
  const separator = signature.lastIndexOf('|')
  if (separator < 0) return undefined
  const tail = signature.slice(separator + 1)
  if (!/^\d+$/.test(tail)) return undefined
  const dimension = Number.parseInt(tail, 10)
  return dimension > 0 ? dimension : undefined
}

/**
 * Euclidean norm of one vector.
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
 * Check that a decoded vector carries only finite numbers.
 *
 * @param vector Vector to inspect.
 * @returns `true` when every entry is a finite number.
 */
function isFiniteVector(vector: Float32Array): boolean {
  for (let index = 0; index < vector.length; index += 1) {
    if (!Number.isFinite(vector[index])) return false
  }
  return true
}

/**
 * Cosine similarity between a query and one mirrored vector.
 *
 * @param query Query vector.
 * @param queryNorm Precomputed norm of the query.
 * @param stored Mirrored vector, same length as the query.
 * @param storedNorm Precomputed norm of the stored vector.
 * @returns Cosine in `[-1, 1]`, clamped against float32 rounding.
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
 * Clamp a similarity approximation onto `[0, 1]`.
 *
 * The LanceDB path derives its score from an L2 distance, which can drift a
 * little outside the cosine range on real data; the ranking signal stays
 * usable, and the clamped value keeps the pipeline's `[0, 1]` score contract.
 *
 * @param value Unclamped score.
 * @returns A finite score in `[0, 1]`.
 */
function clampUnitScore(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Compare two ids so a tie sorts by id ascending.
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
 * Convert a caller-provided vector to a `Float32Array` copy.
 *
 * @param value Vector as supplied by an adapter caller.
 * @returns A `Float32Array`, or `null` when the value is not a usable vector.
 */
function asVector(value: Float32Array | number[] | undefined): Float32Array | null {
  if (value instanceof Float32Array) return value
  if (Array.isArray(value)) return Float32Array.from(value)
  return null
}

/**
 * Build an exact, in-memory cold index.
 *
 * Ranking is plain cosine over a `Map` of `id → {vector, signature}`. Appending
 * replaces an existing id (the mirror is keyed by memory id), and `replace`
 * clears the mirror first. A vector of another dimension or embedding model
 * marks the whole mirror stale and is refused instead of being compared, and a
 * mirror above {@link BRUTEFORCE_COLD_MAX_ENTRIES} is refused for the same
 * reason: a half-trusted mirror would silently lose L3 matches.
 *
 * Only a non-empty, finite vector is accepted; zero-norm vectors are legal on
 * write but have no direction, so {@link ColdVectorIndex.search} skips them.
 *
 * @param initial Entries to seed the mirror with, when the caller has them.
 * @returns A {@link ColdVectorIndex} with no dependencies and no I/O.
 */
export function createBruteforceColdIndex(initial: ColdVectorEntry[] = []): ColdVectorIndex {
  const entries = new Map<string, { vector: Float32Array; signature: string | null }>()
  let signature: string | null = null
  let dimension: number | undefined
  let stale = false
  let errorText: string | undefined
  let closed = false

  /**
   * Mark the mirror stale and remember why. The first reason wins: it is the
   * cause a reader needs, while later failures are usually consequences.
   *
   * @param message Value-free description.
   */
  function fail(message: string): void {
    stale = true
    errorText ??= message
  }

  /** Reject any use of an index that the owner already closed. */
  function assertOpen(): void {
    if (closed) throw new Error('cold index is closed')
  }

  /**
   * Validate and store one entry.
   *
   * @param item Entry to store.
   * @throws {Error} when the vector is unusable or conflicts with the mirror.
   */
  function insert(item: ColdVectorEntry): void {
    const vector = asVector(item.vector)
    if (vector === null || vector.length === 0) {
      fail('cold index entry has no vector')
      throw new Error(`cold index entry ${item.id} has no vector`)
    }
    if (!isFiniteVector(vector)) {
      fail('cold index entry has a non-finite value')
      throw new Error(`cold index entry ${item.id} has a non-finite vector value`)
    }
    if (dimension !== undefined && vector.length !== dimension) {
      fail('cold index entry has another dimension')
      throw new Error(
        `cold index entry ${item.id} has ${vector.length} dimensions but the mirror holds ${dimension}`,
      )
    }
    if (
      item.signature !== null &&
      signature !== null &&
      item.signature !== signature
    ) {
      fail('cold index entry belongs to another embedding signature')
      throw new Error(
        `cold index entry ${item.id} uses signature "${item.signature}" but the mirror holds "${signature}"`,
      )
    }
    dimension ??= vector.length
    signature ??= item.signature
    entries.set(item.id, { vector, signature: item.signature })
  }

  async function sync(
    incoming: ColdVectorEntry[],
    opts: { replace?: boolean } = {},
  ): Promise<void> {
    assertOpen()
    if (!Array.isArray(incoming)) throw new Error('cold index sync: entries must be an array')
    const replace = opts.replace === true

    // Validate the cap before touching the mirror, so a rejected replace keeps
    // the previous (usable) contents instead of leaving an empty index behind.
    const known = replace ? 0 : entries.size
    const additions = replace
      ? incoming.length
      : incoming.filter((item) => !entries.has(item.id)).length
    if (known + additions > BRUTEFORCE_COLD_MAX_ENTRIES) {
      fail(
        `cold index entry cap of ${BRUTEFORCE_COLD_MAX_ENTRIES} exceeded (${known + additions} entries)`,
      )
      throw new Error(
        `cold index entry cap of ${BRUTEFORCE_COLD_MAX_ENTRIES} exceeded (${known + additions} entries)`,
      )
    }

    if (replace) {
      entries.clear()
      signature = null
      dimension = undefined
      stale = false
      errorText = undefined
    }
    for (const item of incoming) insert(item)
  }

  async function search(
    query: Float32Array,
    opts: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ColdSearchHit[]> {
    assertOpen()
    opts.signal?.throwIfAborted()
    const limit = positiveInteger(opts.limit, DEFAULT_COLD_SEARCH_LIMIT)
    if (!(query instanceof Float32Array) || query.length === 0) return []
    if (!isFiniteVector(query)) return []

    const queryNorm = normOf(query)
    if (queryNorm === 0) return []
    if (dimension !== undefined && query.length !== dimension) {
      fail(
        `cold index query has ${query.length} dimensions but the mirror holds ${dimension}`,
      )
      return []
    }

    const hits: ColdSearchHit[] = []
    for (const [id, stored] of entries) {
      if (stored.vector.length !== query.length) continue
      const storedNorm = normOf(stored.vector)
      // A zero-norm vector has no direction; it cannot be ranked honestly.
      if (storedNorm === 0) continue
      hits.push({ id, score: cosineSimilarity(query, queryNorm, stored.vector, storedNorm) })
    }
    hits.sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
    opts.signal?.throwIfAborted()
    return hits.slice(0, limit)
  }

  async function health(): Promise<ColdIndexHealth> {
    return {
      ok: !stale,
      kind: 'bruteforce',
      entries: entries.size,
      signature,
      stale,
      ...(errorText === undefined ? {} : { error: errorText }),
    }
  }

  async function close(): Promise<void> {
    closed = true
    entries.clear()
  }

  if (!Array.isArray(initial)) throw new Error('cold index: initial entries must be an array')
  if (initial.length > BRUTEFORCE_COLD_MAX_ENTRIES) {
    fail(
      `cold index entry cap of ${BRUTEFORCE_COLD_MAX_ENTRIES} exceeded (${initial.length} entries)`,
    )
    throw new Error(
      `cold index entry cap of ${BRUTEFORCE_COLD_MAX_ENTRIES} exceeded (${initial.length} entries)`,
    )
  }
  for (const item of initial) insert(item)

  return { kind: 'bruteforce', sync, search, health, close }
}

/**
 * Resolve the optional LanceDB package without importing it.
 *
 * The plugin and the retrieval runtime are created synchronously, but the kind
 * of the cold index must be known before the first search (the pipeline only
 * takes the mirror path for `lancedb`). A synchronous resolution check answers
 * that question without loading the native module; the module itself is still
 * imported lazily inside {@link createLanceColdIndex}.
 *
 * @returns `true` when `@lancedb/lancedb` can be resolved from this package.
 */
export function isLanceDbInstalled(): boolean {
  try {
    createRequire(import.meta.url).resolve('@lancedb/lancedb')
    return true
  } catch {
    return false
  }
}

/**
 * Normalize a configured table name to something LanceDB can create.
 *
 * @param table Caller table name.
 * @returns A safe table name; the documented default when none was given.
 */
function normalizeTableName(table: string | undefined): string {
  const trimmed = typeof table === 'string' ? table.trim() : ''
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed) ? trimmed : DEFAULT_COLD_TABLE
}

/**
 * Build the LanceDB cold mirror, or `null` when the optional package is absent.
 *
 * The dynamic `import()` is deliberately inside this adapter: the package is an
 * optional native dependency, so a missing (or unloadable) module is a normal
 * condition — the caller falls back to the brute-force mirror — never a plugin
 * load failure. Every LanceDB value is typed `any` because the package has no
 * installed types here and its API differs between versions; only this adapter
 * touches it.
 *
 * The table is created lazily with the `{id, vector, signature}` columns, the
 * default L2 metric is left in place, and search converts the returned
 * `_distance` to the ranking score `1 - distance / 2`. That is an approximation
 * of cosine for normalized vectors (for unit vectors `‖a-b‖² = 2 - 2·cos`, so
 * `1 - distance / 2` tracks cosine but is not exact); callers treat it as a
 * ranking signal, never as an exact similarity.
 *
 * @param dir Directory the LanceDB database lives in.
 * @param opts Table name, expected signature and expected dimension.
 * @returns A lazy LanceDB-backed index, or `null` when the module is missing.
 */
export async function createLanceColdIndex(
  dir: string,
  opts: { table?: string; signature?: string | null; dim?: number } = {},
): Promise<ColdVectorIndex | null> {
  let lance: any
  try {
    // The specifier is a variable on purpose: TypeScript must not try to
    // resolve an optional dependency that is intentionally not installed.
    const packageName = '@lancedb/lancedb'
    lance = await import(packageName)
  } catch {
    return null
  }

  const tableName = normalizeTableName(opts.table)
  const expectedSignature = opts.signature ?? null
  const expectedDim =
    opts.dim !== undefined && Number.isFinite(opts.dim) && opts.dim > 0
      ? Math.floor(opts.dim)
      : dimensionFromSignature(expectedSignature)

  let connection: any
  let table: any
  let entries = 0
  let signature = expectedSignature
  let stale = false
  let errorText: string | undefined
  let closed = false

  /**
   * Mark the mirror unusable and remember a value-free reason.
   *
   * @param message Description of the failure.
   */
  function fail(message: string): void {
    stale = true
    errorText ??= message
  }

  /** Reject any use of an index that the owner already closed. */
  function assertOpen(): void {
    if (closed) throw new Error('cold index is closed')
  }

  /**
   * Open (once) the LanceDB connection for this index.
   *
   * @returns The connection handle, typed `any`.
   */
  async function connect(): Promise<any> {
    if (connection !== undefined) return connection
    try {
      connection = await lance.connect(dir)
    } catch (error) {
      fail(`cold index connection failed: ${messageOf(error)}`)
      throw error
    }
    return connection
  }

  /**
   * Open (once) the mirror table.
   *
   * @returns The table handle, typed `any`.
   * @throws {Error} when the table does not exist yet; callers create it.
   */
  async function openTable(): Promise<any> {
    if (table !== undefined) return table
    const conn = await connect()
    table = await conn.openTable(tableName)
    return table
  }

  /**
   * Serialize entries into the shape LanceDB stores.
   *
   * @param items Entries to store.
   * @returns Row objects with plain arrays (LanceDB infers the vector column).
   */
  function rowsOf(items: ColdVectorEntry[]): Array<Record<string, unknown>> {
    return items.map((item) => ({
      id: item.id,
      vector: Array.from(item.vector),
      // A null signature column would make Arrow infer an all-null type on a
      // fresh mirror; the empty string keeps the column a string. The real
      // signature is recorded in the SQLite metadata.
      signature: item.signature ?? '',
    }))
  }

  /**
   * Validate entries against the expected signature and dimension.
   *
   * @param items Entries about to be written.
   * @throws {Error} on a signature or dimension conflict.
   */
  function validate(items: ColdVectorEntry[]): void {
    for (const item of items) {
      const vector = asVector(item.vector)
      if (vector === null || vector.length === 0 || !isFiniteVector(vector)) {
        fail('cold index entry has no usable vector')
        throw new Error(`cold index entry ${item.id} has no usable vector`)
      }
      if (expectedDim !== undefined && vector.length !== expectedDim) {
        fail('cold index entry has another dimension')
        throw new Error(
          `cold index entry ${item.id} has ${vector.length} dimensions but the cold index expects ${expectedDim}`,
        )
      }
      if (expectedSignature !== null && item.signature !== expectedSignature) {
        fail('cold index entry belongs to another embedding signature')
        throw new Error(
          `cold index entry ${item.id} uses signature "${item.signature}" but the cold index expects "${expectedSignature}"`,
        )
      }
    }
  }

  /**
   * Create the mirror table (empty tables included).
   *
   * LanceDB's `createTable` accepts either rows or a schema and the accepted
   * schema shape changed between releases, so the empty-table path tries both
   * documented forms. A real installation is the only place this runs.
   *
   * @param conn LanceDB connection.
   * @param rows Serialized entries; may be empty.
   * @returns The created table handle, typed `any`.
   */
  async function createTable(conn: any, rows: Array<Record<string, unknown>>): Promise<any> {
    if (rows.length > 0) return await conn.createTable(tableName, rows)
    const dimension = expectedDim ?? 1
    // Release-dependent empty-table helpers are tried in order; the first one
    // that works wins. A real installation is the only place this runs, which
    // is why the adapter keeps every variant behind `any` + try/catch.
    if (typeof conn.createEmptyTable === 'function') {
      try {
        return await conn.createEmptyTable(tableName, {
          id: 'string',
          vector: `vector(${dimension})`,
          signature: 'string',
        })
      } catch {
        // Fall through to the data-inferred forms below.
      }
    }
    try {
      return await conn.createTable(tableName, {
        schema: { id: 'string', vector: `vector(${dimension})`, signature: 'string' },
      })
    } catch {
      // Older/newer releases infer the vector type from data only: create one
      // placeholder row, then remove it.
      const created = await conn.createTable(tableName, [
        { id: '', vector: new Array(dimension).fill(0), signature: '' },
      ])
      try {
        await created.delete("id = ''")
      } catch {
        // A leftover placeholder is harmless: search ignores the empty id.
      }
      return created
    }
  }

  async function sync(
    incoming: ColdVectorEntry[],
    syncOpts: { replace?: boolean } = {},
  ): Promise<void> {
    assertOpen()
    if (!Array.isArray(incoming)) throw new Error('cold index sync: entries must be an array')
    validate(incoming)
    const rows = rowsOf(incoming)
    const replace = syncOpts.replace === true

    try {
      const conn = await connect()
      if (replace) {
        try {
          await conn.dropTable(tableName)
        } catch {
          // A missing table is the normal first-sync state.
        }
        table = undefined
        table = await createTable(conn, rows)
        entries = rows.length
      } else {
        let opened: any
        try {
          opened = await openTable()
        } catch {
          table = await createTable(conn, rows)
          entries = rows.length
          signature = incoming.find((item) => item.signature !== null)?.signature ?? signature
          return
        }
        if (rows.length > 0) {
          // `mergeInsert` keeps one row per memory id on releases that expose
          // it; `add` is the documented fallback for older ones. Duplicate ids
          // would only cost ranking precision, never correctness, because the
          // pipeline re-loads the real rows from SQLite.
          if (typeof opened.mergeInsert === 'function') {
            try {
              await opened
                .mergeInsert('id')
                .whenMatchedUpdateAll()
                .whenNotMatchedInsertAll()
                .execute(rows)
            } catch {
              await opened.add(rows)
            }
          } else {
            await opened.add(rows)
          }
          entries += rows.length
        }
      }
      signature = incoming.find((item) => item.signature !== null)?.signature ?? signature
    } catch (error) {
      if (errorText === undefined) fail(`cold index write failed: ${messageOf(error)}`)
      throw error
    }
  }

  async function search(
    query: Float32Array,
    searchOpts: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ColdSearchHit[]> {
    assertOpen()
    searchOpts.signal?.throwIfAborted()
    const limit = positiveInteger(searchOpts.limit, DEFAULT_COLD_SEARCH_LIMIT)
    if (!(query instanceof Float32Array) || query.length === 0) return []
    if (!isFiniteVector(query)) return []
    if (expectedDim !== undefined && query.length !== expectedDim) {
      fail(
        `cold index query has ${query.length} dimensions but the cold index expects ${expectedDim}`,
      )
      return []
    }

    try {
      const opened = await openTable()
      const values = Array.from(query)
      // `search()` with the vector column argument is stable across releases;
      // the single-argument form is the newer convenience overload.
      const builder =
        typeof opened.search === 'function' ? opened.search(values, 'vector') : null
      const rows: any[] = await (builder ?? opened.search(values)).limit(limit).toArray()
      const hits: ColdSearchHit[] = []
      for (const row of rows) {
        const id = row?.id
        if (typeof id !== 'string' || id === '') continue
        const distance = Number(row?._distance)
        // L2 distance → rank score in [0, 1]; see the module/function doc.
        hits.push({
          id,
          score: clampUnitScore(1 - (Number.isFinite(distance) ? distance / 2 : 0)),
        })
      }
      hits.sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
      return hits.slice(0, limit)
    } catch (error) {
      fail(`cold index search failed: ${messageOf(error)}`)
      throw error
    }
  }

  async function health(): Promise<ColdIndexHealth> {
    // Once the table is open, its own row count is the authoritative entry
    // count: an append-only sync counter would double-count a re-synced id.
    if (table !== undefined) {
      try {
        const total = Number(await table.countRows())
        if (Number.isFinite(total) && total >= 0) entries = total
      } catch {
        // A table that cannot be counted is still reported with the last known
        // count; the failure itself is already recorded when it happened.
      }
    }
    return {
      ok: !stale,
      kind: 'lancedb',
      entries,
      signature,
      stale,
      ...(errorText === undefined ? {} : { error: errorText }),
    }
  }

  async function close(): Promise<void> {
    closed = true
    table = undefined
    const handle = connection
    connection = undefined
    try {
      await handle?.close?.()
    } catch {
      // Closing an optional native handle must never fail an unload.
    }
  }

  return { kind: 'lancedb', sync, search, health, close }
}

/**
 * Create the cold index the configuration asks for, with the documented
 * fallback contract.
 *
 * - `bruteforce` is taken as-is and never warns.
 * - `auto` uses LanceDB when it can be imported and the brute-force mirror
 *   otherwise, warning once.
 * - `lancedb` is an explicit request: a missing or failing package falls back
 *   to the brute-force mirror with exactly one value-free warning.
 *
 * The warning never includes the directory, a database path or an error
 * message; it only names the optional dependency, so it stays credential-free.
 *
 * @param choice Configured backend.
 * @param opts Directory, table name, expected signature/dimension and logger.
 * @returns A usable cold index; this function does not fail on a missing package.
 */
export async function createColdIndex(
  choice: 'auto' | 'lancedb' | 'bruteforce',
  opts: {
    dir: string
    table?: string
    signature?: string | null
    dim?: number
    logger?: { warn(msg: string): void }
  },
): Promise<ColdVectorIndex> {
  if (choice === 'bruteforce') return createBruteforceColdIndex()

  try {
    const lance = await createLanceColdIndex(opts.dir, {
      ...(opts.table === undefined ? {} : { table: opts.table }),
      ...(opts.signature === undefined ? {} : { signature: opts.signature }),
      ...(opts.dim === undefined ? {} : { dim: opts.dim }),
    })
    if (lance !== null) return lance
  } catch {
    // The adapter reports its own health; creation falls through to the
    // dependency-free mirror instead of failing the plugin.
  }

  try {
    opts.logger?.warn(
      'cold vector index: @lancedb/lancedb is unavailable; using the brute-force cold index',
    )
  } catch {
    // Logging is best-effort.
  }
  return createBruteforceColdIndex()
}

/**
 * Wrap an asynchronously created cold index behind the synchronous interface.
 *
 * The plugin is built synchronously, but the optional LanceDB package can only
 * be imported asynchronously. This facade reports the expected kind immediately
 * (resolved from {@link isLanceDbInstalled}) and awaits the real adapter on the
 * first operation. A failed creation degrades to an unavailable health state
 * and empty results instead of failing the search or the dream task.
 *
 * @param kind Kind the loader is expected to resolve to.
 * @param load Creates the real adapter.
 * @returns A facade that delegates every operation to the loaded adapter.
 */
export function createLazyColdIndex(
  kind: 'lancedb' | 'bruteforce',
  load: () => Promise<ColdVectorIndex>,
): ColdVectorIndex {
  let resolved: ColdVectorIndex | undefined
  let pending: Promise<ColdVectorIndex> | undefined

  /** Load the real adapter once. */
  function ensure(): Promise<ColdVectorIndex> {
    if (pending === undefined) {
      pending = load().then((index) => {
        resolved = index
        return index
      })
      // Keep a failed load from becoming an unhandled rejection when only
      // `health()` (which awaits the same promise) ever reads it.
      void pending.catch(() => undefined)
    }
    return pending
  }

  return {
    get kind(): 'lancedb' | 'bruteforce' {
      const actual = resolved?.kind
      return actual === 'bruteforce' ? 'bruteforce' : actual === 'lancedb' ? 'lancedb' : kind
    },
    async sync(entries, opts) {
      await (await ensure()).sync(entries, opts)
    },
    async search(query, opts) {
      // Errors are left to the caller: the pipeline distinguishes "the mirror
      // answered nothing" (a clean fallback) from "the mirror is broken"
      // (`degraded` plus `cold-fallback`). Swallowing them here would lose that
      // distinction.
      return (await ensure()).search(query, opts)
    },
    async health() {
      // Loading is cheap (the optional import is attempted once) and lets the
      // health surface report the adapter that actually serves this process
      // instead of the kind guessed before it resolved.
      try {
        return await (await ensure()).health()
      } catch (error) {
        return {
          ok: false,
          kind,
          entries: 0,
          signature: null,
          stale: true,
          error: messageOf(error),
        }
      }
    },
    async close() {
      const target = resolved ?? (pending === undefined ? undefined : await pending.catch(() => undefined))
      try {
        await target?.close()
      } catch {
        // Closing must not fail an unload.
      }
    },
  }
}

/**
 * Make sure the mirror identity table exists.
 *
 * The table is created lazily rather than in a schema migration: the cold
 * mirror is optional, so a store that never enables it must not carry its
 * bookkeeping (or pay a migration for it).
 *
 * @param db Open memory database.
 */
function ensureColdMetaTable(db: DatabaseSync): void {
  db.exec(COLD_META_DDL)
}

/**
 * Read the stored mirror identity.
 *
 * @param db Open memory database.
 * @returns The parsed metadata, or `null` when absent or unreadable.
 */
function readColdIndexMeta(db: DatabaseSync): ColdIndexMeta | null {
  try {
    const row = db.prepare(`SELECT value FROM ${COLD_META_TABLE} WHERE id = 1`).get()
    const value = row?.value
    if (typeof value !== 'string') return null
    const parsed = JSON.parse(value) as Partial<ColdIndexMeta>
    if (parsed === null || typeof parsed !== 'object') return null
    return {
      kind:
        parsed.kind === 'lancedb' || parsed.kind === 'bruteforce'
          ? parsed.kind
          : 'bruteforce',
      entries: typeof parsed.entries === 'number' && Number.isFinite(parsed.entries) ? parsed.entries : 0,
      signature: typeof parsed.signature === 'string' ? parsed.signature : null,
      dim: typeof parsed.dim === 'number' && Number.isFinite(parsed.dim) ? parsed.dim : null,
      syncedAt: typeof parsed.syncedAt === 'number' && Number.isFinite(parsed.syncedAt) ? parsed.syncedAt : 0,
    }
  } catch {
    return null
  }
}

/**
 * Persist the mirror identity with one parameterized upsert.
 *
 * The write is a single statement, so readers never observe a half-written
 * document; a failure is part of the caller's error handling.
 *
 * @param db Open memory database.
 * @param meta Metadata to store.
 */
function writeColdIndexMeta(db: DatabaseSync, meta: ColdIndexMeta): void {
  ensureColdMetaTable(db)
  db.prepare(
    `INSERT INTO ${COLD_META_TABLE} (id, value) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
  ).run(JSON.stringify(meta))
}

/**
 * Treat a SQLite BLOB column as a buffer without copying.
 *
 * @param value Raw column value.
 * @returns A buffer over the stored bytes, or `undefined` for a non-BLOB.
 */
function asBuffer(value: SQLOutputValue): Buffer | undefined {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  return undefined
}

/**
 * Mirror the L3 pool into the cold index.
 *
 * The read is bounded by `limit` and ordered newest first, mirroring the vector
 * index's scan order. Rows are filtered by the current embedding signature and
 * dimension: a row embedded by another model would put unrelated numbers into
 * the same mirror, so it is skipped and the sync reports `stale` (the caller —
 * a dream run or a search — then keeps using the SQLite L3 pool). A skipped
 * row is never a reason to throw; the only fatal errors are database ones.
 *
 * The first sync of a mirror (no metadata, another adapter, another signature
 * or another dimension) replaces the mirror instead of appending to one that
 * describes a different model. A successful sync records
 * `{kind, entries, signature, dim, syncedAt}` in `cold_index_meta`, which is
 * what a later process reads to decide between append and rebuild.
 *
 * @param db Open memory database (the authority for L3).
 * @param index Cold mirror to write.
 * @param opts Expected signature, event time and row cap.
 * @returns How much was mirrored and whether the mirror became stale.
 */
export async function syncColdIndex(
  db: DatabaseSync,
  index: ColdVectorIndex,
  opts: { signature: string | null; now?: number; limit?: number },
): Promise<ColdSyncResult> {
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : nowMs()
  const limit = positiveInteger(opts.limit, DEFAULT_COLD_SYNC_LIMIT)
  const expectedSignature = opts.signature
  const warnings: string[] = []

  if (index.kind === 'unavailable') {
    return {
      synced: 0,
      skipped: 0,
      stale: true,
      warnings: ['cold index is unavailable; the SQLite L3 pool is used instead'],
    }
  }

  ensureColdMetaTable(db)
  const previous = readColdIndexMeta(db)
  const signatureDim = dimensionFromSignature(expectedSignature)
  let expectedDim = signatureDim

  // One extra row tells truncation apart from a store that happens to hold
  // exactly `limit` rows.
  const rows = db
    .prepare(
      `SELECT id, vector, embedding_signature
         FROM memories
        WHERE tier = 3 AND vector IS NOT NULL AND status IN ('active', 'archived')
        ORDER BY updated_at DESC, id DESC
        LIMIT ?`,
    )
    .all(limit + 1) as Array<Record<string, SQLOutputValue>>

  let skipped = 0
  let stale = false
  let signatureSkipped = 0
  let dimensionSkipped = 0
  const entries: ColdVectorEntry[] = []
  const inspected = rows.length > limit ? rows.slice(0, limit) : rows
  if (rows.length > limit) {
    warnings.push(`cold index sync truncated at ${limit} memories`)
  }

  for (const row of inspected) {
    const rowSignature =
      typeof row.embedding_signature === 'string' ? row.embedding_signature : null
    if (expectedSignature !== null && rowSignature !== expectedSignature) {
      skipped += 1
      signatureSkipped += 1
      continue
    }

    const bytes = asBuffer(row.vector)
    if (bytes === undefined) {
      // The SQL predicate already required a BLOB; anything else is corruption
      // and simply has no place in the mirror.
      skipped += 1
      continue
    }
    let vector: Float32Array
    try {
      vector = decodeVector(bytes)
    } catch {
      skipped += 1
      continue
    }
    if (!isFiniteVector(vector)) {
      skipped += 1
      continue
    }
    expectedDim ??= vector.length
    if (vector.length !== expectedDim) {
      skipped += 1
      dimensionSkipped += 1
      continue
    }

    entries.push({
      id: typeof row.id === 'string' ? row.id : String(row.id ?? ''),
      vector,
      signature: rowSignature,
    })
  }

  if (signatureSkipped > 0) {
    stale = true
    warnings.push(
      `cold index is stale: ${signatureSkipped} tier-3 memories were embedded by another model`,
    )
  }
  if (dimensionSkipped > 0) {
    stale = true
    warnings.push(
      `cold index is stale: ${dimensionSkipped} tier-3 memories have another vector dimension`,
    )
  }

  const replace =
    previous === null ||
    previous.kind !== index.kind ||
    previous.signature !== expectedSignature ||
    (previous.dim !== null && expectedDim !== undefined && previous.dim !== expectedDim)

  try {
    await index.sync(entries, { replace })
  } catch (error) {
    stale = true
    warnings.push(`cold index sync failed: ${messageOf(error)}`)
    return { synced: 0, skipped, stale, warnings }
  }

  let health: ColdIndexHealth | undefined
  try {
    health = await index.health()
  } catch {
    health = undefined
  }
  if (health?.stale === true) stale = true

  writeColdIndexMeta(db, {
    kind: index.kind,
    entries: health?.entries ?? entries.length,
    signature: expectedSignature,
    dim: expectedDim ?? null,
    syncedAt: now,
  })

  return { synced: entries.length, skipped, stale, warnings }
}
