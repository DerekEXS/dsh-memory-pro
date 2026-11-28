import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createMemoryTools } from '../../src/tools.ts'
import { createPipeline } from '../../src/retrieval/pipeline.ts'
import { createBruteForceIndex } from '../../src/retrieval/vectors.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'
import { saveMemory, getMemory } from '../../src/store/memories.ts'
import { Config } from '../../src/config.ts'
import { resolveActorPolicy, canAccessRow, intersectScopes, type AccessConfig, type ActorKind } from '../../src/access-policy.ts'

const dirs: string[] = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })
function fixture(access: AccessConfig = { readScopes: ['project'], writeScopes: ['project'] }) {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-acl-'))
  dirs.push(dir)
  const db = openDb(dir)
  const index = createBruteForceIndex({ signature: undefined })
  const pipeline = createPipeline({ db, vectorIndex: index, searchFts }, {
    threshold: 0, topK: 20, candidateLimit: 50, decayHalfLifeDays: 0,
    importanceWeight: 0, mmrLambda: 1, minVectorSimilarity: 0.2, blendWeight: 0.6,
  })
  const tools = new Map(createMemoryTools(db, {
    dataDir: dir,
    search: pipeline,
    access,
  }).map((tool) => [tool.name, tool]))
  const agent = { session: { header: { cwd: 'e:/allowed', delegationDepth: 0 } } }
  return { db, dir, tools, agent, call: (name: string, args: unknown, actor: any = agent) => tools.get(name)!.execute(args, { agent: actor } as never) as Promise<any> }
}

test('memory tools refuse new work once plugin stopping begins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-stopping-'))
  dirs.push(dir)
  const db = openDb(dir)
  let stopping = false
  let starts = 0
  let ends = 0
  const tools = new Map(createMemoryTools(db, {
    dataDir: dir,
    isStopping: () => stopping,
    onCallStart: () => { starts += 1 },
    onCallEnd: () => { ends += 1 },
  }).map((tool) => [tool.name, tool]))
  const call = (name: string, args: unknown) => tools.get(name)!.execute(args, {} as never) as Promise<unknown>
  try {
    assert.equal((await call('memory_stats', {}) as { total: number }).total, 0)
    stopping = true
    for (const [name, args] of [
      ['memory_save', { scope: 'user', kind: 'fact', l0: 'x', l1: 'y' }],
      ['memory_get', { id: 'missing' }],
      ['memory_search', { query: 'x' }],
      ['memory_stats', {}],
      ['memory_export', {}],
      ['memory_import', { path: 'missing.json' }],
    ] as const) {
      await assert.rejects(call(name, args), /memory plugin is stopping/, name)
    }
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM memories').get()?.n), 0)
    assert.deepEqual({ starts, ends }, { starts: 1, ends: 1 }, 'stopping refusals never enter the active-call count')
  } finally {
    db.close()
  }
})

test('tool activity tracking spans async success and failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-tool-activity-'))
  dirs.push(dir)
  const db = openDb(dir)
  let active = 0
  let starts = 0
  let ends = 0
  let release!: (value: unknown) => void
  const pending = new Promise((resolve) => { release = resolve })
  let fail = false
  const tools = new Map(createMemoryTools(db, {
    dataDir: dir,
    search: {
      async search() {
        if (fail) throw new Error('search failed')
        return await pending
      },
    } as never,
    onCallStart: () => { starts += 1; active += 1 },
    onCallEnd: () => { ends += 1; active -= 1 },
  }).map((tool) => [tool.name, tool]))
  const call = () => tools.get('memory_search')!.execute({ query: 'x' }, {} as never) as Promise<unknown>
  try {
    const request = call()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual({ active, starts, ends }, { active: 1, starts: 1, ends: 0 })
    release({ items: [] })
    await request
    assert.deepEqual({ active, starts, ends }, { active: 0, starts: 1, ends: 1 })

    fail = true
    await assert.rejects(call(), /search failed/)
    assert.deepEqual({ active, starts, ends }, { active: 0, starts: 2, ends: 2 })
  } finally {
    db.close()
  }
})

function writeImportFile(dir: string, name: string, memories: unknown[] = []): string {
  const directory = join(dir, 'exports')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, name), JSON.stringify({
    version: 1, plugin: 'dsh-memory-pro', exportedAt: 1, memories, links: [],
  }))
  return name
}

async function assertLifecycleDenied(
  f: ReturnType<typeof fixture>,
  tool: 'memory_pin' | 'memory_unpin' | 'memory_restore',
  id: string,
  error: RegExp,
): Promise<void> {
  const before = getMemory(f.db, id)
  await assert.rejects(f.call(tool, { id }), error)
  assert.deepEqual(getMemory(f.db, id), before, `${tool} left the memory unchanged`)
}

test('actor ACL is derived from exec.agent and subagents lose user scope', () => {
  const root = resolveActorPolicy({ session: { header: { cwd: 'e:/allowed' } } }, {
    readScopes: ['project', 'user'], writeScopes: ['project'],
  })
  assert.deepEqual(root.scopes, ['project', 'user'])
  assert.deepEqual(root.projectKeys, ['e:/allowed'])
  const child = resolveActorPolicy({ session: { header: { cwd: 'e:/allowed', delegationDepth: 1 } } }, {
    readScopes: ['project', 'user'], writeScopes: ['project', 'user'],
  }, { subagentIncludeUser: false })
  assert.deepEqual(child.scopes, ['project'])
  assert.equal(canAccessRow(child, { scope: 'user', visibility: 'shared' }), false)
})

test('default Config subagents and projectOnly actors are project-only with capabilities disabled', () => {
  const root = { session: { header: { cwd: 'e:/allowed', delegationDepth: 0 } } }
  const child = { session: { header: { cwd: 'e:/allowed', delegationDepth: 1 } } }
  const access = Config({}).access
  assert.equal(resolveActorPolicy(root, access).restricted, false, 'desktop root keeps full access')
  for (const policy of [
    resolveActorPolicy(child, access),
    resolveActorPolicy(child, undefined),
    resolveActorPolicy(root, access, { writeProjectOnly: true }),
    resolveActorPolicy(root, undefined, { writeProjectOnly: true }),
  ]) {
    assert.equal(policy.restricted, true)
    assert.deepEqual(policy.scopes, ['project'])
    assert.deepEqual(policy.writeScopes, ['project'])
    assert.equal(policy.allowDelete, false)
    assert.equal(policy.allowUpdate, false)
    assert.equal(policy.allowImport, false)
    assert.equal(policy.allowExport, false)
  }
})

test('explicit access omits capabilities fail-closed and duplicate or unknown scopes cannot grant full access', () => {
  const root = { session: { header: { cwd: 'e:/allowed' } } }
  const all = ['global', 'user', 'project']
  const omitted = resolveActorPolicy(root, { readScopes: all, writeScopes: all })
  assert.equal(omitted.restricted, true)
  assert.equal(omitted.allowDelete, false)
  assert.equal(omitted.allowUpdate, false)
  assert.equal(omitted.allowImport, false)
  assert.equal(omitted.allowExport, false)

  const duplicate = resolveActorPolicy(root, {
    readScopes: ['project', 'project', 'project'], writeScopes: ['project', 'project', 'project'],
    allowDelete: true, allowUpdate: true, allowImport: true, allowExport: true,
  })
  assert.equal(duplicate.restricted, true)
  assert.deepEqual(duplicate.scopes, ['project'])
  assert.deepEqual(intersectScopes(duplicate, ['project', 'project']), [])

  const unknown = resolveActorPolicy(root, {
    readScopes: [...all, 'unknown'], writeScopes: all,
    allowDelete: true, allowUpdate: true, allowImport: true, allowExport: true,
  })
  assert.equal(unknown.restricted, true)
  assert.deepEqual(intersectScopes(unknown, ['unknown']), [])
  assert.deepEqual(resolveActorPolicy(root, { readScopes: ['unknown'] }).scopes, [])
})

test('save/get/search enforce server scopes and project keys regardless of arguments', async () => {
  const f = fixture()
  try {
    const own = saveMemory(f.db, { scope: 'project', kind: 'fact', l0: 'Allowed token', l1: 'own', projectKey: 'e:/allowed' })
    saveMemory(f.db, { scope: 'project', kind: 'fact', l0: 'Other token', l1: 'other', projectKey: 'e:/other' })
    const user = saveMemory(f.db, { scope: 'user', kind: 'fact', l0: 'Private token', l1: 'private' })
    await assert.rejects(f.call('memory_save', { scope: 'user', kind: 'fact', l0: 'x', l1: 'y' }), /access denied/)
    await assert.rejects(f.call('memory_save', { scope: 'project', kind: 'fact', l0: 'x', l1: 'y', projectKey: 'e:/other' }), /access denied/)
    await assert.rejects(f.call('memory_get', { id: user }), /access denied/)
    assert.equal((await f.call('memory_get', { id: own })).found, true)
    const result = await f.call('memory_search', { query: 'token', scope: 'project', project: 'e:/allowed' })
    assert.deepEqual(result.items.map((item: any) => item.id), [own])
    await assert.rejects(f.call('memory_search', { query: 'token', project: 'e:/other' }), /access denied/)
  } finally { f.db.close() }
})

test('model cannot create machine kinds or roles, and evidence requires an explicit flag', async () => {
  const f = fixture()
  try {
    for (const kind of ['profile', 'project_index', 'thread_digest']) {
      await assert.rejects(f.call('memory_save', { scope: 'project', kind, l0: 'x', l1: 'y', projectKey: 'e:/allowed' }), /model cannot create/)
    }
    await assert.rejects(f.call('memory_save', { scope: 'project', kind: 'fact', l0: 'x', l1: 'y', projectKey: 'e:/allowed', role: 'thread' }), /role/)
    const id = saveMemory(f.db, { scope: 'project', kind: 'fact', l0: 'summary', l1: 'overview', l2: 'original evidence', projectKey: 'e:/allowed', provenance: { evidenceId: 'EVD-1', grounding: 'quote' } })
    const summary = await f.call('memory_get', { id })
    assert.equal(summary.memory.l2, undefined)
    assert.equal(summary.memory.provenance.grounding, undefined)
    const evidence = await f.call('memory_get', { id, includeEvidence: true })
    assert.equal(evidence.memory.l2, 'original evidence')
    assert.equal(evidence.memory.provenance.evidenceId, 'EVD-1')
  } finally { f.db.close() }
})

test('restricted ACL closes export/import/update/delete with stable access-denied and value-free audits', async () => {
  const f = fixture()
  try {
    const id = saveMemory(f.db, { scope: 'project', kind: 'fact', l0: 'x', l1: 'y', projectKey: 'e:/allowed' })
    const beforeAudits = Number((f.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('memory_export', 'memory_import')").get() as { n: number }).n)
    assert.equal((await f.call('memory_export', {})).error, 'access-denied')
    assert.equal((await f.call('memory_import', { path: 'missing.json' })).error, 'access-denied')
    await assert.rejects(f.call('memory_update', { id, importance: 0.2 }), /disabled/)
    await assert.rejects(f.call('memory_delete', { id }), /disabled/)
    const rows = f.db.prepare("SELECT action, actor, memory_id, detail FROM audit_log WHERE action IN ('memory_export', 'memory_import') ORDER BY id").all() as Array<{ action: string; actor: string; memory_id: null; detail: string }>
    assert.deepEqual(rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) })), [
      { action: 'memory_export', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
      { action: 'memory_import', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
    ])
    assert.equal(rows.length, Number((f.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('memory_export', 'memory_import')").get() as { n: number }).n) - beforeAudits)
  } finally { f.db.close() }
})

test('restricted model actors cannot export or import the whole store even when allowed', async () => {
  const f = fixture({
    readScopes: ['project'], writeScopes: ['project'], allowImport: true, allowExport: true,
  })
  try {
    saveMemory(f.db, { scope: 'user', kind: 'fact', l0: 'private', l1: 'must not leave' })
    const exported = await f.call('memory_export', {})
    assert.equal(exported.ok, false)
    assert.equal(exported.error, 'access-denied')
    const imported = await f.call('memory_import', { path: 'missing.json' })
    assert.equal(imported.ok, false)
    assert.equal(imported.error, 'access-denied')
  } finally { f.db.close() }
})

test('trusted root and subagent models cannot replace the store or forge machine authority', async () => {
  const f = fixture()
  try {
    const kept = saveMemory(f.db, { scope: 'global', kind: 'fact', l0: 'keep root memory', l1: 'detail' })
    const machine = saveMemory(f.db, { scope: 'global', kind: 'profile', l0: 'keep machine memory', l1: 'detail' })
    f.db.prepare("UPDATE memories SET pinned = 1, role = 'core', tier = 1 WHERE id = ?").run(machine)
    const before = f.db.prepare('SELECT * FROM memories ORDER BY id').all()
    const empty = writeImportFile(f.dir, 'empty.json')
    const forged = writeImportFile(f.dir, 'forged.json', ['profile', 'project_index', 'thread_digest', 'decision'].map((kind) => ({
      id: `forged-${kind}`,
      scope: kind === 'project_index' ? 'project' : 'global',
      ...(kind === 'project_index' ? { projectKey: 'e:/allowed' } : {}),
      kind,
      l0: `forged ${kind} authority`,
      l1: 'must never be stored by a model',
      role: 'thread',
      pinned: true,
      pinMode: 'permanent',
      visibility: 'global',
      basis: 'user',
      provenance: { evidenceId: 'EVD-forged', decisionId: 'DEC-forged', grounding: 'forged', speaker: 'user' },
    })))
    const rootPolicy = resolveActorPolicy(f.agent, undefined)
    assert.equal(rootPolicy.actor, 'model')
    assert.equal(rootPolicy.restricted, false)
    assert.equal(rootPolicy.allowImport, true)
    const tools = new Map(createMemoryTools(f.db, { dataDir: f.dir }).map((tool) => [tool.name, tool]))
    const call = (name: string, args: unknown, actor: unknown = f.agent) => tools.get(name)!.execute(args, { agent: actor } as never) as Promise<any>
    const beforeAudits = Number((f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n)

    const replaced = await call('memory_import', { path: empty, strategy: 'replace' })
    assert.equal(replaced.ok, false)
    assert.equal(replaced.error, 'access-denied')
    const injected = await call('memory_import', { path: forged, strategy: 'merge' })
    assert.equal(injected.ok, false)
    assert.equal(injected.error, 'access-denied')
    const child = { session: { header: { cwd: 'e:/allowed', delegationDepth: 1 } } }
    const subagent = await call('memory_import', { path: empty, strategy: 'replace' }, child)
    assert.equal(subagent.ok, false)
    assert.equal(subagent.error, 'access-denied')

    assert.deepEqual(f.db.prepare('SELECT * FROM memories ORDER BY id').all(), before)
    assert.ok(getMemory(f.db, kept))
    assert.ok(getMemory(f.db, machine))
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id LIKE 'forged-%'").get()?.n, 0)
    const audits = f.db.prepare("SELECT action, actor, memory_id, detail FROM audit_log WHERE action = 'memory_import' ORDER BY id").all() as Array<{ action: string; actor: string; memory_id: null; detail: string }>
    assert.equal(audits.length, Number((f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n) - beforeAudits)
    for (const row of audits) {
      assert.deepEqual({ ...row, detail: JSON.parse(row.detail) }, {
        action: 'memory_import', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false },
      })
    }
  } finally { f.db.close() }
})

test('UI and internal actors retain whole-store backup restore', async () => {
  for (const actor of ['ui', 'internal'] as const satisfies readonly ActorKind[]) {
    const f = fixture()
    try {
      saveMemory(f.db, { scope: 'global', kind: 'profile', l0: 'replaceable by trusted restore', l1: 'detail' })
      const path = writeImportFile(f.dir, `${actor}-empty.json`)
      const tools = new Map(createMemoryTools(f.db, { dataDir: f.dir, actor }).map((tool) => [tool.name, tool]))
      const result = await tools.get('memory_import')!.execute({ path, strategy: 'replace' }, { agent: f.agent } as never) as any
      assert.equal(result.ok, true, `${actor} restore remains available`)
      assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM memories').get()?.n, 0)
    } finally { f.db.close() }
  }
})

test('memory_import description tells models it is UI/internal-only and refused with access-denied', () => {
  const f = fixture()
  try {
    const description = f.tools.get('memory_import')!.description
    // R9: the model-visible contract must match the execute-time refusal for
    // every model actor, instead of inviting a call that always fails.
    assert.match(description, /UI\/internal-only/)
    assert.match(description, /access-denied/)
    assert.match(description, /every model actor, including a trusted root/i)
    assert.doesNotMatch(description, /the model can only read/)
    // The operational contracts stay in the description for UI/internal callers.
    assert.match(description, /<dataDir>\/exports/)
    assert.match(description, /path-not-allowed/)
    assert.match(description, /merge upserts by id/)
    assert.match(description, /replace first clears memories, links and hits but never the vault/)
    assert.match(description, /locked vault or wrong secrets passphrase/i)
    assert.match(description, /partial result with warning entries, never as a silent success/)
  } finally { f.db.close() }
})

test('update checks writeScopes on the resulting row and models cannot set global visibility', async () => {
  const f = fixture({
    readScopes: ['global', 'project'], writeScopes: ['project'], allowUpdate: true,
  })
  try {
    const id = saveMemory(f.db, {
      scope: 'project', kind: 'fact', l0: 'stay here', l1: 'detail', projectKey: 'e:/allowed',
    })
    await assert.rejects(f.call('memory_update', { id, scope: 'global' }), /access denied/)
    assert.equal(f.db.prepare('SELECT scope FROM memories WHERE id = ?').get(id)?.scope, 'project')
  } finally { f.db.close() }

  const g = fixture({
    readScopes: ['global', 'user', 'project'], writeScopes: ['global', 'user', 'project'], allowUpdate: true,
  })
  try {
    const id = saveMemory(g.db, {
      scope: 'project', kind: 'fact', l0: 'visibility', l1: 'detail', projectKey: 'e:/allowed',
    })
    await assert.rejects(g.call('memory_update', { id, visibility: 'global' }), /visibility=global/)
    assert.equal(g.db.prepare('SELECT visibility FROM memories WHERE id = ?').get(id)?.visibility, 'project')
  } finally { g.db.close() }
})

test('lifecycle tools deny readable but unwritable global rows and foreign project rows without writes', async () => {
  const f = fixture({
    readScopes: ['global', 'project'], writeScopes: ['project'], allowUpdate: true,
  })
  try {
    const globalPin = saveMemory(f.db, { scope: 'global', kind: 'fact', l0: 'global pin', l1: 'detail' })
    const globalUnpin = saveMemory(f.db, { scope: 'global', kind: 'fact', l0: 'global unpin', l1: 'detail' })
    const globalRestore = saveMemory(f.db, { scope: 'global', kind: 'fact', l0: 'global restore', l1: 'detail' })
    const otherPin = saveMemory(f.db, { scope: 'project', kind: 'fact', projectKey: 'e:/other', l0: 'other pin', l1: 'detail' })
    const otherUnpin = saveMemory(f.db, { scope: 'project', kind: 'fact', projectKey: 'e:/other', l0: 'other unpin', l1: 'detail' })
    const otherRestore = saveMemory(f.db, { scope: 'project', kind: 'fact', projectKey: 'e:/other', l0: 'other restore', l1: 'detail' })
    f.db.prepare("UPDATE memories SET pinned = 1, role = 'core', tier = 1 WHERE id IN (?, ?)").run(globalUnpin, otherUnpin)
    f.db.prepare("UPDATE memories SET status = 'archived', pool = 'cold', tier = 3 WHERE id IN (?, ?)").run(globalRestore, otherRestore)
    const audits = () => Number((f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n)
    const beforeAudits = audits()

    for (const [tool, id] of [
      ['memory_pin', globalPin], ['memory_unpin', globalUnpin], ['memory_restore', globalRestore],
    ] as const) {
      await assertLifecycleDenied(f, tool, id, /scope is not writable/)
    }
    for (const [tool, id] of [
      ['memory_pin', otherPin], ['memory_unpin', otherUnpin], ['memory_restore', otherRestore],
    ] as const) {
      await assertLifecycleDenied(f, tool, id, /outside this actor's scope/)
    }
    assert.equal(audits(), beforeAudits + 6, 'each refusal is audited after rollback')
    const rows = f.db.prepare("SELECT action, actor, memory_id, detail FROM audit_log WHERE action IN ('memory_pin', 'memory_unpin', 'memory_restore') ORDER BY id").all() as Array<{ action: string; actor: string; memory_id: null; detail: string }>
    assert.deepEqual(rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) })), [
      { action: 'memory_pin', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
      { action: 'memory_unpin', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
      { action: 'memory_restore', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
      { action: 'memory_pin', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
      { action: 'memory_unpin', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
      { action: 'memory_restore', actor: 'tool', memory_id: null, detail: { outcome: 'access-denied', ok: false } },
    ])
  } finally { f.db.close() }
})

test('lifecycle tools require update capability before changing an ordinary row', async () => {
  const f = fixture()
  try {
    const id = saveMemory(f.db, { scope: 'project', kind: 'fact', projectKey: 'e:/allowed', l0: 'ordinary', l1: 'detail' })
    for (const tool of ['memory_pin', 'memory_unpin', 'memory_restore'] as const) {
      const before = getMemory(f.db, id)
      await assert.rejects(f.call(tool, { id }), /update is disabled/)
      assert.deepEqual(getMemory(f.db, id), before)
    }
  } finally { f.db.close() }
})

test('model lifecycle tools refuse machine kinds and thread roles for pin unpin and restore', async () => {
  const f = fixture({
    readScopes: ['global', 'project'], writeScopes: ['global', 'project'], allowUpdate: true,
  })
  try {
    const rows = [
      { id: saveMemory(f.db, { scope: 'global', kind: 'profile', l0: 'profile', l1: 'detail' }) },
      { id: saveMemory(f.db, { scope: 'global', kind: 'project_index', l0: 'index', l1: 'detail' }) },
      { id: saveMemory(f.db, { scope: 'global', kind: 'thread_digest', l0: 'digest', l1: 'detail' }) },
      { id: saveMemory(f.db, { scope: 'global', kind: 'fact', role: 'thread', l0: 'thread role', l1: 'detail' }), role: 'thread' },
    ]
    for (const tool of ['memory_pin', 'memory_unpin', 'memory_restore'] as const) {
      for (const row of rows) {
        const state = tool === 'memory_pin'
          ? ['active', 'active', 2, 0, 'broad']
          : tool === 'memory_unpin'
            ? ['active', 'active', 1, 1, 'core']
            : ['archived', 'cold', 3, 0, 'broad']
        f.db.prepare('UPDATE memories SET status = ?, pool = ?, tier = ?, pinned = ?, role = ? WHERE id = ?')
          .run(...state.slice(0, 4), row.role ?? state[4], row.id)
        await assertLifecycleDenied(f, tool, row.id, /machine-managed/)
      }
    }
  } finally { f.db.close() }
})

test('model pin and unpin keep ordinary pinned-row semantics and restore remains unpinned', async () => {
  const f = fixture({
    readScopes: ['global', 'project'], writeScopes: ['global', 'project'], allowUpdate: true,
  })
  try {
    const id = saveMemory(f.db, { scope: 'global', kind: 'fact', l0: 'ordinary', l1: 'detail' })
    assert.deepEqual(await f.call('memory_pin', { id, mode: 'permanent', untilDays: 7 }), { pinned: true, id })
    assert.equal(getMemory(f.db, id)?.role, 'core')
    assert.deepEqual(await f.call('memory_pin', { id, mode: 'decaying' }), { pinned: true, id }, 're-pinning an ordinary pinned row stays valid')
    assert.equal(getMemory(f.db, id)?.pinMode, 'decaying')
    assert.deepEqual(await f.call('memory_unpin', { id }), { pinned: false, id })
    assert.equal(getMemory(f.db, id)?.pinned, false)
    assert.equal(getMemory(f.db, id)?.tier, 1, 'unpin keeps the manual tier')
    assert.deepEqual(await f.call('memory_unpin', { id }), { pinned: false, id }, 'an already unpinned row remains a no-op')

    f.db.prepare("UPDATE memories SET status = 'archived', pool = 'cold' WHERE id = ?").run(id)
    assert.deepEqual(await f.call('memory_restore', { id }), { restored: true, id })
    const restored = getMemory(f.db, id)!
    assert.equal(restored.status, 'active')
    assert.equal(restored.pinned, false)
    assert.equal(restored.role, 'broad')
  } finally { f.db.close() }
})

test('stats aggregates only visible rows and reindex rejects restricted actors', async () => {
  const f = fixture()
  try {
    saveMemory(f.db, { scope: 'project', kind: 'fact', l0: 'own', l1: 'detail', projectKey: 'e:/allowed' })
    saveMemory(f.db, { scope: 'project', kind: 'fact', l0: 'other', l1: 'detail', projectKey: 'e:/other' })
    saveMemory(f.db, { scope: 'user', kind: 'fact', l0: 'private', l1: 'detail' })
    const stats = await f.call('memory_stats', {})
    assert.equal(stats.total, 1)
    assert.deepEqual(stats.byScope, { global: 0, user: 0, project: 1 })
    assert.deepEqual(stats.byTier, { '1': 0, '2': 1, '3': 0 })
    await assert.rejects(f.call('memory_reindex', {}), /access denied/)

    const rootTools = new Map(createMemoryTools(f.db, { dataDir: f.dir }).map((tool) => [tool.name, tool]))
    const rootStats = await rootTools.get('memory_stats')!.execute({}, { agent: f.agent } as never) as any
    assert.equal(rootStats.total, 3)
    const reindexed = await rootTools.get('memory_reindex')!.execute({}, { agent: f.agent } as never) as any
    assert.equal(reindexed.ok, true)
    assert.equal(reindexed.degraded, true, 'an unrestricted root reaches the normal no-provider degradation')
  } finally { f.db.close() }
})
