/**
 * Role lifecycle (dream phase A0): promote from real use, demote from disuse.
 *
 * The three-tier machine in `tiers.ts` decides how visible a memory is; the
 * role decides *where* it is visible (v0.2 roles: `core`, `project`, `thread`,
 * `broad`). This pass is the only thing that changes a role automatically:
 *
 * - a `broad` memory with a project key that was really used (tool/manual hits)
 *   often enough inside `promoteWindowDays` becomes `project`;
 * - a `core` memory with no real use for `coreDecayDays`, or one whose
 *   `core_until` has passed, falls back to `project` (when it has a project
 *   key) or `broad`; a `permanent` pin only skips the idle rule, an explicit
 *   `core_until` expiry applies to it as well;
 * - an idle `project` memory falls back to `broad` after `projectDecayDays`.
 *
 * Injection is exposure, not use: only `tool`/`manual` hits count, so a memory
 * that is merely re-injected every turn can still decay. Lifetime hit counts
 * never promote: a two-year-old hit has to fall inside the window too.
 *
 * Index rows (`project_index`) and thread digests are exempt: index rows carry
 * `pinned = 1` as a dream exemption rather than a user pin, and digest roles are
 * owned by the thread index. The caller owns the transaction so the batch is
 * atomic with the rest of the dream phase that reads it; see `runMechanical`,
 * which commits this pass before the tier and cold-archive passes so a demoted
 * core is visible to them.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { recordAudit } from '../store/audit.ts'
import type { MemoryRole } from '../store/memories.ts'

/** Thresholds of the role lifecycle, resolved from `tiers` and `dream`. */
export interface RoleLifecycleConfig {
  /** Days in which promotion hits are counted. */
  promoteWindowDays: number
  /** `tool`/`manual` hits inside the window that promote a broad memory. */
  promoteHits: number
  /** Days without real use after which a decaying core memory demotes. */
  coreDecayDays: number
  /** Days without real use after which a project memory demotes. */
  projectDecayDays: number
}

/** Why one role changed. */
export type RoleChangeReason = 'promote-hits' | 'core-idle' | 'core-expired' | 'project-idle'

/** One resolved role transition. */
export interface RoleChange {
  /** Memory id. */
  id: string
  /** Role before the change. */
  from: MemoryRole
  /** Role after the change. */
  to: MemoryRole
  /** Rule that produced the change. */
  reason: RoleChangeReason
}

/** Milliseconds in one day; configuration and store timestamps are in ms. */
const DAY_MS = 86_400_000

/** Roles the lifecycle reads; anything else is left alone. */
const LIFECYCLE_ROLES: readonly MemoryRole[] = ['core', 'project', 'broad']

/**
 * Coerce a raw column value to a number.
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
 * Normalize a stored role to one this pass may touch.
 *
 * `thread` and anything unrecognized return `null` and are skipped: the
 * lifecycle only owns `core`, `project` and `broad`, and the injector confines
 * `project`/`thread` rows to known project keys, so guessing a role here would
 * rewrite a row into a state the injector can never select again.
 *
 * @param value Raw `role` column value.
 * @returns The stored role, or `null` when the pass must leave it alone.
 */
function roleOf(value: SQLOutputValue): MemoryRole | null {
  const role = String(value ?? '')
  return (LIFECYCLE_ROLES as readonly string[]).includes(role) ? (role as MemoryRole) : null
}

/**
 * The oldest timestamp that still counts as inside a day window.
 *
 * @param now Event time in epoch milliseconds.
 * @param days Window length in days; negative or unusable values mean zero.
 * @returns `now - days * DAY_MS`.
 */
function windowStart(now: number, days: number): number {
  const windowDays = Number.isFinite(days) ? Math.max(0, days) : 0
  return now - windowDays * DAY_MS
}

/**
 * Evaluate and apply the role transitions of one dream run.
 *
 * Hit counts are read in one grouped query instead of one query per memory, so
 * the pass stays linear in the number of recent hits. Rows are read once and
 * evaluated in id order, which makes the returned list deterministic. Each
 * applied change writes one audit row (`promote` or `demote`) with the rule and
 * both roles in its detail; a demoted core also loses its pin fields, because a
 * pin that no longer grants the core role would contradict itself.
 *
 * @param db Open database.
 * @param now Event time in epoch milliseconds.
 * @param cfg Resolved lifecycle thresholds.
 * @returns The transitions applied, ordered by memory id.
 */
export function runRoleLifecycle(
  db: DatabaseSync,
  now: number,
  cfg: RoleLifecycleConfig,
): RoleChange[] {
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const promoteStart = windowStart(at, cfg.promoteWindowDays)
  const coreIdleBefore = windowStart(at, cfg.coreDecayDays)
  const projectIdleBefore = windowStart(at, cfg.projectDecayDays)
  const requiredHits = Number.isFinite(cfg.promoteHits)
    ? Math.max(0, Math.floor(cfg.promoteHits))
    : 0

  const recentHits = new Map<string, number>()
  for (const row of db
    .prepare(
      `SELECT memory_id AS id, COUNT(*) AS hits
         FROM memory_hits
        WHERE at >= ? AND kind IN ('tool', 'manual')
        GROUP BY memory_id`,
    )
    .all(promoteStart)) {
    recentHits.set(String(row.id), Number(row.hits))
  }

  // `last_used_at` is null for rows written before the v9 lifecycle columns
  // existed; the content clock keeps those rows from being demoted instantly.
  const rows = db
    .prepare(
      `SELECT id, role, project_key, pin_mode, core_until,
              COALESCE(last_used_at, updated_at) AS last_used
         FROM memories
        WHERE status = 'active' AND kind NOT IN ('project_index', 'thread_digest')
        ORDER BY id`,
    )
    .all()

  const changes: RoleChange[] = []
  for (const row of rows) {
    const id = String(row.id)
    const role = roleOf(row.role)
    if (role === null) continue
    const projectKey = typeof row.project_key === 'string' ? row.project_key : ''
    const lastUsed = numberOr(row.last_used, 0)
    const target: MemoryRole = projectKey !== '' ? 'project' : 'broad'

    if (role === 'broad') {
      // Only a keyed row may reach `project`: the injector selects that role by
      // `project_key IN (...)`, so promoting a keyless row would hide it from
      // auto-injection for good.
      if (
        target === 'project' &&
        requiredHits > 0 &&
        lastUsed >= promoteStart &&
        (recentHits.get(id) ?? 0) >= requiredHits
      ) {
        changes.push({ id, from: 'broad', to: target, reason: 'promote-hits' })
      }
      continue
    }

    if (role === 'core') {
      const coreUntil = numberOr(row.core_until, Number.NaN)
      const permanent = String(row.pin_mode ?? '') === 'permanent'
      // An explicit expiry outranks the permanent flag: `permanent + untilDays`
      // means "no idle decay, but it still ends on this date".
      if (Number.isFinite(coreUntil) && coreUntil <= at) {
        changes.push({ id, from: 'core', to: target, reason: 'core-expired' })
      } else if (!permanent && lastUsed < coreIdleBefore) {
        changes.push({ id, from: 'core', to: target, reason: 'core-idle' })
      }
      continue
    }

    if (role === 'project' && lastUsed < projectIdleBefore) {
      changes.push({ id, from: 'project', to: 'broad', reason: 'project-idle' })
    }
  }

  const demoteCoreStatement = db.prepare(
    `UPDATE memories
        SET role = ?, pinned = 0, pin_mode = NULL, core_until = NULL
      WHERE id = ?`,
  )
  const roleStatement = db.prepare('UPDATE memories SET role = ? WHERE id = ?')
  const applied: RoleChange[] = []
  for (const change of changes) {
    const result =
      change.from === 'core'
        ? demoteCoreStatement.run(change.to, change.id)
        : roleStatement.run(change.to, change.id)
    if (Number(result.changes) === 0) continue
    recordAudit(db, {
      actor: 'tiers',
      action: change.reason === 'promote-hits' ? 'promote' : 'demote',
      memoryId: change.id,
      detail: { from: change.from, to: change.to, reason: change.reason },
      at,
    })
    applied.push(change)
  }

  return applied
}