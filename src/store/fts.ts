import type { DatabaseSync } from 'node:sqlite'
import { buildSearchText } from './memories.ts'
import {
  SQL_CREATE_FTS_TABLE,
  SQL_CREATE_FTS_TRIGGERS,
  SQL_DROP_FTS_TRIGGERS,
} from './migrations.ts'
import { cjkBigram } from '../util/token.ts'

/** Which stored rows an FTS search may consider. */
export type FtsStatus = 'active' | 'archived' | 'all'

/** Filters that narrow an FTS search to part of the store. */
export interface SearchFtsOptions {
  /**
   * Allowed memory scopes; an empty or omitted list means every scope.
   *
   * Scopes are plain strings rather than `MemoryScope` so a retrieval filter
   * (`HybridFilter`, `VectorFilter`) can be handed to both sources unchanged.
   */
  scopes?: readonly string[]
  /** Restrict to one project key; `null`/`undefined` means every project. */
  projectKey?: string | null
  /** Allowed memory kinds; an empty list means every kind. */
  kind?: string | string[]
  /** Physical pools to search; omitted means active. */
  pool?: string | string[]
  /** Retrieval roles to search; omitted means every role. */
  role?: string | string[]
  /** Kinds excluded from the search; used to keep project pointers out. */
  excludeKind?: string | string[]
  /** Allowed memory tiers; an empty or omitted list means every tier. */
  tiers?: readonly number[]
  /** Status to consider; defaults to `'active'`, `'all'` disables the check. */
  status?: FtsStatus
  /** Maximum number of hits; defaults to {@link DEFAULT_FTS_LIMIT}. */
  limit?: number
}

/** One ranked FTS hit. A higher `score` is a better BM25 match. */
export interface FtsHit {
  id: string
  score: number
}

/** Result cap used when the caller passes no positive limit. */
export const DEFAULT_FTS_LIMIT = 20

/** FTS5 syntax errors that can only come from the user query itself. */
const FTS_QUERY_ERROR = /fts5|syntax|unterminated/i

/**
 * Wrap one token as an FTS5 quoted string. Tokens produced by {@link cjkBigram}
 * cannot contain quotes or operators, but doubling quotes keeps this safe if the
 * tokenizer ever changes.
 *
 * @param token One normalized token.
 * @returns A quoted FTS5 phrase.
 */
function quoteToken(token: string): string {
  return `"${token.replaceAll('"', '""')}"`
}

/**
 * Build the FTS5 MATCH expression for a user query: the same CJK bigram
 * tokenization as the index, each token quoted, joined with `OR` to trade
 * precision for recall (BM25 still ranks multi-token matches higher).
 *
 * @param query Raw user query.
 * @returns A MATCH expression, or `null` when the query has no tokens.
 */
export function buildFtsMatch(query: string): string | null {
  const normalized = cjkBigram(query)
  if (normalized === '') return null
  const tokens = [...new Set(normalized.split(' '))]
  return tokens.map(quoteToken).join(' OR ')
}

/**
 * Clamp a requested hit limit to a positive integer.
 *
 * @param limit Caller-supplied limit, possibly missing or invalid.
 * @returns A usable `LIMIT` value.
 */
function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 1) return DEFAULT_FTS_LIMIT
  return Math.floor(limit)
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
 * Search the `memories_fts` index and rank hits by BM25.
 *
 * The query receives the same tokenization as `search_text`, so Chinese
 * substrings, English words and mixed queries all work. Scope, project, kind,
 * tier and status filtering happen in SQL so the limit applies after filtering.
 *
 * @param db Open database.
 * @param query Raw user query.
 * @param options Optional scope/project/kind/tier/status filters and result limit.
 * @returns Hits ordered best first, ties by id ascending, or `[]` for an empty,
 *   illegal or unmatched query.
 */
export function searchFts(
  db: DatabaseSync,
  query: string,
  options: SearchFtsOptions = {},
): FtsHit[] {
  if (typeof query !== 'string') return []
  const match = buildFtsMatch(query)
  if (match === null) return []

  const conditions: string[] = ['memories_fts MATCH ?']
  const parameters: Array<string | number> = [match]
  if (options.scopes !== undefined && options.scopes.length > 0) {
    conditions.push(`m.scope IN (${options.scopes.map(() => '?').join(', ')})`)
    parameters.push(...options.scopes)
  }
  if (options.projectKey !== undefined && options.projectKey !== null) {
    conditions.push('m.project_key = ?')
    parameters.push(options.projectKey)
  }
  const kinds = normalizeKinds(options.kind)
  if (kinds !== undefined) {
    conditions.push(`m.kind IN (${kinds.map(() => '?').join(', ')})`)
    parameters.push(...kinds)
  }
  const excludedKinds = normalizeKinds(options.excludeKind)
  if (excludedKinds !== undefined) {
    conditions.push(`m.kind NOT IN (${excludedKinds.map(() => '?').join(', ')})`)
    parameters.push(...excludedKinds)
  }
  const pools = normalizeKinds(options.pool)
  if (pools !== undefined) {
    conditions.push(`m.pool IN (${pools.map(() => '?').join(', ')})`)
    parameters.push(...pools)
  }
  const roles = normalizeKinds(options.role)
  if (roles !== undefined) {
    conditions.push(`m.role IN (${roles.map(() => '?').join(', ')})`)
    parameters.push(...roles)
  }
  if (options.tiers !== undefined && options.tiers.length > 0) {
    conditions.push(`m.tier IN (${options.tiers.map(() => '?').join(', ')})`)
    parameters.push(...options.tiers)
  }
  // Archived rows are excluded by default: retrieval candidates are live
  // memories unless the caller explicitly asks for the archive.
  const status = options.status ?? 'active'
  if (status !== 'all') {
    conditions.push('m.status = ?')
    parameters.push(status)
  }
  parameters.push(normalizeLimit(options.limit))

  const statement = db.prepare(
    `SELECT m.id AS id, bm25(memories_fts) AS bm25_score
     FROM memories_fts
     JOIN memories m ON m.rowid = memories_fts.rowid
     WHERE ${conditions.join(' AND ')}
     ORDER BY bm25_score ASC, m.id ASC
     LIMIT ?`,
  )

  try {
    return statement.all(...parameters).map((row) => ({
      id: typeof row.id === 'string' ? row.id : '',
      // SQLite's bm25() is negative; negate so a better match scores higher.
      score: -Number(row.bm25_score),
    }))
  } catch (error) {
    // Quoting makes every generated expression valid FTS5, so only a query FTS5
    // still rejects reaches here. Searching degrades to no hits instead of
    // throwing; real database failures (corruption, lock) are rethrown.
    if (error instanceof Error && FTS_QUERY_ERROR.test(error.message)) return []
    throw error
  }
}

/**
 * Decode the `memories.tags` JSON column, tolerating malformed legacy values.
 *
 * @param value Raw column value.
 * @returns The stored string tags, or `[]`.
 */
function decodeTags(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : []
  } catch {
    return []
  }
}

/**
 * Whether the FTS index disagrees with the memory content table.
 *
 * The store triggers keep `memories_fts` current, so a healthy database needs no
 * rebuild after a write. This check is the cheap alternative: it reads the
 * index's own document ids through the `fts5vocab` module and compares them with
 * the semantic rows whose `search_text` should be indexed. Missing postings and
 * orphan index rows are both detected without modifying anything; a posting for
 * a `project_index` pointer is an orphan because pointers are outside the
 * expected set. A build whose SQLite lacks `fts5vocab` reports "no drift"
 * instead of forcing a rebuild on every import.
 *
 * @param db Open database.
 * @returns `true` when the index should be rebuilt.
 */
export function ftsDriftDetected(db: DatabaseSync): boolean {
  try {
    // The three-argument form resolves the FTS5 table in `main` from a TEMP
    // vocabulary table; the two-argument form would look in `temp` and fail.
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS temp.memories_fts_terms
       USING fts5vocab('main', 'memories_fts', 'instance')`,
    )
    try {
      const missingPosting = db
        .prepare(
          `SELECT 1 AS drift FROM memories m
            WHERE m.kind <> 'project_index'
              AND m.search_text <> ''
              AND m.rowid NOT IN (SELECT DISTINCT doc FROM temp.memories_fts_terms)
            LIMIT 1`,
        )
        .get()
      if (missingPosting !== undefined) return true
      const orphanPosting = db
        .prepare(
          `SELECT 1 AS drift
             FROM (SELECT DISTINCT doc FROM temp.memories_fts_terms) v
             LEFT JOIN memories m ON m.rowid = v.doc
            WHERE m.rowid IS NULL OR m.kind = 'project_index'
            LIMIT 1`,
        )
        .get()
      return orphanPosting !== undefined
    } finally {
      try {
        db.exec('DROP TABLE temp.memories_fts_terms')
      } catch {
        // A missing temp table just means cleanup already happened.
      }
    }
  } catch {
    return false
  }
}

/**
 * Rebuild the external-content FTS index from the current boundary contract.
 *
 * `project_index` rows keep their `l2` but receive an empty `search_text` and no
 * posting. Ordinary semantic rows are rebuilt from `l0 + l1 + l2 + tags`, so raw
 * evidence remains searchable. The table and triggers are recreated together to
 * match the migration and to avoid update-trigger deletes against a drifted
 * index.
 *
 * @param db Open database.
 */
export function rebuildFts(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(SQL_DROP_FTS_TRIGGERS)
    const rows = db.prepare('SELECT id, kind, l0, l1, l2, tags FROM memories').all()
    const update = db.prepare('UPDATE memories SET search_text = ? WHERE id = ?')
    for (const row of rows) {
      const id = typeof row.id === 'string' ? row.id : ''
      const l0 = typeof row.l0 === 'string' ? row.l0 : ''
      const l1 = typeof row.l1 === 'string' ? row.l1 : ''
      const tags = decodeTags(row.tags)
      const searchText =
        row.kind === 'project_index'
          ? ''
          : buildSearchText({
              l0,
              l1,
              ...(typeof row.l2 === 'string' ? { body: row.l2 } : {}),
              tags,
            })
      update.run(searchText, id)
    }
    db.exec('DROP TABLE IF EXISTS memories_fts')
    db.exec(SQL_CREATE_FTS_TABLE)
    db.exec(`
      INSERT INTO memories_fts(rowid, search_text)
      SELECT rowid, search_text FROM memories WHERE kind <> 'project_index';
    `)
    db.exec(SQL_CREATE_FTS_TRIGGERS)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
