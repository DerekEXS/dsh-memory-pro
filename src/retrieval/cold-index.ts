/**
 * Cold-pool vector mirror — interface, dependency-free adapter and sync.
 * (Task 19, M8, design §9.1.)
 *
 * The three-tier store keeps L3/archived memories in SQLite forever: SQLite is
 * the **only authority** for text, metadata, hits and transactions. This module
 * adds an *optional* acceleration on top of it — a vector mirror of the L3 pool
 * that stores nothing but `{id, vector, signature}`. A search first asks the
 * mirror for ids, then loads the real rows from SQLite, so the mirror can never
 * answer with text of its own or make a memory exist that SQLite does not have.
 *
 * Two implementations share the {@link ColdVectorIndex} interface:
 *
 * 1. `lancedb` — the one adapter retrieval actually serves (`lancedb-index.ts`).
 * 2. `bruteforce` — an in-memory `Map` with exact cosine ranking. It is the
 *    dependency-free fallback the factory returns when the optional native
 *    package is absent, and the reference implementation of the interface. The
 *    pipeline does **not** serve it: the SQLite L3 scan is already an exact
 *    brute-force vector scan, so a second in-memory copy would only add cost.
 *
 * Nothing here is allowed to break retrieval or the dream task. A mirror that is
 * missing, stale, dimension-mismatched or throws is reported through
 * {@link ColdIndexHealth}, and the caller keeps using the SQLite L3 pool, which
 * is exactly what happens when the option is disabled.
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
 * `score` is the *adapter's* ranking signal only. The brute-force adapter
 * computes an exact cosine in `[-1, 1]`; the LanceDB adapter derives an
 * approximation from its stored L2 distance. Retrieval never gates on this
 * value: the pipeline uses these hits to select candidate ids and then computes
 * the exact cosine from the vectors stored in SQLite (R10), because the native
 * distance is unverified until the real release gate runs.
 */
export interface ColdSearchHit {
  /** Memory id. */
  id: string
  /** Adapter ranking score; higher is more similar. Never a relevance gate. */
  score: number
}

/** State of one mirror, as the health surface reports it. */
export interface ColdIndexHealth {
  /** `false` when the mirror is unusable (stale, corrupt or failed). */
  ok: boolean
  /** Which adapter this index is. `unavailable` means no mirror is wired. */
  kind: 'lancedb' | 'bruteforce' | 'unavailable'
  /** Entries currently mirrored. */
  entries: number
  /** Embedding signature the mirror was written with, when known. */
  signature: string | null
  /** Vector dimension the mirror holds, when known. */
  dim: number | null
  /** `true` when the mirror must not answer and the caller should fall back. */
  stale: boolean
  /** Value-free reason of the last failure, when there is one. */
  error?: string
}

/** How one sync writes the mirror. */
export interface ColdSyncOptions {
  /** Clear the mirror before writing. */
  replace?: boolean
  /**
   * Signature the mirror now holds. `null` means "not known / accept every
   * stored vector"; `undefined` leaves the previous expectation in place.
   */
  signature?: string | null
  /** Vector dimension the mirror now expects. */
  dim?: number
  /**
   * Mark the mirror untrusted after this write. `syncColdIndex` uses it when
   * the L3 pool contained rows of another model/dimension or was truncated, so
   * the incomplete mirror must not gate retrieval.
   */
  stale?: boolean
}

/** The cold index handed to retrieval and the dream phase. */
export interface ColdVectorIndex {
  /** Which adapter is behind this index. */
  readonly kind: 'lancedb' | 'bruteforce'
  /**
   * Monotonic write generation.
   *
   * It advances on every `sync()` attempt. A caller that caches `health()` for a
   * few seconds (the retrieval pipeline does) compares this value before reusing
   * a snapshot, so a dream sync that changes the mirror's state invalidates the
   * cached health immediately instead of letting a healthy snapshot hide a
   * healthy→stale transition for the rest of the cache lifetime.
   */
  readonly version: number
  /** Replace or append the mirrored entries. */
  sync(entries: ColdVectorEntry[], opts?: ColdSyncOptions): Promise<void>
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
  kind: 'lancedb' | 'bruteforce'
  entries: number
  signature: string | null
  dim: number | null
  syncedAt: number
  stale: boolean
}

/** Name of the SQLite table that records the mirror identity. */
export const COLD_META_TABLE = 'cold_index_meta'

/** Default number of results one cold search returns. */
export const DEFAULT_COLD_SEARCH_LIMIT = 50

/** Default cap on the rows one sync mirrors (`retrieval.cold.maxEntries`). */
export const DEFAULT_COLD_SYNC_LIMIT = 20_000

/**
 * Rows read from SQLite per page during a sync.
 *
 * The sync used to materialize the complete L3 pool in one `.all()` result and
 * then build a second array of decoded vectors, which is 3-4 copies of an
 * `maxEntries * dim * 4` byte pool. Keyset pagination bounds the transient row
 * objects to one page; the decoded entries are still required as the mirror's
 * input.
 */
const SYNC_READ_PAGE_ROWS = 2_000

/** Hard entry cap of the in-memory adapter; beyond it the mirror is stale. */
export const BRUTEFORCE_COLD_MAX_ENTRIES = 200_000

/** `CREATE TABLE` of the mirror identity row; created lazily, no migration. */
const COLD_META_DDL = `CREATE TABLE IF NOT EXISTS ${COLD_META_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
)`

/** Message recorded when a sync observed foreign rows or truncation. */
const STALE_AFTER_SYNC = 'cold index is stale after sync'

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
 * Normalize a caller-supplied expected dimension.
 *
 * @param value Dimension, possibly missing or invalid.
 * @returns A positive integer, or `undefined` when unusable.
 */
function asDimension(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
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
 * A successful sync is the recovery path: it clears a previously recorded
 * failure unless the write itself is explicitly marked stale (foreign rows or
 * truncation observed by {@link syncColdIndex}).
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
  let version = 0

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
    if (item.signature !== null && signature !== null && item.signature !== signature) {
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
    opts: ColdSyncOptions = {},
  ): Promise<void> {
    assertOpen()
    version += 1
    if (!Array.isArray(incoming)) throw new Error('cold index sync: entries must be an array')
    const replace = opts.replace === true
    const markedStale = opts.stale === true
    const expectedDimension = asDimension(opts.dim)
    if (opts.dim !== undefined && expectedDimension === undefined) {
      fail('cold index sync requested an unusable dimension')
      throw new Error(`cold index sync: ${opts.dim} is not a usable vector dimension`)
    }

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
      dimension = undefined
      signature = null
    }
    if (expectedDimension !== undefined) dimension = expectedDimension
    if (opts.signature !== undefined) signature = opts.signature
    for (const item of incoming) insert(item)

    // A successful write is authoritative about the current mirror state: it
    // clears an earlier failure, and carries the sync-level staleness when the
    // L3 pool held foreign rows or was truncated.
    stale = markedStale
    errorText = markedStale ? (errorText ?? STALE_AFTER_SYNC) : undefined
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
      dim: dimension ?? null,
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

  return {
    kind: 'bruteforce',
    get version(): number {
      return version
    },
    sync,
    search,
    health,
    close,
  }
}

/**
 * Wrap an asynchronously created cold index behind the synchronous interface.
 *
 * The plugin is built synchronously, but the optional LanceDB package can only
 * be imported asynchronously. This facade reports the expected kind immediately
 * and awaits the real adapter on the first operation. A failed creation degrades
 * to an unhealthy health state and empty results instead of failing the search
 * or the dream task; the pipeline ignores an adapter whose resolved kind is not
 * `lancedb`.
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
    get version(): number {
      // The loader resolves on the first dream sync or search; before that there
      // is no mirror state to invalidate.
      return resolved?.version ?? 0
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
      } catch {
        return {
          ok: false,
          kind,
          entries: 0,
          signature: null,
          dim: null,
          stale: true,
          error: 'cold index failed to load',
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
      entries:
        typeof parsed.entries === 'number' && Number.isFinite(parsed.entries)
          ? parsed.entries
          : 0,
      signature: typeof parsed.signature === 'string' ? parsed.signature : null,
      dim: typeof parsed.dim === 'number' && Number.isFinite(parsed.dim) ? parsed.dim : null,
      syncedAt:
        typeof parsed.syncedAt === 'number' && Number.isFinite(parsed.syncedAt)
          ? parsed.syncedAt
          : 0,
      stale: parsed.stale === true,
    }
  } catch {
    return null
  }
}

/**
 * The part of the persisted mirror identity a fresh adapter can start from.
 *
 * A new process has no in-memory table handle, so only `cold_index_meta` can
 * tell it that a mirror exists and how large it is. Without it a populated
 * persisted mirror would look `empty` until a dream sync opened the table.
 */
export interface ColdIndexMetaSeed {
  /** Entry count the last successful sync recorded. */
  entries: number
  /** Embedding signature the mirror was written with. */
  signature: string | null
  /** Vector dimension the mirror holds. */
  dim: number | null
  /** `true` when the last sync recorded an incomplete or mixed mirror. */
  stale: boolean
}

/**
 * Read the persisted mirror identity for a fresh adapter.
 *
 * @param db Open memory database.
 * @returns The seed a new adapter starts from, or `null` when no sync has run.
 */
export function readColdIndexSeed(db: DatabaseSync): ColdIndexMetaSeed | null {
  const meta = readColdIndexMeta(db)
  if (meta === null) return null
  return {
    entries: meta.entries,
    signature: meta.signature,
    dim: meta.dim,
    stale: meta.stale,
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
 * A sync is a **full replace** whenever appending cannot describe the current
 * L3 pool: first sync, another adapter/signature/dimension, a previously stale
 * mirror, a mirror larger than the cap, a truncated read, or a shrunken L3 set
 * (which prunes ids that left the pool, e.g. an archived memory promoted back to
 * L2). A growing L3 set is appended incrementally; a same-size churn is cleaned
 * up by the next size change, and dead ids can never leak into a result because
 * retrieval re-checks every candidate against SQLite.
 *
 * A successful sync records `{kind, entries, signature, dim, syncedAt, stale}`
 * in `cold_index_meta`, which is what a later process reads to decide between
 * append and rebuild.
 *
 * `limit: 0` disables the sync entirely (`retrieval.cold.maxEntries: 0`); it
 * writes neither the mirror nor its metadata.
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
  const limit = opts.limit === 0 ? 0 : positiveInteger(opts.limit, DEFAULT_COLD_SYNC_LIMIT)
  const warnings: string[] = []
  if (limit === 0) return { synced: 0, skipped: 0, stale: false, warnings }

  const expectedSignature = opts.signature
  const signatureDim = dimensionFromSignature(expectedSignature)
  let expectedDim = signatureDim

  // Probe the adapter first: the resolved kind and entry count decide whether
  // the write can append or must rebuild, and the health is authoritative about
  // a previously recorded failure.
  let before: ColdIndexHealth | undefined
  try {
    before = await index.health()
  } catch {
    before = undefined
  }
  const resolvedKind: 'lancedb' | 'bruteforce' =
    before?.kind === 'lancedb' || before?.kind === 'bruteforce' ? before.kind : index.kind

  ensureColdMetaTable(db)
  const previous = readColdIndexMeta(db)

  // One extra row tells truncation apart from a store that happens to hold
  // exactly `limit` rows. The read is keyset-paginated (`updated_at`, `id`) so
  // the complete L3 pool is never materialized as one result set; pages of
  // decoded entries are still needed as the mirror's input.
  const pageStatement = db.prepare(
    `SELECT id, vector, embedding_signature, updated_at
       FROM memories
      WHERE tier = 3 AND vector IS NOT NULL AND status IN ('active', 'archived')
        AND (updated_at, id) < (?, ?)
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`,
  )
  const firstPageStatement = db.prepare(
    `SELECT id, vector, embedding_signature, updated_at
       FROM memories
      WHERE tier = 3 AND vector IS NOT NULL AND status IN ('active', 'archived')
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`,
  )

  let skipped = 0
  let stale = false
  let signatureSkipped = 0
  let dimensionSkipped = 0
  const entries: ColdVectorEntry[] = []
  let truncated = false
  let inspected = 0
  let cursor: { updatedAt: number; id: string } | undefined
  while (inspected < limit + 1) {
    const pageSize = Math.min(SYNC_READ_PAGE_ROWS, limit + 1 - inspected)
    const rows = (
      cursor === undefined
        ? firstPageStatement.all(pageSize)
        : pageStatement.all(cursor.updatedAt, cursor.id, pageSize)
    ) as Array<Record<string, SQLOutputValue>>
    if (rows.length === 0) break
    for (const row of rows) {
      if (inspected >= limit) {
        // A row past the cap exists: the mirror would be incomplete.
        truncated = true
        break
      }
      inspected += 1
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
    if (truncated) break
    const last = rows[rows.length - 1]
    const lastAt = typeof last.updated_at === 'number' ? last.updated_at : Number(last.updated_at)
    const lastId = typeof last.id === 'string' ? last.id : String(last.id ?? '')
    if (!Number.isFinite(lastAt) || lastId === '') break
    cursor = { updatedAt: lastAt, id: lastId }
    if (rows.length < pageSize) break
  }
  if (truncated) {
    // An incomplete mirror may silently lose a match, so it is not a valid gate
    // and the SQLite L3 scan has to take over.
    stale = true
    warnings.push(
      `cold index sync truncated at ${limit} memories; the SQLite L3 pool serves retrieval until retrieval.cold.maxEntries is raised`,
    )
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

  // Compare against the larger of the adapter's knowledge and the persisted
  // identity. A fresh adapter that has not opened the table yet reports the
  // meta-seeded count (or 0 when the caller gave no seed), and the persisted
  // document is authoritative about how large the mirror used to be: without
  // this a restart would silently skip the shrink/over-cap replace and keep
  // dead ids in the mirror.
  const previousEntries = Math.max(before?.entries ?? 0, previous?.entries ?? 0)
  const replace =
    previous === null ||
    previous.kind !== resolvedKind ||
    previous.signature !== expectedSignature ||
    (previous.dim !== null && expectedDim !== undefined && previous.dim !== expectedDim) ||
    before?.stale === true ||
    truncated ||
    previous.stale ||
    entries.length < previousEntries ||
    previousEntries > limit

  try {
    await index.sync(entries, {
      replace,
      signature: expectedSignature,
      ...(expectedDim === undefined ? {} : { dim: expectedDim }),
      stale,
    })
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
    kind: resolvedKind,
    entries: health?.entries ?? entries.length,
    signature: expectedSignature,
    dim: expectedDim ?? health?.dim ?? null,
    syncedAt: now,
    stale,
  })

  return { synced: entries.length, skipped, stale, warnings }
}
