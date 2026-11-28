import type { MemoryKind, MemoryRole, MemoryScope } from './store/memories.ts'
import { normalizeProjectKey } from './util/project-key.ts'

/** Access configuration supplied by the integration layer (structurally compatible with config.access). */
export interface AccessConfig {
  readScopes?: string[]
  writeScopes?: string[]
  allowDelete?: boolean
  allowUpdate?: boolean
  allowImport?: boolean
  allowExport?: boolean
}

export type ActorKind = 'model' | 'ui' | 'internal'

/** Server-derived authority. Model-supplied scope/project arguments never create one of these. */
export interface ActorPolicy {
  actor: ActorKind
  scopes: MemoryScope[]
  writeScopes: MemoryScope[]
  projectKeys: string[]
  visibilities: string[]
  allowDelete: boolean
  allowUpdate: boolean
  allowImport: boolean
  allowExport: boolean
  restricted: boolean
}

export const MODEL_WRITABLE_KINDS: readonly MemoryKind[] = [
  'fact', 'preference', 'event', 'lesson', 'pattern',
]
export const MACHINE_MANAGED_KINDS: ReadonlySet<string> = new Set([
  'profile', 'project_index', 'thread_digest',
])
export const MODEL_WRITABLE_ROLES: readonly MemoryRole[] = ['project', 'broad']
const ALL_SCOPES: MemoryScope[] = ['global', 'user', 'project']
const ALL_VISIBILITIES = ['project', 'shared', 'global']

function agentField(agent: unknown, path: readonly string[]): unknown {
  try {
    let value = agent
    for (const key of path) {
      if (value === null || typeof value !== 'object') return undefined
      value = Reflect.get(value, key)
    }
    return value
  } catch {
    return undefined
  }
}

/** Deduplicate valid scopes; duplicates and unknown values disqualify full access. */
function scopeSet(value: unknown): { scopes: MemoryScope[]; valid: boolean } {
  if (!Array.isArray(value)) return { scopes: [], valid: false }
  const scopes: MemoryScope[] = []
  const seen = new Set<string>()
  let valid = true
  for (const scope of value) {
    if (typeof scope !== 'string' || !(ALL_SCOPES as string[]).includes(scope) || seen.has(scope)) {
      valid = false
      continue
    }
    seen.add(scope)
    scopes.push(scope as MemoryScope)
  }
  return { scopes, valid }
}

function hasEveryScope(scopes: readonly MemoryScope[]): boolean {
  return ALL_SCOPES.every((scope) => scopes.includes(scope))
}

/** Resolve authority from the host agent, never tool arguments; restricted actors fail closed. */
export function resolveActorPolicy(
  agent: unknown,
  access?: AccessConfig,
  options: { writeProjectOnly?: boolean; subagentIncludeUser?: boolean; actor?: ActorKind } = {},
): ActorPolicy {
  const actor = options.actor ?? 'model'
  const cwd = agentField(agent, ['session', 'header', 'cwd'])
  const projectKeys = typeof cwd === 'string' && cwd.trim() !== '' ? [normalizeProjectKey(cwd)] : []
  const depth = agentField(agent, ['session', 'header', 'delegationDepth'])
  const subagent = typeof depth === 'number' && Number.isFinite(depth) && depth > 0
  const restrictedActor = subagent || options.writeProjectOnly === true
  const defaultProjectOnly = options.writeProjectOnly === true || (subagent && options.subagentIncludeUser !== true)

  if (access === undefined) {
    if (!restrictedActor) {
      return {
        actor, scopes: [...ALL_SCOPES], writeScopes: [...ALL_SCOPES], projectKeys, visibilities: [...ALL_VISIBILITIES],
        allowDelete: true, allowUpdate: true, allowImport: true, allowExport: true, restricted: false,
      }
    }
    return {
      actor,
      scopes: defaultProjectOnly ? ['project'] : [...ALL_SCOPES],
      writeScopes: defaultProjectOnly ? ['project'] : [...ALL_SCOPES],
      projectKeys,
      visibilities: defaultProjectOnly ? ['project', 'shared'] : [...ALL_VISIBILITIES],
      allowDelete: false, allowUpdate: false, allowImport: false, allowExport: false, restricted: true,
    }
  }

  const read = scopeSet(access.readScopes ?? ALL_SCOPES)
  const write = scopeSet(access.writeScopes ?? ALL_SCOPES)
  const desktopDefaults =
    read.valid && write.valid && hasEveryScope(read.scopes) && hasEveryScope(write.scopes) &&
    access.allowDelete === true && access.allowUpdate === true &&
    access.allowImport === true && access.allowExport === true
  if (!restrictedActor && desktopDefaults) {
    return {
      actor, scopes: [...ALL_SCOPES], writeScopes: [...ALL_SCOPES], projectKeys, visibilities: [...ALL_VISIBILITIES],
      allowDelete: true, allowUpdate: true, allowImport: true, allowExport: true, restricted: false,
    }
  }

  // Config({}) resolves to the desktop defaults. A restricted actor must not
  // inherit those capabilities merely because the access block was omitted.
  const restrictedDefaults = restrictedActor && desktopDefaults
  let scopes: MemoryScope[] = restrictedDefaults
    ? defaultProjectOnly ? ['project'] : [...read.scopes]
    : [...read.scopes]
  let writeScopes: MemoryScope[] = restrictedDefaults
    ? defaultProjectOnly ? ['project'] : [...write.scopes]
    : [...write.scopes]
  if (subagent && options.subagentIncludeUser !== true) {
    scopes = scopes.filter((scope) => scope !== 'user')
    writeScopes = writeScopes.filter((scope) => scope !== 'user')
  }
  if (options.writeProjectOnly === true) {
    scopes = scopes.filter((scope) => scope === 'project')
    writeScopes = writeScopes.filter((scope) => scope === 'project')
  }
  const visibilities = scopes.includes('global')
    ? [...ALL_VISIBILITIES]
    : scopes.includes('project')
      ? ['project', 'shared']
      : ['shared']
  return {
    actor,
    scopes: [...new Set(scopes)],
    writeScopes: [...new Set(writeScopes)],
    projectKeys,
    visibilities,
    allowDelete: !restrictedDefaults && access.allowDelete === true,
    allowUpdate: !restrictedDefaults && access.allowUpdate === true,
    allowImport: !restrictedDefaults && access.allowImport === true,
    allowExport: !restrictedDefaults && access.allowExport === true,
    restricted: true,
  }
}

export interface AccessibleRow {
  scope: string
  projectKey?: string | null
  visibility?: string | null
}

/** Authoritative row-level ACL check used by tools, retrieval and injection. */
export function canAccessRow(policy: ActorPolicy, row: AccessibleRow): boolean {
  if (!policy.restricted) return true
  if (!policy.scopes.includes(row.scope as MemoryScope)) return false
  const visibility = row.visibility ?? 'shared'
  if (!policy.visibilities.includes(visibility)) return false
  if (row.scope === 'project') {
    return row.projectKey != null && policy.projectKeys.includes(row.projectKey)
  }
  // A non-project row may retain a project association, but it must not point outside the actor's projects.
  return row.projectKey == null || policy.projectKeys.includes(row.projectKey)
}

export function assertRowAccess(policy: ActorPolicy, row: AccessibleRow): void {
  if (!canAccessRow(policy, row)) throw new Error('access denied: memory is outside this actor\'s scope')
}

export function requireCapability(policy: ActorPolicy, capability: 'delete' | 'update' | 'import' | 'export'): void {
  const allowed = capability === 'delete' ? policy.allowDelete
    : capability === 'update' ? policy.allowUpdate
      : capability === 'import' ? policy.allowImport : policy.allowExport
  if (!allowed) throw new Error(`access denied: ${capability} is disabled for this profile`)
}

/** Pin/unpin/restore may change machine-owned lifecycle fields, but never on a model's behalf. */
export function assertLifecycleWrite(
  policy: ActorPolicy,
  before: AccessibleRow & { kind: string; role: string },
): void {
  requireCapability(policy, 'update')
  if (!policy.writeScopes.includes(before.scope as MemoryScope)) {
    throw new Error('access denied: memory scope is not writable by this actor')
  }
  assertRowAccess(policy, before)
  if (policy.actor === 'model' && (MACHINE_MANAGED_KINDS.has(before.kind) || before.role === 'thread')) {
    throw new Error('machine-managed memories cannot be changed by a model')
  }
}

/** Intersect caller narrowing with the server-derived ACL. */
export function intersectScopes(policy: ActorPolicy, requested?: readonly string[]): MemoryScope[] {
  const allowed = policy.restricted ? policy.scopes : ALL_SCOPES
  if (requested === undefined) return [...allowed]
  const narrowed = scopeSet(requested)
  if (!narrowed.valid) return []
  return allowed.filter((scope) => narrowed.scopes.includes(scope))
}

export function assertModelSave(policy: ActorPolicy, input: {
  scope: MemoryScope; kind: MemoryKind; role?: MemoryRole; projectKey?: string | null
}): void {
  if (policy.actor !== 'model') return
  if (!MODEL_WRITABLE_KINDS.includes(input.kind)) {
    throw new Error(`model cannot create ${input.kind} memories`)
  }
  if (input.role !== undefined && !MODEL_WRITABLE_ROLES.includes(input.role)) {
    throw new Error(`model cannot create role ${input.role}`)
  }
  if (!policy.writeScopes.includes(input.scope)) {
    throw new Error('access denied: scope is not writable by this actor')
  }
  assertRowAccess(policy, { scope: input.scope, projectKey: input.projectKey, visibility: 'project' })
}

/** Both sides of a model update must be writable and visible; global visibility is never model-settable. */
export function assertModelUpdate(
  policy: ActorPolicy,
  before: AccessibleRow,
  after: AccessibleRow,
): void {
  if (policy.actor !== 'model') return
  requireCapability(policy, 'update')
  if (!policy.writeScopes.includes(before.scope as MemoryScope)) {
    throw new Error('access denied: memory scope is not writable by this actor')
  }
  if (!policy.writeScopes.includes(after.scope as MemoryScope)) {
    throw new Error('access denied: updated scope is not writable by this actor')
  }
  assertRowAccess(policy, after)
  if (before.visibility !== 'global' && after.visibility === 'global') {
    throw new Error('model cannot set visibility=global')
  }
}
