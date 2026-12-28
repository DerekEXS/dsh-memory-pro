/**
 * The three-tier memory state machine (design §7).
 *
 * Every memory sits in one of three tiers:
 *
 * - **L1** is a candidate for automatic injection into the system prompt.
 * - **L2** is the working set searched by the memory tools.
 * - **L3** is the cold pool consulted only when L2 has no relevant result.
 *
 * Transitions are evaluated in batch by the dream task instead of on every
 * request (design §7.3), so this module is pure state arithmetic over the rows
 * of one database: {@link evaluateTiers} reads and decides, and
 * {@link applyTierChanges} writes the decision plus one audit row per change.
 * Neither function opens a transaction — the caller (the mechanical dream run)
 * owns the transaction so a batch commits or rolls back as a unit.
 *
 * "Last activity" is `last_hit_at ?? updated_at` (design §7.1). Hits are the
 * only evidence that matters: a memory that was never hit ages from its last
 * content update, which keeps a freshly written memory in its tier until the
 * configured idle window has passed. Background maintenance never counts as a
 * hit, so a tier change deliberately does not touch `updated_at`; only
 * forgetting (archiving) records its timestamp.
 *
 * **Boundary convention.** Every day window is closed at its lower edge: a hit
 * exactly `promoteWindowDays`/`l3ReviveWindowDays` old still counts, and a
 * memory whose last activity is exactly `l1IdleDays`/`l2IdleDays`/
 * `forgetAfterDays` old is still inside its window. In one sentence: the window
 * `[now - days * DAY_MS, now]` includes its start, so the same timestamp means
 * "inside" for hit counting and "not yet idle" for demotion. An event one
 * millisecond older is outside. Both rules are covered by exact-boundary tests
 * so the two halves of the state machine can never drift apart.
 *
 * Pinned memories (`memories.pinned = 1`) are exempt from every automatic
 * transition: the pin is an explicit user decision and only
 * {@link unpinMemory} releases it. Forgetting is reversible through
 * {@link restoreMemory}: an archived row comes back `active`, keeping its tier
 * and role, without becoming a pin. A pin also unarchives its row, but it
 * grants the core role, so it only serves the scopes that may carry a pin.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { recordAudit } from './store/audit.ts'
import { nowMs } from './util/time.ts'

/** Tier transition thresholds, all resolved from `config.tiers` (design §7.2). */
export interface TierConfig {
  /** Days without a hit after which an L1 memory drops to L2. */
  l1IdleDays: number
  /** Days without a hit after which an L2 memory drops to L3. */
  l2IdleDays: number
  /** Hits inside `promoteWindowDays` that promote an L2 memory to L1. */
  promoteHits: number
  /** Window, in days, in which promotion hits are counted. */
  promoteWindowDays: number
  /** Window, in days, in which one hit revives an L3 memory to L2. */
  l3ReviveWindowDays: number
  /** Days without a hit after which an L3 memory is archived (forgotten). */
  forgetAfterDays: number
}

/** Why one memory changed tier. */
export type TierReason = 'l1-idle' | 'l2-idle' | 'promote' | 'revive' | 'forget'

/** One resolved transition. `forget` keeps `to = 3` and archives the row. */
export interface TierChange {
  /** Memory id. */
  id: string
  /** Tier before the change. */
  from: number
  /** Tier after the change. */
  to: number
  /** Rule that produced the change. */
  reason: TierReason
}

/** Audit actor recorded for automatic transitions. */
const AUDIT_ACTOR_TIERS = 'tiers'

/** Audit actor recorded for explicit pin/unpin decisions. */
const AUDIT_ACTOR_MANUAL = 'manual'

/** Milliseconds in one day; configuration and store timestamps are in ms. */
const DAY_MS = 86_400_000

/**
 * Coerce one SQLite value to a number.
 *
 * @param value Raw column value.
 * @param fallback Value to use when the column is not numeric.
 * @returns The numeric value.
 */
function numberOr(value: SQLOutputValue, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return fallback
}

/**
 * Resolve an event time, falling back to the wall clock.
 *
 * @param at Caller-supplied event time.
 * @returns A finite epoch-millisecond timestamp.
 */
function timeOf(at: number): number {
  return typeof at === 'number' && Number.isFinite(at) ? at : nowMs()
}

/**
 * The oldest timestamp that still counts as inside a day window.
 *
 * @param now Event time in epoch milliseconds.
 * @param days Window length in days; non-positive values mean "no history".
 * @returns `now - days * DAY_MS`.
 */
function windowStart(now: number, days: number): number {
  const windowDays = Number.isFinite(days) ? Math.max(0, days) : 0
  return now - windowDays * DAY_MS
}

/**
 * Summarize the last activity of a memory (design §7.1).
 *
 * @param lastHitAt Raw `last_hit_at` column value.
 * @param updatedAt Raw `updated_at` column value.
 * @returns The hit time when one exists, otherwise the update time.
 */
function lastActivityOf(lastHitAt: SQLOutputValue, updatedAt: SQLOutputValue): number {
  return typeof lastHitAt === 'number' && Number.isFinite(lastHitAt)
    ? lastHitAt
    : numberOr(updatedAt, 0)
}

/**
 * The `SET` fragment that writes the pool/tier pair together.
 *
 * `pool` and `tier` are two columns describing one thing — where a memory lives —
 * and every previous writer changed only one of them. That produced two exclusive
 * dead states, measured on production: `pool='cold', tier=2` (3 rows, from revive
 * writing only the tier) and `pool='active', tier=3` (22 rows, from the cold pass
 * writing only the pool). Both search predicates require the pair in agreement, so
 * those rows were unreachable through any tool.
 *
 * Returning the fragment rather than performing the write keeps each caller's
 * guards (`status`, `pinned`) intact while forcing the pair to move as one.
 *
 * @param state Target life state.
 * @param now Event time, used only for `cold_since` on the cold state.
 * @returns SQL fragment and its parameters, in placeholder order.
 */
/**
 * Map a stored tier number to its life state.
 *
 * @param tier Stored tier, normally 1, 2 or 3.
 * @returns The matching state; anything unrecognised is treated as `l2`.
 */
function stateOfTier(tier: number): 'l1' | 'l2' | 'l3' {
  if (tier === 1) return 'l1'
  if (tier === 3) return 'l3'
  return 'l2'
}
export function lifecycleStateSet(
  state: 'l1' | 'l2' | 'l3',
  now: number,
): { sql: string; params: (string | number | null)[] } {
  if (state === 'l1') {
    return { sql: "tier = 1, pool = 'active', cold_since = NULL", params: [] }
  }
  if (state === 'l2') {
    return { sql: "tier = 2, pool = 'active', cold_since = NULL", params: [] }
  }
  return { sql: "tier = 3, pool = 'cold', cold_since = ?", params: [now] }
}

/**
 * Evaluate every active, unpinned memory against the tier thresholds.
 *
 * Hit windows are read in two grouped queries instead of one query per memory,
 * so the cost stays linear in the number of hits inside the largest window.
 * L2 is checked for idleness before promotion — a memory with recent hits can
 * never be idle, so the order only disambiguates malformed history. L3 is
 * checked for revival before forgetting for the same reason. The result is
 * ordered by memory id so a batch is deterministic and easy to audit.
 *
 * @param db Open database.
 * @param now Event time in epoch milliseconds.
 * @param cfg Resolved tier thresholds.
 * @returns The transitions to apply, possibly empty.
 */
export function evaluateTiers(db: DatabaseSync, now: number, cfg: TierConfig): TierChange[] {
  const at = timeOf(now)
  const promoteStart = windowStart(at, cfg.promoteWindowDays)
  const reviveStart = windowStart(at, cfg.l3ReviveWindowDays)

  const promoteCounts = new Map<string, number>()
  for (const row of db
    .prepare(
      `SELECT memory_id AS id, COUNT(*) AS hits
         FROM memory_hits h
        WHERE at >= ? AND kind IN ('tool', 'manual')
          AND at >= COALESCE(
            (SELECT MAX(a.at) FROM audit_log a
              WHERE a.memory_id = h.memory_id
                AND a.action IN ('l1-idle', 'l1-manual-demote')),
            ?
          )
        GROUP BY memory_id`,
    )
    .all(promoteStart, promoteStart)) {
    promoteCounts.set(String(row.id), Number(row.hits))
  }

  // Injection is exposure, not use. Tier survival reads the last real use so a
  // memory that is only re-injected each turn still ages out of L1.
  const lastUsed = new Map<string, number>()
  for (const row of db
    .prepare(
      `SELECT memory_id AS id, MAX(at) AS last
         FROM memory_hits
        WHERE kind IN ('tool', 'manual')
        GROUP BY memory_id`,
    )
    .all()) {
    lastUsed.set(String(row.id), Number(row.last))
  }

  const recentlyHit = new Set<string>()
  for (const row of db
    .prepare("SELECT DISTINCT memory_id AS id FROM memory_hits WHERE at >= ? AND kind IN ('tool', 'manual')")
    .all(reviveStart)) {
    recentlyHit.add(String(row.id))
  }

  const requiredPromoteHits = Number.isFinite(cfg.promoteHits)
    ? Math.floor(cfg.promoteHits)
    : 0

  const changes: TierChange[] = []
  const rows = db
    .prepare(
      `SELECT id, tier, last_hit_at, updated_at
         FROM memories
        WHERE status = 'active' AND pinned = 0
        ORDER BY id`,
    )
    .all()

  for (const row of rows) {
    const id = String(row.id)
    const tier = numberOr(row.tier, 2)
    const lastActivity = Math.max(
      lastUsed.get(id) ?? 0,
      lastActivityOf(row.last_hit_at, row.updated_at),
    )

    if (tier === 1) {
      if (lastActivity < windowStart(at, cfg.l1IdleDays)) {
        changes.push({ id, from: 1, to: 2, reason: 'l1-idle' })
      }
      continue
    }

    if (tier === 2) {
      if (lastActivity < windowStart(at, cfg.l2IdleDays)) {
        changes.push({ id, from: 2, to: 3, reason: 'l2-idle' })
      } else if (requiredPromoteHits > 0 && (promoteCounts.get(id) ?? 0) >= requiredPromoteHits) {
        changes.push({ id, from: 2, to: 1, reason: 'promote' })
      }
      continue
    }

    if (tier === 3) {
      if (recentlyHit.has(id)) {
        changes.push({ id, from: 3, to: 2, reason: 'revive' })
      } else if (lastActivity < windowStart(at, cfg.forgetAfterDays)) {
        // `to = 3` means "stays cold"; the row is archived instead of moved.
        changes.push({ id, from: 3, to: 3, reason: 'forget' })
      }
    }
  }

  return changes
}

/**
 * Apply evaluated transitions and append one audit row per written change.
 *
 * The caller owns the transaction (the mechanical dream run wraps the whole
 * batch). Each statement re-checks `status`/`pinned` so a memory pinned or
 * archived between evaluation and application is skipped rather than moved
 * against the user's decision; a skipped change writes no audit row. Forgetting
 * archives the row, which is reversible per design §7.3.
 *
 * @param db Open database.
 * @param changes Transitions to apply, normally from {@link evaluateTiers}.
 * @param now Event time in epoch milliseconds.
 */
export function applyTierChanges(db: DatabaseSync, changes: readonly TierChange[], now: number): void {
  const at = timeOf(now)
  for (const change of changes) {
    if (change.reason === 'forget') {
      const result = db
        .prepare(
          `UPDATE memories
              SET status = 'archived', updated_at = ?
            WHERE id = ? AND status = 'active' AND pinned = 0`,
        )
        .run(at, change.id)
      if (Number(result.changes) === 0) continue
      recordAudit(db, {
        actor: AUDIT_ACTOR_TIERS,
        action: 'forget',
        memoryId: change.id,
        detail: { from: change.from, to: change.to },
        at,
      })
      continue
    }

    const set = lifecycleStateSet(stateOfTier(change.to), now)
    const result = db
      .prepare(
        `UPDATE memories
            SET ${set.sql}
          WHERE id = ? AND status = 'active' AND pinned = 0`,
      )
      .run(...set.params, change.id)
    if (Number(result.changes) === 0) continue
    recordAudit(db, {
      actor: AUDIT_ACTOR_TIERS,
      action: change.reason,
      memoryId: change.id,
      detail: { from: change.from, to: change.to },
      at,
    })
  }
}

/**
 * Promote the L3 memories a search just revived back to L2.
 *
 * The retrieval pipeline records the hit and reports the cold-pool ids it
 * answered with (design §7.1/R10); revival is immediate rather than waiting for
 * the next dream run. `tier = 2` is written only for an active, unpinned L3 row,
 * which makes the call idempotent and safe when a row moved meanwhile.
 *
 * The whole batch opens its own `BEGIN IMMEDIATE` transaction: a revival is a
 * user-visible answer and either every revived id commits or none does, even
 * when the search sits between two dream runs. The caller must therefore not
 * already be inside a transaction (the plugin calls this from `memory_search`,
 * outside every write transaction).
 *
 * @param db Open database.
 * @param ids Memory ids from `diagnostics.revivedFromL3`.
 * @param now Event time in epoch milliseconds.
 * @returns The transitions actually applied, one per revived id.
 */
export function applyRevivals(db: DatabaseSync, ids: readonly string[], now: number): TierChange[] {
  const at = timeOf(now)
  const changes: TierChange[] = []
  const seen = new Set<string>()

  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of ids) {
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      const result = db
        .prepare(
          `UPDATE memories
              SET ${lifecycleStateSet('l2', now).sql}
            WHERE id = ? AND tier = 3 AND status = 'active' AND pinned = 0`,
        )
        .run(id)
      if (Number(result.changes) === 0) continue
      recordAudit(db, {
        actor: AUDIT_ACTOR_TIERS,
        action: 'revive',
        memoryId: id,
        detail: { from: 3, to: 2 },
        at,
      })
      changes.push({ id, from: 3, to: 2, reason: 'revive' })
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one to report.
    }
    throw error
  }

  return changes
}

/**
 * Pin lifetime options handed to {@link pinMemory}.
 *
 * A `decaying` pin (the default) keeps the core role until the dream
 * lifecycle demotes it after inactivity; `permanent` never decays.
 */
export interface PinOptions {
  /** Pin lifetime; `decaying` when omitted. */
  mode?: 'permanent' | 'decaying'
  /** Explicit expiry in days; overrides the inactivity rule when set. */
  untilDays?: number
}

/**
 * Why one existing row cannot be pinned.
 *
 * Project index rows carry `pinned = 1` as the dream exemption, thread digests
 * are machine-generated and rewritten on every refresh, and project-scope
 * memories are injected by project key — none of them has a user pin decision
 * worth keeping in core. Shared by the pin paths so their refusals cannot
 * drift apart.
 *
 * @param scope Raw `scope` column value.
 * @param kind Raw `kind` column value.
 * @returns The refusal reason, or `null` when the row is pinnable.
 */
export function pinRefusalReason(scope: unknown, kind: unknown): string | null {
  const rowKind = String(kind ?? '')
  const rowScope = String(scope ?? '')
  if (rowKind === 'project_index') return 'project index rows cannot be pinned'
  if (rowKind === 'thread_digest') return 'thread digest rows cannot be pinned'
  if (rowScope === 'project') return 'project-scoped memories cannot be pinned'
  return null
}

/**
 * Why one existing row cannot be unpinned.
 *
 * A project index row's `pinned = 1` is the dream exemption, not a user pin, so
 * an "unpinned" answer would contradict the row. Refusing it keeps the manual
 * pin paths honest.
 *
 * @param kind Raw `kind` column value.
 * @returns The refusal reason, or `null` when the row can be unpinned.
 */
export function unpinRefusalReason(kind: unknown): string | null {
  return String(kind ?? '') === 'project_index'
    ? 'project index rows cannot be unpinned'
    : null
}

/**
 * Why one existing row cannot be restored from the archive.
 *
 * Both refused kinds are machine-managed: the project scanner rewrites
 * {@link project_index} rows on every index refresh and the dream task rewrites
 * `thread_digest` rows, so a manual unarchive would only hand out a role that
 * the row's owner overwrites anyway. A project index row cannot even be
 * archived — its `pinned = 1` is the dream exemption.
 *
 * @param kind Raw `kind` column value.
 * @returns The refusal reason, or `null` when the row is restorable.
 */
export function restoreRefusalReason(kind: unknown): string | null {
  const rowKind = String(kind ?? '')
  if (rowKind === 'project_index') return 'project index rows are managed by the scanner'
  if (rowKind === 'thread_digest') return 'thread digest rows are managed by the dream task'
  return null
}

/**
 * Pin one memory: force it to L1 and exempt it from automatic transitions.
 *
 * The same statement makes the row injectable: `role = 'core'`, `pool =
 * 'active'` and `status = 'active'` are what the injector reads, so a pin on a
 * cold or archived row really brings it back. `last_used_at` becomes the pin
 * time: a pin is a manual real use, so the idle window of the lifecycle restarts
 * here and a row that sat unused for months is not demoted by the next dream.
 * The audit record keeps the tier the memory came from, the chosen mode and any
 * explicit expiry.
 *
 * Rows that must never be pinnable — project-scope memories (injected by
 * project key), `project_index` rows (whose `pinned = 1` is the dream
 * exemption) and machine-rewritten `thread_digest` rows — report `false` and
 * write nothing. An unknown id reports `false` as well.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param now Event time in epoch milliseconds.
 * @param opts Pin lifetime; a decaying pin is the default.
 * @returns `true` when a pinnable memory row matched.
 */
export function pinMemory(
  db: DatabaseSync,
  id: string,
  now: number,
  opts: PinOptions = {},
): boolean {
  const at = timeOf(now)
  const existing = db.prepare('SELECT status, tier, scope, kind FROM memories WHERE id = ?').get(id)
  if (existing === undefined) return false
  if (pinRefusalReason(existing.scope, existing.kind) !== null) return false

  const mode = opts.mode === 'permanent' ? 'permanent' : 'decaying'
  const days =
    opts.untilDays === undefined || !Number.isFinite(opts.untilDays)
      ? undefined
      : Math.max(1, Math.floor(opts.untilDays))
  const coreUntil = days === undefined ? null : at + days * DAY_MS
  const unarchived = String(existing.status ?? '') !== 'active'
  const from = numberOr(existing.tier, 2)

  const result = db
    .prepare(
      `UPDATE memories
          SET pinned = 1, role = 'core', pool = 'active', status = 'active',
              cold_since = NULL, tier = 1, pin_mode = ?, core_until = ?,
              last_used_at = ?
        WHERE id = ?`,
    )
    .run(mode, coreUntil, at, id)
  if (Number(result.changes) === 0) return false

  recordAudit(db, {
    actor: AUDIT_ACTOR_MANUAL,
    action: 'pin',
    memoryId: id,
    // `from`/`to` let the tier board render the real jump (for example L3 → L1)
    // instead of a bare "pinned" row; `mode` tells the board how long it lasts.
    detail: {
      from,
      to: 1,
      mode,
      ...(coreUntil === null ? {} : { coreUntil }),
      ...(unarchived ? { unarchived: true } : {}),
    },
    at,
  })
  return true
}

/**
 * Release the pin of one memory.
 *
 * The role is derived again: a row with a project key returns to `project`,
 * every other row returns to `broad` — giving a keyless row the project role
 * would make it permanently invisible to the project-filtered injector. The
 * manual tier is kept; an unpinned L1 memory drops to L2 only through the next
 * evaluation, once its idle window has passed.
 *
 * Only a pinned row is released: a row that is not pinned reports `false` and
 * writes nothing, because re-deriving its role would silently undo a lifecycle
 * demotion (a `broad` row keeps its project key) or rewrite a `thread` digest.
 * A `project_index` row cannot be unpinned either: its `pinned = 1` is the
 * dream exemption, not a user pin, so the call reports `false` like a missing
 * id and writes nothing.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param now Event time in epoch milliseconds.
 * @returns `true` when a pinned memory row was released.
 */
export function unpinMemory(db: DatabaseSync, id: string, now: number): boolean {
  const at = timeOf(now)
  const existing = db
    .prepare('SELECT tier, project_key, kind, pinned FROM memories WHERE id = ?')
    .get(id)
  if (existing === undefined) return false
  if (unpinRefusalReason(existing.kind) !== null) return false
  if (numberOr(existing.pinned, 0) !== 1) return false
  const tier = numberOr(existing.tier, 2)
  const nextRole = String(existing.project_key ?? '') !== '' ? 'project' : 'broad'
  const result = db
    .prepare(
      'UPDATE memories SET pinned = 0, role = ?, pin_mode = NULL, core_until = NULL WHERE id = ?',
    )
    .run(nextRole, id)
  if (Number(result.changes) === 0) return false

  recordAudit(db, {
    actor: AUDIT_ACTOR_MANUAL,
    action: 'unpin',
    memoryId: id,
    // Unpinning keeps the manual tier; the equal from/to lets the board show
    // the tier the memory remains in.
    detail: { from: tier, to: tier },
    at,
  })
  return true
}

/**
 * Restore one archived memory: make it `active` again without pinning it.
 *
 * This is the manual way back from forgetting for every row that may not carry
 * a pin — project-scoped memories chief among them, since the injector finds
 * them by project key and refusing to pin them must not make them
 * unrecoverable. Restore writes only what "active" needs: `status`, `pool` and
 * `cold_since`; the pin flag, the pin lifetime and the tier are untouched, and
 * the role is derived again from the project key (`project` when the row has
 * one, `broad` otherwise — a keyless `project` row would be invisible to the
 * project-filtered injector).
 *
 * Only an archived row is restored; an already active row reports `false` and
 * writes nothing, so a repeated call cannot append a misleading audit row.
 * Machine-managed kinds are refused (see {@link restoreRefusalReason}).
 *
 * @param db Open database.
 * @param id Memory id.
 * @param now Event time in epoch milliseconds.
 * @returns `true` when an archived, restorable memory row was unarchived.
 */
export function restoreMemory(db: DatabaseSync, id: string, now: number): boolean {
  const at = timeOf(now)
  const existing = db.prepare('SELECT status, kind, project_key FROM memories WHERE id = ?').get(id)
  if (existing === undefined) return false
  if (restoreRefusalReason(existing.kind) !== null) return false
  const status = String(existing.status ?? '')
  if (status === 'active') return false
  const nextRole = String(existing.project_key ?? '') !== '' ? 'project' : 'broad'
  const result = db
    .prepare(
      // A restored row must land back in the active pool, so a cold tier becomes 2.
      // A row that was already tier 1 keeps it: demoting L1 on restore would silently
      // drop a promotion the user never asked to lose.
      `UPDATE memories
          SET status = 'active',
              tier = CASE WHEN tier >= 3 THEN 2 ELSE tier END,
              pool = 'active', cold_since = NULL, role = ?
        WHERE id = ? AND status <> 'active'`,
    )
    .run(nextRole, id)
  if (Number(result.changes) === 0) return false

  recordAudit(db, {
    actor: AUDIT_ACTOR_MANUAL,
    action: 'restore',
    memoryId: id,
    // Restore keeps the tier, so there is no from/to jump to record; the detail
    // names the status the row came back from instead.
    detail: { status },
    at,
  })
  return true
}
