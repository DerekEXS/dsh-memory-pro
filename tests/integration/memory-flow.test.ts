import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Config } from '../../src/config.ts'
import { apply } from '../../src/index.ts'
import { exportJson, importJson } from '../../src/export.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory } from '../../src/store/memories.ts'



interface RegisteredTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: unknown
  execute(args: unknown, exec: unknown): Promise<unknown>
}

interface Harness {
  ctx: Context
  registered: Map<string, RegisteredTool>
  dispose(): Promise<void>
}

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-flow-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/**
 * Minimal plugin context: a tool registry plus the effect machinery `apply`
 * uses. Providers are disabled in the configuration, so retrieval never asks
 * for credentials and the test stays offline and deterministic.
 */
function makeHarness(): Harness {
  const registered = new Map<string, RegisteredTool>()
  const disposers: Array<() => void | Promise<void>> = []
  const ctx = {
    effect(effect: () => () => void) {
      disposers.push(effect())
      return () => {}
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    systemPrompt: {
      section() {
        return () => {}
      },
    },
    tools: {
      register(tool: RegisteredTool) {
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
  }
  return {
    ctx: ctx as unknown as Context,
    registered,
    async dispose() {
      while (disposers.length > 0) await disposers.pop()!()
    },
  }
}

interface SavedMemory {
  id: string
}

interface SearchItem {
  id: string
  l0: string
  tier: number
  score: number
}

interface SearchResult {
  items: SearchItem[]
  diagnostics: {
    tier: string
    degraded: boolean
    reasons: string[]
    l3Fallback: boolean
    hasRelevantSignal: boolean
    maxVectorScore: number
    l3Consulted: boolean
    l3HasRelevantSignal: boolean
    l3MaxVectorScore: number
    revivedFromL3: string[]
  }
}

interface StatsResult {
  total: number
  byTier: Record<string, number>
  byScope: Record<string, number>
  dbBytes: number
  degraded: boolean
  embeddingConfigured: boolean
  rerankConfigured: boolean
}

test('save three memories, search one, record hits and report stats', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
      }),
    )

    assert.deepEqual([...harness.registered.keys()].sort(), [
      'memory_delete',
      'memory_export',
      'memory_get',
      'memory_import',
      'memory_pin',
      'memory_reindex',
      'memory_restore',
      'memory_save',
      'memory_search',
      'memory_stats',
      'memory_unpin',
      'memory_update',
      'vault_add',
      'vault_delete',
      'vault_export',
      'vault_import',
      'vault_list',
      'vault_reveal',
      'vault_rotate',
      'vault_use',
    ])

    const save = harness.registered.get('memory_save')!
    const get = harness.registered.get('memory_get')!
    const search = harness.registered.get('memory_search')!
    const stats = harness.registered.get('memory_stats')!

    const typescript = (await save.execute(
      {
        scope: 'global',
        kind: 'fact',
        l0: 'TypeScript is the implementation language',
        l1: 'Every plugin module is written in TypeScript and compiled with tsc.',
      },
      {},
    )) as SavedMemory
    await save.execute(
      {
        scope: 'user',
        kind: 'preference',
        l0: 'Prefers pnpm over npm',
        l1: 'Use pnpm for workspace commands.',
      },
      {},
    )
    await save.execute(
      {
        scope: 'project',
        kind: 'fact',
        l0: 'Deploy the service with Docker',
        l1: 'The project ships a Dockerfile and a compose file.',
        projectKey: 'E:/repo',
      },
      {},
    )

    const found = (await search.execute({ query: 'TypeScript' }, {})) as SearchResult

    assert.ok(found.items.length >= 1, 'the query must match the saved memory')
    assert.equal(found.items[0].id, typescript.id)
    assert.equal(found.items[0].l0, 'TypeScript is the implementation language')
    assert.equal(found.items[0].tier, 2)
    assert.equal(found.diagnostics.tier, 'L2')
    assert.equal(found.diagnostics.l3Fallback, false)
    assert.equal(
      found.diagnostics.degraded,
      true,
      'embedding is disabled, so the search must report the FTS-only degradation',
    )
    assert.ok(found.diagnostics.reasons.length > 0)
    assert.match(found.diagnostics.reasons.join(' '), /embedding/i)
    assert.equal(typeof found.diagnostics.maxVectorScore, 'number')
    assert.equal(
      found.diagnostics.maxVectorScore,
      0,
      'the R8 evidence is visible even when the vector path is degraded',
    )
    assert.equal(found.diagnostics.l3Consulted, false)
    assert.equal(found.diagnostics.l3HasRelevantSignal, false)

    const db = openDb(dataDir)
    try {
      const hits = db
        .prepare('SELECT memory_id, kind FROM memory_hits WHERE memory_id = ?')
        .all(typescript.id)
        .map((row) => ({ memoryId: String(row.memory_id), kind: String(row.kind) }))
      assert.deepEqual(hits, [{ memoryId: typescript.id, kind: 'tool' }])
    } finally {
      db.close()
    }

    const read = (await get.execute({ id: typescript.id }, {})) as {
      found: boolean
      memory: { hitCount: number; lastHitAt: number | null }
    }
    assert.equal(read.found, true)
    assert.equal(read.memory.hitCount, 1)
    assert.equal(typeof read.memory.lastHitAt, 'number')

    const snapshot = (await stats.execute({}, {})) as StatsResult
    assert.equal(snapshot.total, 3)
    assert.deepEqual(snapshot.byTier, { '1': 0, '2': 3, '3': 0 })
    assert.deepEqual(snapshot.byScope, { global: 1, user: 1, project: 1 })
    assert.ok(snapshot.dbBytes > 0, 'the database reports a positive size')
    assert.equal(snapshot.degraded, true, 'disabled providers mean degraded capability')
    assert.equal(snapshot.embeddingConfigured, false)
    assert.equal(snapshot.rerankConfigured, false)
  } finally {
    await harness.dispose()
  }
})

test('actor ACL confines a delegated model to its project and disables mutations', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  const agent = {
    session: { header: { cwd: 'E:/repo', delegationDepth: 1 } },
  }
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
        write: { source: 'acp' },
        access: {
          readScopes: ['project'],
          writeScopes: ['project'],
          allowDelete: false,
          allowUpdate: false,
          allowImport: false,
          allowExport: false,
        },
      }),
    )
    const seed = openDb(dataDir)
    const userId = saveMemory(seed, { scope: 'user', kind: 'fact', l0: 'Private user fact', l1: 'must not leak' })
    const otherProjectId = saveMemory(seed, {
      scope: 'project', projectKey: 'E:/other', kind: 'fact', l0: 'Other project fact', l1: 'must not leak',
    })
    seed.close()

    const save = harness.registered.get('memory_save')!
    const saved = await save.execute(
      {
        scope: 'project', projectKey: 'E:/repo', kind: 'fact',
        l0: 'Allowed project fact', l1: 'visible to this actor', source: 'forged-source',
      },
      { agent },
    ) as SavedMemory
    await assert.rejects(
      save.execute({ scope: 'user', kind: 'fact', l0: 'Denied user fact', l1: 'no' }, { agent }),
      /access denied/,
    )
    await assert.rejects(harness.registered.get('memory_get')!.execute({ id: userId }, { agent }), /access denied/)
    await assert.rejects(harness.registered.get('memory_get')!.execute({ id: otherProjectId }, { agent }), /access denied/)
    await assert.rejects(harness.registered.get('memory_delete')!.execute({ id: saved.id }, { agent }), /access denied/)
    await assert.rejects(harness.registered.get('memory_update')!.execute({ id: saved.id, l0: 'Changed' }, { agent }), /access denied/)
    const deniedImport = await harness.registered.get('memory_import')!.execute({}, { agent }) as { ok: boolean; error?: string }
    assert.equal(deniedImport.ok, false)
    assert.equal(deniedImport.error, 'access-denied')
    const deniedExport = await harness.registered.get('memory_export')!.execute({}, { agent }) as { ok: boolean; error?: string }
    assert.equal(deniedExport.ok, false)
    assert.equal(deniedExport.error, 'access-denied')

    const found = await harness.registered.get('memory_search')!.execute({ query: 'Allowed' }, { agent }) as SearchResult
    assert.deepEqual(found.items.map((item) => item.id), [saved.id])
    const db = openDb(dataDir)
    try {
      const row = db.prepare('SELECT source FROM memories WHERE id = ?').get(saved.id) as { source: string }
      assert.equal(row.source, 'acp', 'the configured writer source overrides model input')
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('memory_search can restrict to one kind or one project', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  try {
    apply(
      harness.ctx,
      Config({
        dataDir,
        embedding: { enabled: false },
        rerank: { enabled: false },
      }),
    )
    const save = harness.registered.get('memory_save')!
    const search = harness.registered.get('memory_search')!

    const global = (await save.execute(
      {
        scope: 'global',
        kind: 'fact',
        l0: 'Docker builds are cached',
        l1: 'BuildKit caching keeps Docker builds fast.',
      },
      {},
    )) as SavedMemory
    const project = (await save.execute(
      {
        scope: 'project',
        kind: 'event',
        l0: 'Docker deployment decision',
        l1: 'Docker is the deployment target.',
        projectKey: 'E:/repo',
      },
      {},
    )) as SavedMemory

    const facts = (await search.execute({ query: 'Docker', kind: 'fact' }, {})) as SearchResult
    assert.deepEqual(
      facts.items.map((item) => item.id),
      [global.id],
      'the kind filter drops the decision memory',
    )

    const projectOnly = (await search.execute(
      { query: 'Docker', project: 'E:/repo' },
      {},
    )) as SearchResult
    assert.deepEqual(projectOnly.items.map((item) => item.id), [project.id])
  } finally {
    await harness.dispose()
  }
})

test('A11 export and import keep visibility', async () => {
  // v0.5.0 added the column and v0.5.1 made retrieval depend on it, but the export document
  // never carried it: a round trip downgraded every shared/global row to `project` and
  // cross-project recall stopped working with no error anywhere.
  const sourceDir = makeDataDir()
  const source = openDb(sourceDir)
  let document: Record<string, unknown>
  try {
    saveMemory(source, {
      scope: 'user',
      kind: 'lesson',
      l0: 'A shared lesson',
      l1: 'detail',
      visibility: 'shared',
    })
    saveMemory(source, {
      scope: 'global',
      kind: 'fact',
      l0: 'A global fact',
      l1: 'detail',
      visibility: 'global',
    })
    const result = await exportJson(source)
    document = JSON.parse(result.text) as Record<string, unknown>
  } finally {
    source.close()
  }

  const stored = (document.memories as Array<Record<string, unknown>>).map((m) => m.visibility)
  assert.deepEqual(stored.sort(), ['global', 'shared'], 'the document carries both values')

  const targetDir = makeDataDir()
  const target = openDb(targetDir)
  try {
    await importJson(target, JSON.stringify(document), { strategy: 'merge' })
    const rows = target
      .prepare('SELECT visibility FROM memories ORDER BY visibility')
      .all() as Array<{ visibility: string }>
    assert.deepEqual(
      rows.map((row) => row.visibility),
      ['global', 'shared'],
      'the round trip preserves visibility',
    )
  } finally {
    target.close()
  }
})

test('A11 a pre-v0.5.1 document leaves the stored visibility alone', async () => {
  const dir = makeDataDir()
  const db = openDb(dir)
  try {
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'x',
      l1: 'y',
      visibility: 'shared',
    })
    const document = {
      plugin: 'dsh-memory-pro',
      version: 1,
      exportedAt: Date.now(),
      memories: [
        {
          id,
          scope: 'user',
          kind: 'fact',
          tier: 2,
          status: 'active',
          l0: 'x',
          l1: 'y',
          l2: null,
          tags: [],
          importance: 0.5,
          confidence: 0.5,
          category: null,
          projectKey: null,
          pinned: false,
          role: 'broad',
          promoteScore: 0,
          hitCount: 0,
          provenance: null,
          createdAt: 1,
          updatedAt: 2,
          lastHitAt: null,
          lastInjectedAt: null,
          summarizedAt: null,
        },
      ],
      links: [],
    }
    await importJson(db, JSON.stringify(document), { strategy: 'merge' })
    const row = db.prepare('SELECT visibility FROM memories WHERE id = ?').get(id) as {
      visibility: string
    }
    assert.equal(row.visibility, 'shared', 'an old document does not reset it to the default')
  } finally {
    db.close()
  }
})
