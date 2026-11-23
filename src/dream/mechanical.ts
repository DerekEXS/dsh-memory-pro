/**
 * The mechanical (LLM-free) phase of the dream maintenance task (design §12.2).
 *
 * One run performs the cheap, deterministic upkeep of the memory database:
 *
 * 1. checkpoint and truncate the write-ahead log so a quiet database really is
 *    one file on disk;
 * 2. merge the FTS5 b-tree segments (`optimize`) so search stays fast after many
 *    extractions;
 * 3. prune `memory_hits` rows older than `dream.hitRetentionDays`, because hit
 *    history exists to evaluate the tier windows, not as a permanent log;
 * 4. evaluate and apply the three-tier transitions of design §7 in one
 *    transaction, so a batch is atomic and one failure cannot leave half the
 *    memories moved;
 * 5. run `EXPLAIN QUERY PLAN` over the tier/status scans the plugin depends on
 *    and record a warning when one degrades to a full table scan — warnings are
 *    observability, not failures;
 * 6. `VACUUM` at most once per `dream.vacuumEveryDays`, tracked in the `meta`
 *    table so the schedule survives restarts. A failed vacuum (another writer
 *    holds the file) is a warning, not a failure: the rest of the run has
 *    already committed and the vacuum is retried next time;
 * 7. mirror the L3 pool into the optional cold vector index (M8) when one is
 *    wired. The mirror is a cache of `{id, vector, signature}` beside the
 *    authoritative SQLite rows; a sync or staleness problem is a warning, not a
 *    failed run, and the L3 pool keeps working without it.
 *
 * The semantic phase (dedupe, supersede, rewriting — T12) is layered on top of
 * this by the caller; this module never calls a model and never needs a network.
 * Errors are thrown: the dream runner records them on the `dream_runs` row and
 * releases the cross-process lock.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { runRoleLifecycle } from './lifecycle.ts'
import { applyTierChanges, evaluateTiers, lifecycleStateSet, type TierConfig } from '../tiers.ts'
import { recordAudit } from '../store/audit.ts'
import { nowMs } from '../util/time.ts'
import {
  syncColdIndex,
  type ColdIndexHealth,
  type ColdVectorIndex,
} from '../retrieval/cold-index.ts'
import type { SemanticStats } from './semantic.ts'

/** Mechanical knobs resolved from the `dream` configuration group. */
export interface DreamMechConfig {
  /** Days of hit history to keep; defaults to 180. */
  hitRetentionDays?: number
  /** Days between `VACUUM` runs; defaults to 7. */
  vacuumEveryDays?: number
  /** Days of real use before an active memory is archived to the cold pool. */
  coldAfterDays?: number
  /** Days without real use after which a decaying core memory demotes. */
  coreDecayDays?: number
  /** Days without real use after which a project role demotes to broad. */
  roleDecayDays?: number
}

/** Report of one mechanical run, stored on the `dream_runs` row. */
/** One applied role transition, kept in the run stats so history can explain it. */
export interface RoleChangeDetail {
  /** Memory id. */
  id: string
  /** Role before the change. */
  from: string
  /** Role after the change. */
  to: string
  /** Rule that produced the change. */
  reason: string
}

/** Most role transitions one run records in its stats. */
const MAX_ROLE_CHANGE_DETAILS = 20

export interface DreamStats {
  /** Event time of the run in Unix epoch milliseconds. */
  ranAt: number
  /** Number of tier transitions applied. */
  tierChanges: number
  /** Number of role promotions/demotions applied (phase A0). */
  roleChanges: number
  /**
   * The role transitions this run applied, so a history view can explain each
   * number instead of showing a bare count. Capped at {@link MAX_ROLE_CHANGE_DETAILS};
   * the excess is reported through oleChangeDetailsTruncated.
   */
  roleChangeDetails: RoleChangeDetail[]
  /** Role transitions omitted from oleChangeDetails by the cap. */
  roleChangeDetailsTruncated: number
  /** Number of transitions that archived a memory. */
  forgotten: number
  /** Number of expired hit rows deleted. */
  hitsPruned: number
  /** Whether this run performed a `VACUUM`. */
  vacuumed: boolean
  /** Non-fatal findings, chiefly query-plan self-check warnings. */
  warnings: string[]
  /**
   * Cold-mirror state after the run (Task 19/M8), when one was wired. The
   * mirror is optional and its sync may fail; that is a warning above, never a
   * failed run.
   */
  cold?: {
    /** Adapter that mirrors the L3 pool. */
    kind: 'lancedb' | 'bruteforce' | 'unavailable'
    /** Entries the mirror holds after the sync. */
    entries: number
    /** Whether the mirror must not answer for the L3 pool. */
    stale: boolean
  }
  /**
   * Report of the semantic (LLM) phase that runs after this one, when the
   * runner was given one (T12). Absent when the phase is disabled, not wired,
   * or failed as a whole; a failure is reported in {@link warnings}.
   */
  semantic?: SemanticStats
}

/** Everything one mechanical run reads. */
export interface MechanicalConfig {
  /** Resolved tier thresholds. */
  tiers: TierConfig
  /** Mechanical maintenance limits. */
  dream: DreamMechConfig
  /** Event time override; defaults to now. */
  now?: number
  /**
   * Optional cold vector mirror (Task 19/M8). Wired only when
   * `retrieval.cold.enabled`; after the tier batch the run mirrors the L3 pool
   * into it. A failure is a warning and never fails the run.
   */
  coldIndex?: ColdVectorIndex
  /**
   * Current embedding signature, read lazily at run time so the dream task does
   * not build an embedder at plugin load. `null` accepts every stored vector.
   */
  coldSignature?: () => string | null
  /** Most L3 rows one sync mirrors; `retrieval.cold.maxEntries`. */
  coldLimit?: number
}

/** Milliseconds in one day; the database stores epoch milliseconds. */
const DAY_MS = 86_400_000

/** Default hit retention from design §7.2. */
const DEFAULT_HIT_RETENTION_DAYS = 180

/** Default vacuum interval from design §12.2. */
const DEFAULT_VACUUM_EVERY_DAYS = 7

/** Default decay window of the role lifecycle, in days. */
const DEFAULT_ROLE_DECAY_DAYS = 30

/** Key of the persisted vacuum timestamp in the `meta` table. */
const LAST_VACUUM_KEY = 'last_vacuum_at'

/**
 * Queries whose execution plan must stay index-backed.
 *
 * The tier/status scans outside maintenance always filter by scope (the index
 * is `(scope, project_key, tier, status)`), so a `SCAN memories` here means the
 * index is missing and retrieval/injection would degrade with table growth.
 * The deliberately unscoped maintenance scan is not checked: it is a bounded
 * batch by design.
 */
const PLAN_CHECKS: readonly { label: string; sql: string; params: readonly SQLOutputValue[] }[] = [
  {
    label: 'tier/status scan by scope',
    sql: 'SELECT id FROM memories WHERE scope = ? AND tier = ? AND status = ?',
    params: ['global', 2, 'active'],
  },
  {
    label: 'tier/status scan by scope and project',
    sql: 'SELECT id FROM memories WHERE scope = ? AND project_key = ? AND tier = ? AND status = ?',
    params: ['project', '', 2, 'active'],
  },
]

/**
 * Coerce a configured day count to a non-negative number.
 *
 * @param value Configured value, possibly missing.
 * @param fallback Value to use when the configuration is unusable.
 * @returns A finite non-negative day count.
 */
function daysOf(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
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
 * Record one warning per dependent query that has degraded to a table scan.
 *
 * `EXPLAIN QUERY PLAN` never mutates the database and cannot fail a run: a
 * missing table is a schema problem the run itself will already report, so a
 * failing plan query is ignored rather than masking the real error.
 *
 * @param db Open database.
 * @param warnings Warning sink.
 */
function checkQueryPlans(db: DatabaseSync, warnings: string[]): void {
  for (const check of PLAN_CHECKS) {
    let rows: Record<string, SQLOutputValue>[]
    try {
      rows = db
        .prepare(`EXPLAIN QUERY PLAN ${check.sql}`)
        .all(...check.params) as Record<string, SQLOutputValue>[]
    } catch {
      continue
    }
    const scanned = rows.some((row) => String(row.detail ?? '').trim() === 'SCAN memories')
    if (scanned) warnings.push(`query plan self-check: ${check.label} falls back to SCAN memories`)
  }
}

/**
 * Run `VACUUM` when the configured interval has elapsed and persist the time.
 *
 * The timestamp is written only after the vacuum succeeds, so a failed vacuum is
 * retried on the next run instead of silently skipping a week. `meta` is
 * written with an upsert because the key is absent on a fresh database.
 *
 * @param db Open database.
 * @param now Event time in epoch milliseconds.
 * @param intervalDays Minimum days between two vacuums.
 * @returns `true` when this run vacuumed.
 */
function maybeVacuum(db: DatabaseSync, now: number, intervalDays: number): boolean {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(LAST_VACUUM_KEY)
  const last = row === undefined ? Number.NaN : Number(row.value)
  if (Number.isFinite(last) && now - last < intervalDays * DAY_MS) return false

  db.exec('VACUUM')
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(LAST_VACUUM_KEY, String(now))
  return true
}

/**
 * Run the mechanical maintenance phase once.
 *
 * The FTS optimize and the tier batch run against the database handed in; the
 * caller owns the connection (and the cross-process lock, from the dream
 * runner). The WAL checkpoint is deliberately first: it releases WAL space
 * before the pruning and tier writes add their own frames.
 *
 * @param db Open database.
 * @param cfg Tier thresholds, mechanical limits and event time.
 * @returns The run report.
 * @throws {Error} whatever SQLite reports; the caller records it on `dream_runs`.
 */
export async function runMechanical(db: DatabaseSync, cfg: MechanicalConfig): Promise<DreamStats> {
  const now = typeof cfg.now === 'number' && Number.isFinite(cfg.now) ? cfg.now : nowMs()
  const warnings: string[] = []
  const hitRetentionDays = daysOf(cfg.dream.hitRetentionDays, DEFAULT_HIT_RETENTION_DAYS)
  const vacuumEveryDays = daysOf(cfg.dream.vacuumEveryDays, DEFAULT_VACUUM_EVERY_DAYS)

  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.exec("INSERT INTO memories_fts(memories_fts) VALUES('optimize')")

  const pruned = db
    .prepare('DELETE FROM memory_hits WHERE at < ?')
    .run(now - hitRetentionDays * DAY_MS)

  // Phase A0: role promotion/demotion from real use. It commits before the
  // tier batch so a core demoted to broad is visible to evaluation, and before
  // the cold-archive pass so a demoted row that is also cold-idle is archived
  // in the same run (each step keeps its own audit row).
  let roleChanges = 0
  let roleChangeDetails: RoleChangeDetail[] = []
  let roleChangeDetailsTruncated = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    const applied = runRoleLifecycle(db, now, {
      promoteWindowDays: cfg.tiers.promoteWindowDays,
      promoteHits: cfg.tiers.promoteHits,
      coreDecayDays: daysOf(cfg.dream.coreDecayDays, DEFAULT_ROLE_DECAY_DAYS),
      projectDecayDays: daysOf(cfg.dream.roleDecayDays, DEFAULT_ROLE_DECAY_DAYS),
    })
    roleChanges = applied.length
    const capped = applied.slice(0, MAX_ROLE_CHANGE_DETAILS)
    roleChangeDetails = capped.map((change) => ({
      id: change.id,
      from: change.from,
      to: change.to,
      reason: change.reason,
    }))
    roleChangeDetailsTruncated = applied.length - capped.length
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one to report.
    }
    throw error
  }

  let tierChanges = 0
  let forgotten = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    const changes = evaluateTiers(db, now, cfg.tiers)
    applyTierChanges(db, changes, now)
    db.exec('COMMIT')
    tierChanges = changes.length
    forgotten = changes.filter((change) => change.reason === 'forget').length
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one to report.
    }
    throw error
  }

  // v0.2: active → cold is the only lifecycle exit. It is driven by real use
  // (tool/manual) or, for never-used rows, the last content update. Pinned/core
  // and thread digests are exempt.
  const coldAfterDays = daysOf(cfg.dream.coldAfterDays, 90)
  const coldCutoff = now - coldAfterDays * DAY_MS
  db.exec('BEGIN IMMEDIATE')
  try {
    const stale = db
      .prepare(
        // `last_used_at` is stamped by `recordHits` on real use (tool/manual) only,
        // never on injection. Do not "simplify" this back to `updated_at`: that is
        // the content clock, so a memory would look idle while it is used daily.
        `SELECT id FROM memories
          WHERE pool = 'active' AND status = 'active' AND pinned = 0
            AND role <> 'thread'
            AND COALESCE(last_used_at, updated_at) < ?`,
      )
      .all(coldCutoff) as Array<{ id?: unknown }>
    // The pair moves together: writing only `pool` left rows in (cold, tier2), which
    // neither search pool matches. Computed once so the SQL and its parameters cannot
    // drift apart.
    const coldSet = lifecycleStateSet('l3', now)
    const archive = db.prepare(
      `UPDATE memories SET ${coldSet.sql} WHERE id = ? AND pool = 'active'`,
    )
    for (const row of stale) {
      if (typeof row.id !== 'string') continue
      const changed = archive.run(...coldSet.params, row.id)
      if (Number(changed.changes) === 0) continue
      recordAudit(db, {
        actor: 'tiers',
        action: 'cold-archive',
        memoryId: row.id,
        detail: { afterDays: coldAfterDays },
      })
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

  let cold: DreamStats['cold']
  if (cfg.coldIndex !== undefined) {
    const index = cfg.coldIndex
    let health: ColdIndexHealth | undefined
    try {
      health = await index.health()
    } catch {
      health = undefined
    }
    if (health?.kind !== 'lancedb') {
      cold = {
        kind: health?.kind ?? 'unavailable',
        entries: health?.entries ?? 0,
        stale: health?.stale ?? true,
      }
      if (health === undefined) warnings.push('cold index health check failed')
    } else if (cfg.coldLimit === 0) {
      cold = { kind: 'lancedb', entries: health.entries, stale: health.stale }
    } else {
      try {
        const result = await syncColdIndex(db, index, {
          signature: cfg.coldSignature?.() ?? null,
          now,
          ...(cfg.coldLimit === undefined ? {} : { limit: cfg.coldLimit }),
        })
        for (const warning of result.warnings) warnings.push(warning)
        let after: ColdIndexHealth | undefined
        try {
          after = await index.health()
        } catch {
          after = undefined
        }
        cold = {
          kind: 'lancedb',
          entries: after?.entries ?? result.synced,
          stale: result.stale || after?.stale === true,
        }
      } catch (error) {
        warnings.push(`cold index sync failed: ${messageOf(error)}`)
        cold = { kind: 'lancedb', entries: 0, stale: true }
      }
    }
  }

  checkQueryPlans(db, warnings)

  // VACUUM is the one maintenance step that needs exclusive access to the file;
  // when another process is writing, the tier batch and the pruning have already
  // succeeded and must not be lost. A failed vacuum becomes a warning and is
  // retried on the next run (the meta timestamp is only written on success).
  let vacuumed = false
  try {
    vacuumed = maybeVacuum(db, now, vacuumEveryDays)
  } catch (error) {
    warnings.push(`vacuum skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
  // The run's own prune/tier/VACUUM writes went through the WAL after the
  // opening checkpoint; truncate once more so the file left on disk is compact.
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')

  return {
    ranAt: now,
    tierChanges,
    roleChanges,
    roleChangeDetails,
    roleChangeDetailsTruncated,
    forgotten,
    hitsPruned: Number(pruned.changes),
    vacuumed,
    warnings,
    ...(cold === undefined ? {} : { cold }),
  }
}
