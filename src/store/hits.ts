/**
 * Hit recording for the three-tier memory state machine (design §7.2, R9).
 *
 * A "hit" is the event that moves a memory around the tiers, so the recording
 * must be exactly one row in `memory_hits` plus the counters on the memory row.
 * Both are updated together, and the counters only advance when the memory
 * exists: a stale or deleted id must not leave an orphan hit behind.
 *
 * Deduplication is per memory and per hit kind. The same memory returned by two
 * tool calls inside `dedupeWindowMs` is one hit (design: the dedupe window keeps
 * a chatty agent from promoting memories by repetition). Injection hits also set
 * `last_injected_at`, which is what the UI and statistics report separately from
 * the general `last_hit_at`.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { nowMs } from '../util/time.ts'
import { toMemoryRow, type MemoryRow } from './memories.ts'

/** Why a memory was hit. */
export type HitKind = 'inject' | 'tool' | 'manual'

/** Optional knobs for {@link recordHit}. */
export interface RecordHitOptions {
  /** Event time, Unix epoch milliseconds; defaults to now. */
  now?: number
  /**
   * Skip the hit when the same memory already has a hit of this kind at or
   * after `now - dedupeWindowMs`. `0`/omitted disables deduplication.
   */
  dedupeWindowMs?: number
}

/**
 * Record one injection, tool or manual hit.
 *
 * Thin wrapper over {@link recordHits} for the single-memory callers: the
 * dedupe check, the counter update and the hit insert run inside one
 * `BEGIN IMMEDIATE` transaction, so a failure while writing the hit row rolls
 * the counters back instead of leaving a counted hit with no evidence. The
 * memory row is updated first; an unknown id is a no-op and writes no hit row.
 * `hit_count` always advances, `last_hit_at` becomes `now`, and
 * `last_injected_at` only moves for `kind === 'inject'`. A real use (`tool` or
 * `manual`) also stamps `last_used_at`, the clock the cold archive reads; an
 * injection must not, or the memory would look used every time it is shown.
 *
 * Call this only when no other transaction is open on `db`: it starts its own
 * immediate transaction and SQLite does not nest them.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param kind Hit source.
 * @param opts Event time and dedupe window.
 * @throws {Error} whatever SQLite reports after rolling the transaction back.
 */
export function recordHit(
  db: DatabaseSync,
  id: string,
  kind: HitKind,
  opts: RecordHitOptions = {},
): void {
  recordHits(db, [{ id }], kind, opts)
}

/**
 * Record several hits in one transaction.
 *
 * A search or an injection touches a whole page of memories, so recording each
 * one with its own `BEGIN IMMEDIATE` cost one WAL commit per result. This
 * batches every hit row and counter update of one operation into a single
 * transaction: either the whole batch is written or none of it is. The dedupe
 * check is per memory and kind exactly like {@link recordHit}; unknown ids are
 * skipped without writing a row. The same `at` is used for the whole batch, so
 * the rows of one search compare equal.
 *
 * @param db Open database.
 * @param entries Memories to record; ids may repeat (a repeat counts once).
 * @param kind Hit source.
 * @param opts Event time and dedupe window.
 * @returns How many memories actually received a hit row.
 * @throws {Error} whatever SQLite reports after rolling the transaction back.
 */
export function recordHits(
  db: DatabaseSync,
  entries: readonly { id: string }[],
  kind: HitKind,
  opts: RecordHitOptions = {},
): number {
  const now = opts.now ?? nowMs()
  const window = opts.dedupeWindowMs ?? 0
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const id = entry?.id
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  if (ids.length === 0) return 0

  const recentStatement =
    window > 0
      ? db.prepare(
          'SELECT 1 AS hit FROM memory_hits WHERE memory_id = ? AND kind = ? AND at >= ? LIMIT 1',
        )
      : undefined
  const updateStatement = db.prepare(
    `UPDATE memories
        SET hit_count = hit_count + 1,
            last_hit_at = ?,
            last_used_at = ?,
            last_injected_at = CASE WHEN ? = 'inject' THEN ? ELSE last_injected_at END
      WHERE id = ?`,
  )
  // An injection is an exposure, not a use: it must not inflate `hit_count` or
  // move `last_hit_at`, because tier promotion and L1 idle demotion read those
  // values. Otherwise every injected L1 row proves itself useful each turn and
  // can never age out (the self-reinforcing L1 lock).
  const injectStatement = db.prepare('UPDATE memories SET last_injected_at = ? WHERE id = ?')
  const insertStatement = db.prepare(
    'INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)',
  )

  let recorded = 0
  // An immediate transaction serialises the dedupe check with the write, which
  // is what makes "one deduped hit" hold when two connections race.
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of ids) {
      if (recentStatement !== undefined) {
        const recent = recentStatement.get(id, kind, now - window)
        if (recent !== undefined) continue
      }
      const updated = kind === 'inject'
        ? injectStatement.run(now, id)
        : updateStatement.run(now, now, kind, now, id)
      if (Number(updated.changes) === 0) continue
      insertStatement.run(id, now, kind)
      recorded += 1
    }
    db.exec('COMMIT')
    return recorded
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Read several memories by id in one statement.
 *
 * The ids are bound as one `IN (...)` list, so a selection that loaded 200
 * candidates costs one query instead of one query per candidate. Rows come back
 * in no particular order (the caller indexes them by id), unknown ids are
 * skipped and a duplicated id appears once. Callers cap their id list: the
 * injector loads at most 200 tier-1 candidates and the retrieval pipeline at most
 * `retrieval.candidateLimit` hits, so the list stays far below SQLite's bound
 * parameter limit.
 *
 * @param db Open database.
 * @param ids Memory ids; an empty list queries nothing.
 * @returns The decoded rows that exist, in no particular order.
 */
export function loadMemoriesByIds(db: DatabaseSync, ids: readonly string[]): MemoryRow[] {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT * FROM memories WHERE id IN (${placeholders})`)
    .all(...unique) as Record<string, SQLOutputValue>[]
  return rows.map(toMemoryRow)
}
