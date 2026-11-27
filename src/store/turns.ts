/**
 * Which turns have already been extracted.
 *
 * The collector reads a turn by taking everything from the last user message onwards. Turn-stopping
 * fires more than once per turn, and each time the assistant tail has grown, so the same user
 * message is read again under a longer message set. In a measured session, one turn was
 * extracted repeatedly and produced several rows from a single sentence.
 *
 * Two tables answer two different questions:
 *
 * - `session_watermarks` is the fast path: "the last user message this session already extracted".
 *   It lets the collector skip the extraction call entirely.
 * - `extracted_turns` is the record: one key per turn, written in the same transaction as the rows
 *   it describes. A turn whose writes rolled back is not recorded, so the next attempt re-extracts
 *   instead of losing the turn.
 *
 * The key is the id of the last user message. A message without an id — an older host, a test double
 * — disables idempotence for that turn rather than falling back to a hash of the text: two identical
 * "continue" messages are two turns, and a hash would merge them.
 */
import type { DatabaseSync } from 'node:sqlite'

/** Identity of one extractable turn. */
export interface TurnIdentity {
  /** Session the turn belongs to. */
  sessionId: string
  /** Id of the last user message; absent when the host did not supply one. */
  turnKey: string | undefined
  /** Last user message id if there is one, for the watermark. */
  lastUserMessageId: string | undefined
}

/**
 * Whether this turn has already been extracted.
 *
 * @param db Open database.
 * @param turnKey Turn identifier.
 * @returns `true` when a previous extraction recorded it.
 */
export function hasExtractedTurn(db: DatabaseSync, turnKey: string): boolean {
  const row = db.prepare('SELECT 1 AS hit FROM extracted_turns WHERE turn_key = ?').get(turnKey)
  return row !== undefined
}

/**
 * Record a turn as extracted. Must run inside the transaction that writes its rows.
 *
 * @param db Open database.
 * @param turnKey Turn identifier.
 * @param sessionId Session the turn belongs to.
 * @param at Commit time, epoch milliseconds.
 */
export function recordExtractedTurn(
  db: DatabaseSync,
  turnKey: string,
  sessionId: string,
  at: number,
): void {
  db.prepare(
    `INSERT INTO extracted_turns (turn_key, session_id, committed_at)
       VALUES (?, ?, ?)
     ON CONFLICT(turn_key) DO NOTHING`,
  ).run(turnKey, sessionId, at)
}

/**
 * The last user message this session has already extracted.
 *
 * @param db Open database.
 * @param sessionId Session id.
 * @returns The message id, or `undefined` when the session has no watermark yet.
 */
export function watermarkOf(db: DatabaseSync, sessionId: string): string | undefined {
  const row = db
    .prepare('SELECT last_user_message_id AS id FROM session_watermarks WHERE session_id = ?')
    .get(sessionId) as { id?: unknown } | undefined
  return typeof row?.id === 'string' && row.id !== '' ? row.id : undefined
}

/**
 * Advance a session's watermark. Called only after the turn's writes committed.
 *
 * @param db Open database.
 * @param sessionId Session id.
 * @param lastUserMessageId The message that was just extracted.
 * @param at Commit time, epoch milliseconds.
 */
export function setWatermark(
  db: DatabaseSync,
  sessionId: string,
  lastUserMessageId: string,
  at: number,
): void {
  db.prepare(
    `INSERT INTO session_watermarks (session_id, last_user_message_id, committed_at)
       VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       last_user_message_id = excluded.last_user_message_id,
       committed_at = excluded.committed_at`,
  ).run(sessionId, lastUserMessageId, at)
}