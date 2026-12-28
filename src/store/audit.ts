/**
 * Append-only audit trail (design §7.3/§11.5).
 *
 * The extraction pipeline records every automatic write decision here — create,
 * merge, skip or supersede — so the UI can show what the plugin did and why. The
 * table is intentionally schema-light: `action` names the operation, `memory_id`
 * names the memory it touched and `detail` carries a small JSON object (target,
 * reason, placeholders).
 *
 * Entries must never carry a credential. Callers pass already-redacted text; this
 * module only serializes what it is handed.
 */
import type { DatabaseSync } from 'node:sqlite'
import { nowMs } from '../util/time.ts'

/** One audit entry to append. */
export interface AuditEntry {
  /** Who performed the action, e.g. `extraction`. */
  actor: string
  /** What was done, e.g. `create`, `merge`, `skip` or `supersede`. */
  action: string
  /** Memory the action produced or targeted; `null` when it touched none. */
  memoryId?: string | null
  /** Small JSON-serialisable detail object (target id, reason, …). */
  detail?: unknown
  /** Event time in Unix epoch milliseconds; defaults to now. */
  at?: number
}

/**
 * Append one audit row.
 *
 * The caller normally runs inside the write transaction of the action being
 * recorded, so an audit row cannot exist without its memory row (and is rolled
 * back with it).
 *
 * @param db Open database.
 * @param entry Entry to append.
 * @throws {Error} on an empty actor or action name.
 */
export function recordAudit(db: DatabaseSync, entry: AuditEntry): void {
  if (typeof entry.actor !== 'string' || entry.actor.trim() === '') {
    throw new Error('audit actor must be a non-empty string')
  }
  if (typeof entry.action !== 'string' || entry.action.trim() === '') {
    throw new Error('audit action must be a non-empty string')
  }
  const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : nowMs()
  const memoryId =
    typeof entry.memoryId === 'string' && entry.memoryId.trim() !== '' ? entry.memoryId : null
  const detail = entry.detail === undefined ? null : JSON.stringify(entry.detail)
  db.prepare(
    'INSERT INTO audit_log (at, actor, action, memory_id, detail) VALUES (?, ?, ?, ?, ?)',
  ).run(at, entry.actor.trim(), entry.action.trim(), memoryId, detail)
}
