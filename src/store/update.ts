/**
 * Manual revision of a memory's classification — never its content.
 *
 * Two needs make this necessary rather than convenient:
 *
 * 1. The extractor can be wrong about `kind`. A session produced many `decision` rows,
 *    most of them the assistant's own technical choices; once the extraction rule
 *    narrows, the existing rows still need correcting, and `delete` + re-save would
 *    break `memory_links` and lose `created_at` and hit history.
 * 2. `scope`/`visibility` decide who can see a memory. When one is wrong the only
 *    other route was deleting it.
 *
 * Content (`l0`/`l1`/`l2`) is deliberately out of scope: it is produced by extraction
 * and re-derived from `updated_at` semantics elsewhere, so editing it here would make
 * "when did this change" unanswerable.
 */
import type { DatabaseSync } from 'node:sqlite'
import { recordAudit, type AuditEntry } from './audit.ts'
import { getMemory, type MemoryRole, type MemoryRow, type MemoryScope } from './memories.ts'
import {
  MACHINE_MANAGED_KINDS,
  canAccessRow,
  requireCapability,
  resolveActorPolicy,
  type ActorPolicy,
} from '../access-policy.ts'

/** Fields a manual revision may change. */
export interface MemoryUpdateInput {
  /** New kind; `decision` is refused — only extraction may create one. */
  kind?: string
  /** New scope. Changing it may require a matching `projectKey`. */
  scope?: string
  /** New project key, or `null` to clear it. */
  projectKey?: string | null
  /** New importance in `[0, 1]`. */
  importance?: number
  /** New retrieval role; `core` and `thread` are owned elsewhere. */
  role?: MemoryRole
  /** New visibility. */
  visibility?: string
}

/** Kinds a manual revision may set. `decision` is absent on purpose. */
export const UPDATABLE_KINDS: readonly string[] = [
  'fact',
  'preference',
  'event',
  'lesson',
  'pattern',
]

/** Roles a manual revision may set. `core` comes from pin, `thread` from digests. */
export const UPDATABLE_ROLES: readonly MemoryRole[] = ['broad', 'project']

/** Visibilities a manual revision may set. */
export const UPDATABLE_VISIBILITIES: readonly string[] = ['project', 'shared', 'global']

/**
 * Why one field may not be set, or `null` when it may.
 *
 * @param field Field name.
 * @param value Requested value.
 * @param row Current row.
 * @returns A refusal reason, or `null`.
 */
function refusalFor(field: string, value: string, row: MemoryRow): string | null {
  if (field === 'kind' && !UPDATABLE_KINDS.includes(value)) {
    return value === 'decision'
      ? 'a decision may only be created by extraction, after the user has actually decided'
      : `kind must be one of ${UPDATABLE_KINDS.join(', ')}`
  }
  if (field === 'role' && !UPDATABLE_ROLES.includes(value as MemoryRole)) {
    return value === 'core'
      ? 'core is produced by pinning, not by revision'
      : `role must be one of ${UPDATABLE_ROLES.join(', ')}`
  }
  if (field === 'visibility' && !UPDATABLE_VISIBILITIES.includes(value)) {
    return `visibility must be one of ${UPDATABLE_VISIBILITIES.join(', ')}`
  }
  if (field === 'scope' && !['user', 'global', 'project'].includes(value)) {
    return 'scope must be one of user, global, project'
  }
  if (field === 'kind' && row.kind === 'project_index') {
    return 'project index rows are managed by the scanner'
  }
  if (field === 'kind' && row.kind === 'thread_digest') {
    return 'thread digest rows are managed by the dream task'
  }
  return null
}

/**
 * Apply one manual revision.
 *
 * Runs in a transaction, writes one audit row naming every changed field, and returns
 * the row as stored so the caller replays what actually landed rather than what was
 * requested.
 *
 * @param db Open database.
 * @param id Memory id.
 * @param input Fields to change.
 * @param now Event time in epoch milliseconds.
 * @returns The updated row.
 * @throws {Error} when the row is missing or a field value is refused.
 */
export interface MemoryMutationOptions {
  policy?: ActorPolicy
  audit?: (entry: AuditEntry) => void
}

/** Trusted default for non-model internal callers; model tools always pass their derived policy. */
function mutationPolicy(options?: MemoryMutationOptions): ActorPolicy {
  return options?.policy ?? resolveActorPolicy(undefined, undefined, { actor: 'internal' })
}

/** Refuse model changes to protected rows and to the decision family. */
export function assertModelMutation(policy: ActorPolicy, before: MemoryRow): void {
  if (policy.actor !== 'model') return
  requireCapability(policy, 'update')
  if (!policy.writeScopes.includes(before.scope as MemoryScope)) throw new Error('access denied: memory scope is not writable by this actor')
  if (!canAccessRow(policy, before)) throw new Error('access denied: memory is outside this actor\'s scope')
  if (before.pinned || before.role === 'core') throw new Error('pinned memories cannot be changed by a model')
  if (MACHINE_MANAGED_KINDS.has(before.kind) || before.role === 'thread') {
    throw new Error('machine-managed memories cannot be changed by a model')
  }
  if (before.kind === 'decision') throw new Error('a decision cannot be changed by a model')
}

export function assertDeleteAccess(policy: ActorPolicy, before: MemoryRow): void {
  requireCapability(policy, 'delete')
  if (!policy.writeScopes.includes(before.scope as MemoryScope)) throw new Error('access denied: memory scope is not writable by this actor')
  if (!canAccessRow(policy, before)) throw new Error('access denied: memory is outside this actor\'s scope')
  if (policy.actor === 'model' && (before.pinned || MACHINE_MANAGED_KINDS.has(before.kind))) {
    throw new Error('protected memories cannot be deleted by a model')
  }
}

/** Delete a memory, hits and links atomically, then audit the deletion. */
export function deleteMemoryWithPolicy(
  db: import('node:sqlite').DatabaseSync,
  id: string,
  now: number,
  options: MemoryMutationOptions = {},
): { deleted: boolean; hits: number; links: number } {
  const policy = mutationPolicy(options)
  db.exec('BEGIN IMMEDIATE')
  try {
    const before = getMemory(db, id)
    if (before !== undefined) assertDeleteAccess(policy, before)
    const deleted = db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0
    const hits = deleted ? Number(db.prepare('DELETE FROM memory_hits WHERE memory_id = ?').run(id).changes) : 0
    const links = deleted ? Number(db.prepare('DELETE FROM memory_links WHERE from_id = ? OR to_id = ?').run(id, id).changes) : 0
    const entry: AuditEntry = {
      actor: policy.actor === 'model' ? 'tool' : policy.actor,
      action: 'memory.delete', memoryId: id, detail: { hits, links }, at: now,
    }
    if (options.audit !== undefined) options.audit(entry)
    else recordAudit(db, entry)
    db.exec('COMMIT')
    return { deleted, hits, links }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function updateMemoryFields(
  db: DatabaseSync,
  id: string,
  input: MemoryUpdateInput,
  now: number,
  options: MemoryMutationOptions = {},
): MemoryRow {
  db.exec('BEGIN IMMEDIATE')
  try {
  const before = getMemory(db, id)
  if (before === undefined) throw new Error(`memory ${id} not found`)
  const policy = mutationPolicy(options)
  assertModelMutation(policy, before)

  const sets: string[] = []
  const parameters: (string | number | null)[] = []
  const changed: Record<string, { from: unknown; to: unknown }> = {}

  const push = (column: string, value: string | number | null, from: unknown): void => {
    sets.push(`${column} = ?`)
    parameters.push(value)
    changed[column] = { from, to: value }
  }

  if (input.kind !== undefined) {
    const refusal = refusalFor('kind', input.kind, before)
    if (refusal !== null) throw new Error(refusal)
    if (input.kind !== before.kind) push('kind', input.kind, before.kind)
  }
  if (input.role !== undefined) {
    const refusal = refusalFor('role', input.role, before)
    if (refusal !== null) throw new Error(refusal)
    if (input.role !== before.role) push('role', input.role, before.role)
  }
  if (input.visibility !== undefined) {
    const refusal = refusalFor('visibility', input.visibility, before)
    if (refusal !== null) throw new Error(refusal)
    if (input.visibility !== before.visibility) push('visibility', input.visibility, before.visibility)
  }
  if (input.importance !== undefined) {
    if (!Number.isFinite(input.importance) || input.importance < 0 || input.importance > 1) {
      throw new Error('importance must be a number in [0, 1]')
    }
    if (input.importance !== before.importance) {
      push('importance', input.importance, before.importance)
    }
  }

  // `scope` and `project_key` must be written as a pair, or the scope invariant
  // rejects the result. A scope change without an explicit key inherits the rule:
  // project scope needs a key, every other scope forbids one.
  const nextScope = input.scope ?? before.scope
  if (input.scope !== undefined) {
    const refusal = refusalFor('scope', input.scope, before)
    if (refusal !== null) throw new Error(refusal)
  }
  const requestedKey =
    input.projectKey === undefined ? (before.projectKey ?? null) : input.projectKey
  const nextKey = nextScope === 'project' ? requestedKey : null
  if (nextScope === 'project' && (nextKey === null || nextKey === '')) {
    throw new Error('scope "project" requires a projectKey')
  }
  if (policy.restricted) {
    const nextVisibility = input.visibility ?? before.visibility
    if (!canAccessRow(policy, { scope: nextScope, projectKey: nextKey, visibility: nextVisibility })) {
      throw new Error('access denied: updated memory would be outside this actor\'s scope')
    }
  }
  if (input.scope !== undefined && nextScope !== before.scope) {
    push('scope', nextScope, before.scope)
  }
  // Write the key whenever the resolved value differs, whichever field caused it: a
  // scope change out of project must clear the key, and a scope change into project
  // must set it. Keying the write on `input.projectKey` alone left a stale key behind
  // on the way out, which the scope invariant then rejected.
  if (
    (input.projectKey !== undefined || input.scope !== undefined) &&
    nextKey !== (before.projectKey ?? null)
  ) {
    push('project_key', nextKey, before.projectKey ?? null)
  }

  if (sets.length === 0) {
    db.exec('COMMIT')
    return before
  }

  db.prepare(`UPDATE memories SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(
      ...parameters,
      now,
      id,
    )
    const entry: AuditEntry = {
      actor: policy.actor === 'model' ? 'tool' : 'manual',
      action: 'update',
      memoryId: id,
      detail: { changed },
      at: now,
    }
    if (options.audit !== undefined) options.audit(entry)
    else recordAudit(db, entry)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const after = getMemory(db, id)
  if (after === undefined) throw new Error(`memory ${id} disappeared during the update`)
  return after
}
