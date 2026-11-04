/**
 * Optional LanceDB cold mirror (Task 19, M8).
 *
 * `@lancedb/lancedb` is an **optional** native dependency (declared in
 * `optionalDependencies`, never required by the package, the test suite or CI)
 * and this module is the only place that touches it. The import is dynamic and
 * every LanceDB value is typed `any`, so a missing or unloadable package is a
 * normal condition — {@link createLanceColdIndex} returns `null` and the caller
 * degrades to "no cold mirror" instead of failing the plugin.
 *
 * The connection is lazy: the plugin can load without touching the native
 * module. The table is created only by a **non-empty** sync, because an empty
 * table would have to guess a vector dimension (`createEmptyTable`) and would
 * then reject the real vectors of a later sync. When the first real sync shows
 * another dimension, or a full replace is requested, the table is dropped and
 * recreated with the current rows; a restarted adapter also recreates it on a
 * dimension change, because the persisted identity (`cold_index_meta`) records
 * the dimension of the table on disk.
 *
 * A fresh process has no in-memory table handle, so the adapter is seeded with
 * that persisted identity and its first `health()` opens and counts the table.
 * A populated mirror therefore reports its real entry count after a restart
 * instead of looking empty; if the table cannot be opened or counted, the
 * persisted count is reported with `ok: false` and a fixed reason.
 *
 * The `_distance` LanceDB returns is used for candidate *ordering only*. R10's
 * absolute L3 gate is computed by the pipeline from the exact vectors stored in
 * SQLite, so an API/metric difference in a future LanceDB release cannot change
 * whether a memory is judged relevant.
 */
import { createRequire } from 'node:module'
import type {
  ColdIndexHealth,
  ColdIndexMetaSeed,
  ColdSearchHit,
  ColdSyncOptions,
  ColdVectorEntry,
  ColdVectorIndex,
} from './cold-index.ts'
import { createBruteforceColdIndex, DEFAULT_COLD_SEARCH_LIMIT } from './cold-index.ts'

/** Table name used when the caller configures none. */
const DEFAULT_COLD_TABLE = 'memories'

/**
 * Value-free reason reported when a health probe cannot verify the persisted
 * table. A fixed label keeps a native message or a database path out of the
 * health surface.
 */
const HEALTH_PROBE_FAILED = 'cold index health probe failed'

/**
 * Rows converted and handed to LanceDB per write call.
 *
 * A sync can carry `retrieval.cold.maxEntries` vectors; converting them all at
 * once (one plain JS array per vector) was a large transient allocation on top
 * of the decoded Float32Arrays. Chunking the write bounds that overhead to one
 * batch while keeping the table's final row count identical.
 */
const WRITE_BATCH_ROWS = 1_000

/**
 * Structural view of the optional module, kept `any` on purpose.
 *
 * The package has no installed types in this repository and its JS API differs
 * between releases; only this file may touch it.
 */
type LanceModule = any

/** Options of one LanceDB cold index. */
export interface LanceColdIndexOptions {
  /** LanceDB table name; invalid names fall back to `memories`. */
  table?: string
  /** Embedding signature the mirror is expected to hold, when known. */
  signature?: string | null
  /** Vector dimension the mirror is expected to hold, when known. */
  dim?: number
  /**
   * Persisted mirror identity read from `cold_index_meta`.
   *
   * A fresh process has no in-memory table handle; this seed is what lets it
   * report the real entry count when the table cannot be opened (and what makes
   * a sync after a restart prune or recreate instead of appending blindly).
   */
  meta?: ColdIndexMetaSeed
  /**
   * Test seam: resolves the optional module instead of importing it. Production
   * omits it; the unit suite uses an in-memory double so the table lifecycle is
   * exercised without the native package.
   */
  load?: () => Promise<LanceModule>
}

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
 * Check that a vector carries only finite numbers.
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
 * Normalize a caller-supplied dimension.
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
 * Resolve the optional LanceDB package without importing it.
 *
 * The plugin and the retrieval runtime are created synchronously, but the kind
 * of the cold index must be known before the first search. A synchronous
 * resolution check answers that question without loading the native module; the
 * module itself is still imported lazily inside {@link createLanceColdIndex}.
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
 * Build the LanceDB cold mirror, or `null` when the optional package is absent.
 *
 * The dynamic `import()` is deliberately inside this adapter: the package is an
 * optional native dependency, so a missing (or unloadable) module is a normal
 * condition — the caller falls back to "no mirror" — never a plugin load
 * failure.
 *
 * @param dir Directory the LanceDB database lives in.
 * @param opts Table name, expected signature/dimension and test loader.
 * @returns A lazy LanceDB-backed index, or `null` when the module is missing.
 */
export async function createLanceColdIndex(
  dir: string,
  opts: LanceColdIndexOptions = {},
): Promise<ColdVectorIndex | null> {
  let lance: LanceModule
  try {
    lance = await (opts.load === undefined ? importLanceDb() : opts.load())
  } catch {
    return null
  }

  const seed = opts.meta
  const tableName = normalizeTableName(opts.table)
  let signature = opts.signature ?? seed?.signature ?? null
  // The persisted dimension describes the table on disk; a configured dimension
  // is only a hint for a mirror no sync has written yet.
  let expectedDim =
    asDimension(seed?.dim ?? undefined) ??
    asDimension(opts.dim) ??
    dimensionFromSignature(signature)

  let connection: any
  let table: any
  let tableDim: number | undefined
  let tableMissing = false
  // A fresh process starts from the persisted identity so a populated mirror is
  // never reported as empty before the table has been opened and counted.
  let entries = seed?.entries ?? 0
  let stale = seed?.stale === true
  let errorText: string | undefined
  let closed = false
  let version = 0
  /** Whether `entries` was verified against the persisted table this process. */
  let verifiedEntries = false
  /** `true` when the last health probe could not open or count the table. */
  let probeFailed = false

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
   * A missing table is a normal state (no non-empty sync has run yet): the
   * adapter asks LanceDB for its table names and returns `null` instead of
   * treating the absence as a failure. Any other open error is a real failure
   * and is recorded on the health.
   *
   * @returns The table handle, or `null` when the mirror table does not exist.
   */
  async function openTable(): Promise<any | null> {
    if (table !== undefined) return table
    if (tableMissing) return null
    const conn = await connect()
    try {
      table = await conn.openTable(tableName)
      tableMissing = false
      return table
    } catch (error) {
      let names: string[] = []
      try {
        if (typeof conn.tableNames === 'function') names = await conn.tableNames()
      } catch {
        // An unreadable catalog is treated like a missing table below.
      }
      if (!names.includes(tableName)) {
        tableMissing = true
        return null
      }
      fail(`cold index table is unavailable: ${messageOf(error)}`)
      throw error
    }
  }

  /**
   * Drop the mirror table, if one exists.
   *
   * @param conn LanceDB connection.
   */
  async function dropTable(conn: any): Promise<void> {
    try {
      await conn.dropTable(tableName)
    } catch {
      // A missing table is the normal first-sync/replace state.
    }
    table = undefined
    tableDim = undefined
    entries = 0
    verifiedEntries = true
    tableMissing = true
  }

  /**
   * Serialize one bounded slice of entries into the shape LanceDB stores.
   *
   * The conversion is done per write batch so the transient `Array.from`
   * copies of a large sync never materialize the whole store at once.
   *
   * @param items Entries to store.
   * @param start First entry of the slice.
   * @param end One past the last entry of the slice.
   * @returns Row objects with plain arrays (LanceDB infers the vector column).
   */
  function rowsOf(items: ColdVectorEntry[], start: number, end: number): Array<Record<string, unknown>> {
    const rows: Array<Record<string, unknown>> = []
    for (let index = start; index < end; index += 1) {
      const item = items[index]
      rows.push({
        id: item.id,
        vector: Array.from(item.vector),
        // A null signature column would make Arrow infer an all-null type on a
        // fresh mirror; the empty string keeps the column a string. The real
        // signature is recorded in the SQLite metadata.
        signature: item.signature ?? '',
      })
    }
    return rows
  }

  /**
   * Append one batch of rows to an open table.
   *
   * `mergeInsert` keeps one row per memory id on releases that expose it; `add`
   * is the documented fallback for older ones. Duplicate ids would only cost
   * ranking precision, never correctness, because the pipeline re-loads the real
   * rows from SQLite.
   *
   * @param opened Table handle.
   * @param rows Rows of this batch; must be non-empty.
   */
  async function appendRows(opened: any, rows: Array<Record<string, unknown>>): Promise<void> {
    if (typeof opened.mergeInsert === 'function') {
      try {
        await opened
          .mergeInsert('id')
          .whenMatchedUpdateAll()
          .whenNotMatchedInsertAll()
          .execute(rows)
        return
      } catch {
        await opened.add(rows)
        return
      }
    }
    await opened.add(rows)
  }

  /**
   * Validate entries against the expected signature and dimension.
   *
   * @param items Entries about to be written.
   * @param expectedSignature Signature the mirror expects, when known.
   * @param expectedDimension Dimension the mirror expects, when known.
   * @throws {Error} on a signature or dimension conflict.
   */
  function validate(
    items: ColdVectorEntry[],
    expectedSignature: string | null,
    expectedDimension: number | undefined,
  ): void {
    for (const item of items) {
      const vector = item.vector
      if (!(vector instanceof Float32Array) || vector.length === 0 || !isFiniteVector(vector)) {
        fail('cold index entry has no usable vector')
        throw new Error(`cold index entry ${item.id} has no usable vector`)
      }
      if (expectedDimension !== undefined && vector.length !== expectedDimension) {
        fail('cold index entry has another dimension')
        throw new Error(
          `cold index entry ${item.id} has ${vector.length} dimensions but the cold index expects ${expectedDimension}`,
        )
      }
      if (expectedSignature !== null && item.signature !== null && item.signature !== expectedSignature) {
        fail('cold index entry belongs to another embedding signature')
        throw new Error(
          `cold index entry ${item.id} uses signature "${item.signature}" but the cold index expects "${expectedSignature}"`,
        )
      }
    }
  }

  /**
   * Create the mirror table for a non-empty row set.
   *
   * The vector dimension comes from the rows themselves, so a table is never
   * created with a guessed dimension.
   *
   * @param conn LanceDB connection.
   * @param rows Serialized entries; must be non-empty.
   * @returns The created table handle, typed `any`.
   */
  async function createTable(conn: any, rows: Array<Record<string, unknown>>): Promise<any> {
    const created = await conn.createTable(tableName, rows)
    table = created
    tableMissing = false
    tableDim = Array.isArray(rows[0]?.vector) ? (rows[0].vector as unknown[]).length : undefined
    if (tableDim !== undefined) expectedDim ??= tableDim
    return created
  }

  async function sync(
    incoming: ColdVectorEntry[],
    syncOpts: ColdSyncOptions = {},
  ): Promise<void> {
    assertOpen()
    version += 1
    if (!Array.isArray(incoming)) throw new Error('cold index sync: entries must be an array')

    const incomingDim = asDimension(syncOpts.dim)
    if (syncOpts.dim !== undefined && incomingDim === undefined) {
      fail('cold index sync requested an unusable dimension')
      throw new Error(`cold index sync: ${syncOpts.dim} is not a usable vector dimension`)
    }
    const targetSignature = syncOpts.signature === undefined ? signature : syncOpts.signature
    const targetDim = incomingDim ?? expectedDim
    validate(incoming, targetSignature, targetDim)

    const replace = syncOpts.replace === true
    const markedStale = syncOpts.stale === true
    // The dimension of the table on disk: known from a create in this process,
    // or from the persisted identity a restarted adapter was seeded with. A sync
    // that brings another width must recreate the table even without `replace`,
    // because appending incomparable vectors would corrupt the mirror.
    const physicalDim = tableDim ?? expectedDim
    const dimensionChanged =
      !replace &&
      physicalDim !== undefined &&
      targetDim !== undefined &&
      physicalDim !== targetDim
    if (incomingDim !== undefined) expectedDim = incomingDim
    signature = targetSignature

    try {
      const conn = await connect()
      if (replace || dimensionChanged) await dropTable(conn)

      if (incoming.length === 0) {
        // Deferred creation: no table is created until real vectors exist, so
        // an unknown configured dimension cannot poison the mirror.
        entries = 0
        verifiedEntries = true
      } else {
        const opened = await openTable()
        if (opened === null) {
          // The first batch creates the table, so the vector dimension comes
          // from real rows; later batches are appended to the same table.
          const firstEnd = Math.min(incoming.length, WRITE_BATCH_ROWS)
          await createTable(conn, rowsOf(incoming, 0, firstEnd))
          for (let start = firstEnd; start < incoming.length; start += WRITE_BATCH_ROWS) {
            await appendRows(table, rowsOf(incoming, start, Math.min(incoming.length, start + WRITE_BATCH_ROWS)))
          }
          const counted = await readCount(table)
          if (counted === undefined) {
            entries = incoming.length
            verifiedEntries = true
          } else {
            entries = counted
            verifiedEntries = true
          }
        } else {
          for (let start = 0; start < incoming.length; start += WRITE_BATCH_ROWS) {
            await appendRows(opened, rowsOf(incoming, start, Math.min(incoming.length, start + WRITE_BATCH_ROWS)))
          }
          const counted = await readCount(opened)
          if (counted === undefined) {
            verifiedEntries = false
          } else {
            entries = counted
            verifiedEntries = true
          }
        }
      }

      // A successful write is authoritative: it clears an earlier failure and
      // carries the sync-level staleness (foreign rows or truncation).
      stale = markedStale
      errorText = markedStale ? (errorText ?? 'cold index is stale after sync') : undefined
      probeFailed = false
    } catch (error) {
      if (errorText === undefined) fail(`cold index write failed: ${messageOf(error)}`)
      throw error
    }
  }

  /**
   * Read the table's own row count.
   *
   * @param opened Table handle.
   * @returns Its row count, or `undefined` when it cannot be read.
   */
  async function readCount(opened: any): Promise<number | undefined> {
    try {
      const total = Number(await opened.countRows())
      if (Number.isFinite(total) && total >= 0) return Math.floor(total)
    } catch {
      // A table that cannot be counted falls back to the last known count.
    }
    return undefined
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
      if (opened === null) return []
      const values = Array.from(query)
      // `search(vector, column)` is the stable documented form; API drift ends
      // in the catch below, which reports the mirror stale and falls back.
      const rows: any[] = await opened.search(values, 'vector').limit(limit).toArray()
      const hits: ColdSearchHit[] = []
      for (const row of rows) {
        const id = row?.id
        if (typeof id !== 'string' || id === '') continue
        const distance = Number(row?._distance)
        // The score is candidate ordering only (see the module doc): a missing
        // or non-finite distance keeps the row but ranks it last.
        const score = Number.isFinite(distance) ? Math.max(0, 1 - distance / 2) : 0
        hits.push({ id, score })
      }
      hits.sort((left, right) => right.score - left.score || compareIds(left.id, right.id))
      return hits.slice(0, limit)
    } catch (error) {
      fail(`cold index search failed: ${messageOf(error)}`)
      throw error
    }
  }

  /**
   * Open and count the persisted table once per process.
   *
   * A fresh adapter knows only the persisted identity; opening the table turns
   * that estimate into the real count. The result is cached until a sync updates
   * it, a probe fails, or the index closes.
   */
  async function verifyEntries(): Promise<void> {
    try {
      const opened = await openTable()
      if (opened === null) {
        entries = 0
        verifiedEntries = true
        probeFailed = false
        return
      }
      const counted = await readCount(opened)
      if (counted === undefined) throw new Error('cold index row count is unavailable')
      entries = counted
      verifiedEntries = true
      probeFailed = false
    } catch {
      // A lock or an unavailable catalog must not make a populated mirror look
      // empty: keep the persisted count and report the probe failure instead.
      verifiedEntries = false
      probeFailed = true
    }
  }

  async function health(): Promise<ColdIndexHealth> {
    if (!closed && !verifiedEntries) await verifyEntries()
    const error = probeFailed ? HEALTH_PROBE_FAILED : errorText
    return {
      ok: !stale && !probeFailed,
      kind: 'lancedb',
      entries,
      signature,
      dim: expectedDim ?? tableDim ?? dimensionFromSignature(signature) ?? null,
      stale: stale || probeFailed,
      ...(error === undefined ? {} : { error }),
    }
  }

  async function close(): Promise<void> {
    closed = true
    // The cached verification belongs to the closed handle; a later process (or
    // a reopened adapter) must count the persisted table again.
    verifiedEntries = false
    table = undefined
    const handle = connection
    connection = undefined
    try {
      await handle?.close?.()
    } catch {
      // Closing an optional native handle must never fail an unload.
    }
  }

  return {
    kind: 'lancedb',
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
 * Dynamic import of the optional native package.
 *
 * The specifier is a variable on purpose: TypeScript must not try to resolve an
 * optional dependency that is intentionally not installed.
 *
 * @returns The module namespace, typed `any`.
 */
async function importLanceDb(): Promise<LanceModule> {
  const packageName = '@lancedb/lancedb'
  return await import(packageName)
}

/**
 * Read the vector size out of an embedding signature.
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
 * Create the cold index the configuration asks for, with the documented
 * fallback contract.
 *
 * - `bruteforce` is taken as-is and never warns. It is the interface's
 *   dependency-free reference adapter; retrieval does not serve it.
 * - `auto` uses LanceDB when it can be imported and the brute-force mirror
 *   otherwise, warning once.
 * - `lancedb` is an explicit request: a missing or failing package falls back
 *   to the brute-force mirror with exactly one value-free warning.
 *
 * The warning never includes the directory, a database path or an error
 * message; it only names the optional dependency, so it stays credential-free.
 *
 * @param choice Configured backend.
 * @param opts Directory, table name, expected signature/dimension, persisted
 *   mirror identity and logger.
 * @returns A usable cold index; this function does not fail on a missing package.
 */
export async function createColdIndex(
  choice: 'auto' | 'lancedb' | 'bruteforce',
  opts: {
    dir: string
    table?: string
    signature?: string | null
    dim?: number
    /** Persisted mirror identity, so a restarted process is not reported empty. */
    meta?: ColdIndexMetaSeed
    logger?: { warn(msg: string): void }
  },
): Promise<ColdVectorIndex> {
  if (choice === 'bruteforce') return createBruteforceColdIndex()

  try {
    const lance = await createLanceColdIndex(opts.dir, {
      ...(opts.table === undefined ? {} : { table: opts.table }),
      ...(opts.signature === undefined ? {} : { signature: opts.signature }),
      ...(opts.dim === undefined ? {} : { dim: opts.dim }),
      ...(opts.meta === undefined ? {} : { meta: opts.meta }),
    })
    if (lance !== null) return lance
  } catch {
    // The adapter reports its own health; creation falls through to the
    // dependency-free mirror instead of failing the plugin.
  }

  try {
    opts.logger?.warn(
      'cold vector index: @lancedb/lancedb is unavailable; the SQLite L3 scan serves retrieval',
    )
  } catch {
    // Logging is best-effort.
  }
  return createBruteforceColdIndex()
}
