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
import type { DatabaseSync } from 'node:sqlite'
import { nowMs } from '../util/time.ts'
import { getMemory, type MemoryRow } from './memories.ts'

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
 * The dedupe check, the counter update and the hit insert run inside one
 * `BEGIN IMMEDIATE` transaction, so a failure while writing the hit row rolls
 * the counters back instead of leaving a counted hit with no evidence. The
 * memory row is updated first; an unknown id is a no-op and writes no hit row.
 * `hit_count` always advances, `last_hit_at` becomes `now`, and
 * `last_injected_at` only moves for `kind === 'inject'`.
 *
 * Call this only when no other transaction is open on `db`: it starts its own
 * immediate transaction and SQLite does not nest them. Every current caller
 * (`memory_search` and the future injection path) records hits standalone.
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
  const now = opts.now ?? nowMs()
  const window = opts.dedupeWindowMs ?? 0

  // An immediate transaction serialises the dedupe check with the write, which
  // is what makes "one deduped hit" hold when two connections race.
  db.exec('BEGIN IMMEDIATE')
  try {
    if (window > 0) {
      const recent = db
        .prepare(
          'SELECT 1 AS hit FROM memory_hits WHERE memory_id = ? AND kind = ? AND at >= ? LIMIT 1',
        )
        .get(id, kind, now - window)
      if (recent !== undefined) {
        db.exec('COMMIT')
        return
      }
    }

    const updated = db
      .prepare(
        `UPDATE memories
            SET hit_count = hit_count + 1,
                last_hit_at = ?,
                last_injected_at = CASE WHEN ? = 'inject' THEN ? ELSE last_injected_at END
          WHERE id = ?`,
      )
      .run(now, kind, now, id)
    if (Number(updated.changes) === 0) {
      db.exec('COMMIT')
      return
    }

    db.prepare('INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)').run(id, now, kind)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Read several memories by id.
 *
 * Rows come back in the order of `ids`, unknown ids are skipped and a duplicated
 * id appears once (at its first position), so candidate lists can address the
 * store without a per-id existence check.
 *
 * @param db Open database.
 * @param ids Memory ids in candidate order.
 * @returns The decoded rows that exist, in input order.
 */
export function loadMemoriesByIds(db: DatabaseSync, ids: readonly string[]): MemoryRow[] {
  const seen = new Set<string>()
  const rows: MemoryRow[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const row = getMemory(db, id)
    if (row !== undefined) rows.push(row)
  }
  return rows
}
