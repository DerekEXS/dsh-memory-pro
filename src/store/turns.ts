/**
 * Which turns have already been extracted.
 *
 * The collector reads a turn by taking everything from the last user message onwards. Turn-stopping
 * fires more than once per turn, and each time the assistant tail has grown, so the same user
 * message is read again under a longer message set. Measured on a live session, one turn was
 * extracted four times over thirty-two minutes and produced five rows from a single sentence.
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
import { recordAudit } from './audit.ts'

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
 * Claim a turn inside the caller's `BEGIN IMMEDIATE` transaction.
 *
 * The insert is deliberately the first write of the transaction. A `true`
 * result is the cross-process claim that authorizes the remaining memory,
 * audit and watermark writes; `false` means another process already claimed the
 * turn and the whole batch must be skipped. The claim commits or rolls back
 * with that transaction.
 *
 * @param db Open database with the write transaction already open.
 * @param turnKey Turn identifier.
 * @param sessionId Session the turn belongs to.
 * @param at Commit time, epoch milliseconds.
 * @returns `true` only when this call inserted the claim.
 */
export function recordExtractedTurn(
  db: DatabaseSync,
  turnKey: string,
  sessionId: string,
  at: number,
): boolean {
  const result = db
    .prepare(
      `INSERT INTO extracted_turns (turn_key, session_id, committed_at)
         VALUES (?, ?, ?)
       ON CONFLICT(turn_key) DO NOTHING`,
    )
    .run(turnKey, sessionId, at)
  return Number(result.changes) === 1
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

/** Input of one legitimate empty extraction completion. */
export interface EmptyExtractionInput {
  /** Session the turn belongs to. */
  sessionId: string
  /** Claim keys for every turn in a merged batch, in conversation order. */
  turnKeys?: readonly string[]
  /** Legacy single claim key; combined with `turnKeys` when both are supplied. */
  turnKey?: string
  /** Last user message id for the watermark; defaults to the last claim key. */
  lastUserMessageId?: string
  /** Commit time in epoch milliseconds; defaults to now. */
  at?: number
}

/**
 * Complete a legitimate `{"memories":[]}` extraction atomically.
 *
 * Every turn claim, the session watermark and a value-free `extract-empty` audit
 * observation commit in one small `BEGIN IMMEDIATE` transaction. A conflicting
 * claim rolls back earlier claims from the same batch and returns `false`
 * without advancing the watermark or adding a duplicate observation. Any
 * failure rolls all writes back, so an empty response cannot leave a
 * half-recorded turn behind.
 *
 * @param db Open database.
 * @param input Session, turn identities and optional event time.
 * @returns `true` when the empty completion was recorded.
 */
export function recordEmptyExtraction(
  db: DatabaseSync,
  input: EmptyExtractionInput,
): boolean {
  const at =
    typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now()
  const turnKeys = [...new Set([
    ...(input.turnKeys ?? []),
    ...(input.turnKey === undefined ? [] : [input.turnKey]),
  ])]
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const turnKey of turnKeys) {
      if (!recordExtractedTurn(db, turnKey, input.sessionId, at)) {
        db.exec('ROLLBACK')
        return false
      }
    }
    if (turnKeys.length > 0) {
      const watermark = input.lastUserMessageId ?? turnKeys[turnKeys.length - 1]
      setWatermark(db, input.sessionId, watermark, at)
    }
    recordAudit(db, {
      actor: 'extraction',
      action: 'extract-empty',
      detail: {
        sessionId: input.sessionId,
        ...(turnKeys.length === 1
          ? { turnKey: turnKeys[0] }
          : turnKeys.length > 1 ? { turnKeys } : {}),
        empty: true,
      },
      at,
    })
    db.exec('COMMIT')
    return true
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Preserve the original write failure.
    }
    throw error
  }
}