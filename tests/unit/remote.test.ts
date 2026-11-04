/**
 * Remote service (Task 16): the `memory` wire namespace that the settings page
 * and the memory browser call.
 *
 * The tests use a real Cordis root context (a `TypertRemoteService` registers
 * itself through the service registry) and a real SQLite database. Every method
 * is called directly, which exercises the same business code the Gateway runs in
 * SRC mode; the wire plumbing itself is the Gateway's concern.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { Config, type PluginConfig } from '../../src/config.ts'
import {
  REMOTE_METHOD_NAMES,
  MemoryRemote,
  createMemoryRemote,
  type RemoteDeps,
} from '../../src/remote.ts'
import { archiveMemory, getMemory, saveMemory, setMemoryVector } from '../../src/store/memories.ts'
import { openDb, resolveDataDir } from '../../src/store/db.ts'
import { recordHit } from '../../src/store/hits.ts'
import { searchFts } from '../../src/store/fts.ts'

interface Fixture {
  dir: string
  db: DatabaseSync
  config: PluginConfig
  remote: MemoryRemote
}

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-remote-'))
  createdDirs.push(dir)
  return dir
}

function makeConfig(dir: string): PluginConfig {
  return Config({ dataDir: dir })
}

function makeFixture(): Fixture {
  const dir = makeDataDir()
  const db = openDb(dir)
  const config = makeConfig(dir)
  const deps: RemoteDeps = {
    db,
    config,
    vaultStatus: () => ({ enabled: true, initialized: false, unlocked: false }),
  }
  const remote = createMemoryRemote(new Context(), deps)
  return { dir, db, config, remote }
}

function seed(fixture: Fixture): { globalId: string; projectId: string; archivedId: string } {
  const globalId = saveMemory(fixture.db, {
    scope: 'global',
    kind: 'fact',
    l0: 'Alpha global fact',
    l1: 'A global fact for the remote tests',
    l2: 'Alpha detail body',
    tags: ['alpha', 'remote'],
    importance: 0.8,
    provenance: { sessionId: 'session-alpha' },
  })
  const projectId = saveMemory(fixture.db, {
    scope: 'project',
    kind: 'decision',
    l0: 'Beta project decision',
    l1: 'A project decision for the remote tests',
    projectKey: '/work/beta',
    tags: ['beta'],
    importance: 0.4,
  })
  const archivedId = saveMemory(fixture.db, {
    scope: 'user',
    kind: 'preference',
    l0: 'Gamma archived preference',
    l1: 'An archived preference for the remote tests',
    tags: ['gamma'],
  })
  archiveMemory(fixture.db, archivedId, Date.now())
  return { globalId, projectId, archivedId }
}

function runCheck(path: string): void {
  execFileSync(process.execPath, ['--check', path], { stdio: 'pipe' })
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

test('the service exposes the memory namespace and every method carries a Remote marker', () => {
  const fixture = makeFixture()
  try {
    assert.equal(fixture.remote.typertRemote.namespace, 'memory')
    assert.equal(fixture.remote.typertRemote.serviceKey, 'memory')

    const markers = remoteMethods(fixture.remote)
    assert.deepEqual(
      markers.map((marker) => marker.method).sort(),
      [...REMOTE_METHOD_NAMES].sort(),
    )
    for (const marker of markers) {
      assert.deepEqual(marker.invocation, { kind: 'direct' })
      assert.equal(marker.mode, undefined)
    }
    for (const name of REMOTE_METHOD_NAMES) {
      assert.equal(typeof (fixture.remote as unknown as Record<string, unknown>)[name], 'function')
    }
  } finally {
    fixture.db.close()
  }
})

test('getSettings returns a public summary without any secret material', async () => {
  const fixture = makeFixture()
  const previous = process.env.BAILIAN
  process.env.BAILIAN = 'sk-test-secret-do-not-leak'
  try {
    const settings = await fixture.remote.getSettings()
    assert.equal(settings.version, '0.1.0')
    assert.equal(settings.paths.dataDir, resolveDataDir(fixture.dir))
    assert.equal(settings.injection.enabled, true)
    assert.equal(typeof settings.retrieval.topK, 'number')
    assert.equal(typeof settings.models.embedding.model, 'string')
    assert.equal(settings.vault.enabled, true)
    assert.equal(settings.vault.unlocked, false)

    const json = JSON.stringify(settings)
    assert.equal(json.includes('sk-test-secret-do-not-leak'), false)
    assert.equal(json.includes('apiKey'), false)
    assert.equal(json.includes('BAILIAN'), false)
    assert.equal(json.includes('baseURL'), false)
    assert.equal(json.includes('baseUrl'), false)
  } finally {
    if (previous === undefined) delete process.env.BAILIAN
    else process.env.BAILIAN = previous
    fixture.db.close()
  }
})

test('setSettings applies whitelisted fields, rejects immutable ones and persists them', async () => {
  const fixture = makeFixture()
  try {
    const result = await fixture.remote.setSettings({
      'injection.enabled': false,
      'retrieval.topK': 7,
      'injection.injectMaxTokens': 999,
      'unknown.field': 1,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.applied.sort(), ['injection.enabled', 'retrieval.topK'])
    assert.deepEqual(result.rejected.sort(), ['injection.injectMaxTokens', 'unknown.field'])
    assert.equal(typeof result.note, 'string')
    assert.ok(result.note.includes('reload'))

    const settings = await fixture.remote.getSettings()
    assert.equal(settings.injection.enabled, false)
    assert.equal(settings.retrieval.topK, 7)

    const stored = fixture.db
      .prepare("SELECT value FROM meta WHERE key = 'settings_overrides'")
      .get() as { value?: string } | undefined
    assert.ok(stored?.value)
    assert.deepEqual(JSON.parse(stored!.value), {
      'injection.enabled': false,
      'retrieval.topK': 7,
    })
    const audit = fixture.db
      .prepare("SELECT COUNT(*) AS total FROM audit_log WHERE action = 'settings.update'")
      .get() as { total: number }
    assert.equal(Number(audit.total), 1)
  } finally {
    fixture.db.close()
  }
})

test('setSettings rejects invalid values without writing them', async () => {
  const fixture = makeFixture()
  try {
    const result = await fixture.remote.setSettings({
      'retrieval.topK': 'many',
      'dream.dailyAt': '25:00',
      'project.enabled': false,
    })
    assert.equal(result.applied.length, 1)
    assert.deepEqual(result.applied, ['project.enabled'])
    assert.deepEqual(result.rejected.sort(), ['dream.dailyAt', 'retrieval.topK'])
    const settings = await fixture.remote.getSettings()
    assert.equal(settings.project.enabled, false)
    assert.equal(settings.dream.dailyAt, '04:00')
  } finally {
    fixture.db.close()
  }
})

test('listMemories pages, clamps the limit, filters and honours an FTS query', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    const page = await fixture.remote.listMemories({})
    assert.equal(page.total, 2)
    assert.equal(page.offset, 0)
    assert.equal(page.limit, 20)
    assert.equal(page.items.length, 2)
    const item = page.items.find((entry) => entry.id === ids.globalId)
    assert.ok(item)
    assert.equal(item!.l0, 'Alpha global fact')
    assert.equal(item!.l1, 'A global fact for the remote tests')
    assert.equal(item!.scope, 'global')
    assert.equal(item!.kind, 'fact')
    assert.equal(item!.tier, 2)
    assert.equal(item!.importance, 0.8)
    assert.equal(item!.status, 'active')
    assert.equal(item!.pinned, false)
    assert.equal(typeof item!.updatedAt, 'number')
    assert.equal(item!.lastHitAt, null)
    assert.equal(item!.hitCount, 0)
    assert.equal(item!.projectKey, null)

    assert.equal((await fixture.remote.listMemories({ status: 'all' })).total, 3)
    assert.equal((await fixture.remote.listMemories({ status: 'archived' })).total, 1)
    assert.equal((await fixture.remote.listMemories({ scope: 'project' })).total, 1)
    assert.equal((await fixture.remote.listMemories({ kind: 'decision' })).total, 1)
    assert.equal((await fixture.remote.listMemories({ project: '/work/beta' })).total, 1)
    assert.equal((await fixture.remote.listMemories({ query: 'Alpha' })).total, 1)
    assert.equal((await fixture.remote.listMemories({ query: 'zzz-no-match' })).total, 0)

    assert.equal((await fixture.remote.listMemories({ limit: 0 })).limit, 1)
    assert.equal((await fixture.remote.listMemories({ limit: 999 })).limit, 100)
    const second = await fixture.remote.listMemories({ limit: 1, offset: 1 })
    assert.equal(second.items.length, 1)
    assert.notEqual(second.items[0]!.id, page.items[0]!.id)
  } finally {
    fixture.db.close()
  }
})

test('listMemories rejects an unknown status, scope, tier, kind or bad input', async () => {
  const fixture = makeFixture()
  try {
    for (const input of [
      { status: 'deleted' },
      { scope: 'session' },
      { tier: 9 },
      { kind: 'whatever' },
      { limit: 'ten' },
    ]) {
      await assert.rejects(
        () => fixture.remote.listMemories(input as never),
        (error: unknown) =>
          error instanceof RemoteError && error.code === 'memory/invalid-input',
      )
    }
    await assert.rejects(
      () => fixture.remote.listMemories(null as never),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    fixture.db.close()
  }
})

test('getMemory returns the full row and recent hits, and reports an unknown id', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    recordHit(fixture.db, ids.globalId, 'tool')
    recordHit(fixture.db, ids.globalId, 'manual')
    const memory = await fixture.remote.getMemory({ id: ids.globalId })
    assert.equal(memory.id, ids.globalId)
    assert.equal(memory.l2, 'Alpha detail body')
    assert.deepEqual(memory.tags, ['alpha', 'remote'])
    assert.deepEqual(memory.provenance, { sessionId: 'session-alpha' })
    assert.equal(memory.embeddingSignature, null)
    assert.equal(memory.hasVector, false)
    assert.equal(typeof memory.createdAt, 'number')
    assert.equal(memory.hitCount, 2)
    assert.equal(memory.recentHits.length, 2)
    assert.deepEqual(
      memory.recentHits.map((hit) => hit.kind).sort(),
      ['manual', 'tool'],
    )

    await assert.rejects(
      () => fixture.remote.getMemory({ id: 'missing-id' }),
      (error: unknown) =>
        error instanceof RemoteError &&
        error.code === 'memory/not-found' &&
        (error.details as { id?: string }).id === 'missing-id',
    )
    await assert.rejects(
      () => fixture.remote.getMemory({ id: '' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    fixture.db.close()
  }
})

test('updateMemory rewrites text and FTS, clears a stale vector and audits', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    setMemoryVector(fixture.db, ids.globalId, Buffer.alloc(8, 1), 'test|model|2')
    const updated = await fixture.remote.updateMemory({
      id: ids.globalId,
      l0: 'Renamed alpha fact',
      l1: 'Rewritten overview',
      l2: '',
      tags: ['renamed'],
      importance: 5,
      kind: 'lesson',
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.id, ids.globalId)
    assert.equal(updated.vectorStale, true)

    const row = getMemory(fixture.db, ids.globalId)
    assert.ok(row)
    assert.equal(row!.l0, 'Renamed alpha fact')
    assert.equal(row!.l1, 'Rewritten overview')
    assert.equal(row!.l2, null, 'an empty l2 clears the body')
    assert.deepEqual(row!.tags, ['renamed'])
    assert.equal(row!.importance, 1)
    assert.equal(row!.kind, 'lesson')
    assert.equal(row!.vector, null)
    assert.equal(row!.embeddingSignature, null)

    assert.equal(searchFts(fixture.db, 'renamed').length, 1)
    assert.equal(searchFts(fixture.db, 'global').length, 0)
    const audit = fixture.db
      .prepare("SELECT COUNT(*) AS total FROM audit_log WHERE action = 'memory.update'")
      .get() as { total: number }
    assert.equal(Number(audit.total), 1)
  } finally {
    fixture.db.close()
  }
})

test('updateMemory rejects empty text, an unknown kind, bad tags and an unknown id', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    const invalid = [
      { id: ids.globalId, l0: '   ' },
      { id: ids.globalId, l1: '' },
      { id: ids.globalId, kind: 'nonsense' },
      { id: ids.globalId, tags: ['ok', ''] },
      { id: ids.globalId, importance: Number.NaN },
    ]
    for (const input of invalid) {
      await assert.rejects(
        () => fixture.remote.updateMemory(input as never),
        (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
      )
    }
    await assert.rejects(
      () => fixture.remote.updateMemory({ id: 'missing-id', l0: 'x' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/not-found',
    )
  } finally {
    fixture.db.close()
  }
})

test('deleteMemory hard-deletes with an audit row and reports an already-gone id', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    const deleted = await fixture.remote.deleteMemory({ id: ids.globalId })
    assert.deepEqual(deleted, { ok: true, deleted: true })
    await assert.rejects(
      () => fixture.remote.getMemory({ id: ids.globalId }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/not-found',
    )
    const audit = fixture.db
      .prepare("SELECT COUNT(*) AS total FROM audit_log WHERE action = 'memory.delete'")
      .get() as { total: number }
    assert.equal(Number(audit.total), 1)
    assert.deepEqual(await fixture.remote.deleteMemory({ id: ids.globalId }), {
      ok: true,
      deleted: false,
    })
  } finally {
    fixture.db.close()
  }
})

test('searchMemories browses without recording hits and returns nothing for an empty query', async () => {
  const fixture = makeFixture()
  try {
    seed(fixture)
    const found = await fixture.remote.searchMemories({ query: 'Alpha' })
    assert.equal(found.total, 1)
    assert.equal(found.items.length, 1)
    assert.equal(found.items[0]!.l0, 'Alpha global fact')
    const hits = fixture.db.prepare('SELECT COUNT(*) AS total FROM memory_hits').get() as {
      total: number
    }
    assert.equal(Number(hits.total), 0)
    const counters = fixture.db
      .prepare('SELECT hit_count FROM memories WHERE l0 = ?')
      .get('Alpha global fact') as { hit_count: number }
    assert.equal(Number(counters.hit_count), 0)

    assert.deepEqual(await fixture.remote.searchMemories({ query: '   ' }), {
      items: [],
      total: 0,
    })
    assert.equal((await fixture.remote.searchMemories({ query: 'Alpha', limit: 0 })).total, 1)
  } finally {
    fixture.db.close()
  }
})

test('stats reports store, vault and dream aggregates', async () => {
  const fixture = makeFixture()
  try {
    seed(fixture)
    const before = await fixture.remote.stats()
    assert.equal(before.total, 3)
    assert.equal(before.byTier[1], 0)
    assert.equal(before.byTier[2], 3)
    assert.equal(before.byScope.global, 1)
    assert.equal(before.byScope.user, 1)
    assert.equal(before.byScope.project, 1)
    assert.equal(before.byStatus.active, 2)
    assert.equal(before.byStatus.archived, 1)
    assert.equal(before.byKind.fact, 1)
    assert.equal(before.byKind.decision, 1)
    assert.equal(before.byKind.preference, 1)
    assert.equal(before.pinned, 0)
    assert.ok(before.dbBytes > 0)
    assert.equal(before.vaultEntries, 0)
    assert.equal(before.lastDream, null)

    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(1000, 2000, 'manual', '{}')
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, errors) VALUES (?, ?, ?, ?)')
      .run(3000, 4000, 'idle', '{"message":"boom"}')
    const after = await fixture.remote.stats()
    assert.deepEqual(after.lastDream, { at: 3000, trigger: 'idle', ok: false })
  } finally {
    fixture.db.close()
  }
})

test('client halves parse, locale copy is complete and the manifest exports the UI', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const files = [
    'client/index.js',
    'client/client.pages.js',
    'client/pages/shared.js',
    'client/pages/settings.js',
    'client/pages/memories.js',
  ]
  for (const relative of files) runCheck(join(root, ...relative.split('/')))

  // The generated chunk must stay in sync with the authored pages and locale JSON.
  execFileSync(process.execPath, [join(root, 'client', 'build-pages.mjs'), '--check'], {
    stdio: 'pipe',
  })

  for (const language of ['en', 'zh']) {
    const document = JSON.parse(
      readFileSync(join(root, 'client', 'locale', `${language}.json`), 'utf8'),
    ) as { meta?: { title?: unknown; description?: unknown }; memory?: Record<string, unknown> }
    assert.equal(typeof document.meta?.title, 'string')
    assert.equal(typeof document.meta?.description, 'string')
    assert.ok(document.memory !== undefined && Object.keys(document.memory).length > 0)
    for (const key of [
      'title',
      'settingsTitle',
      'memoriesTitle',
      'search',
      'save',
      'delete',
      'cancel',
      'confirmDelete',
      'vaultLocked',
    ]) {
      assert.equal(typeof document.memory?.[key], 'string', `${language} memory.${key}`)
    }
  }

  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    exports: Record<string, unknown>
    files: string[]
    dsh: { client?: { platform?: string; inject?: string[] } }
    peerDependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  assert.equal(manifest.exports['./client'], './client/index.js')
  assert.equal(manifest.exports['./locale/*.json'], './client/locale/*.json')
  assert.ok(manifest.files.includes('client'))
  assert.ok(manifest.files.includes('locale'))
  assert.equal(manifest.dsh.client?.platform, 'web')
  for (const dependency of [
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-layout',
  ]) {
    assert.ok(manifest.dsh.client?.inject?.includes(dependency), dependency)
  }
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-typert-protocol'], '0.2.1-rc.5')
  assert.equal(manifest.devDependencies['@deepseek-ai/dsh-typert-protocol'], '0.2.1-rc.5')
})

/** Captured `__ModuleLoader__.load` registration of one client script. */
interface LoadedClientModule {
  id: string
  chunk?: string
  factory(require: unknown): unknown
}

/** One slot registration made by the client entry. */
interface SlotRegistration {
  name: string
  options: Record<string, unknown>
  component: unknown
}

test('client entry mounts the memory contribution and registers its UI surfaces', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const reactStub = { createElement: () => null }
  const registrations: SlotRegistration[] = []
  let loaded: LoadedClientModule | undefined
  let localeNamespace: string | undefined
  let localeDictionary: Record<string, Record<string, unknown>> | undefined
  let mounted: { package?: string; descriptors?: Array<Record<string, any>> } | undefined
  let boundNamespace: string | undefined

  const windowObject = {
    __ModuleLoader__: {
      load(registration: LoadedClientModule) {
        loaded = registration
      },
    },
  }
  /** Latest registration; a function expression keeps TypeScript from narrowing it to `never`. */
  const lastLoaded = (): LoadedClientModule => {
    if (loaded === undefined) throw new Error('no client registration was captured')
    return loaded
  }
  ;(globalThis as unknown as Record<string, unknown>).window = windowObject
  try {
    const chunkUrl = pathToFileURL(join(root, 'client', 'client.pages.js'))
    await import(`${chunkUrl.href}?probe=${Date.now()}`)
    const chunkRegistration = lastLoaded()
    assert.equal(chunkRegistration.chunk, 'client.pages.js')
    const pages = chunkRegistration.factory((specifier: unknown) => {
      if (specifier === 'react') return reactStub
      throw new Error(`unexpected chunk require ${String(specifier)}`)
    }) as {
      shared: { callRemote: unknown; useRemoteCall: unknown }
      settings: { SettingsPage: unknown }
      memories: { MemoriesPage: unknown }
      locale: Record<string, Record<string, unknown>>
    }
    assert.equal(typeof pages.settings.SettingsPage, 'function')
    assert.equal(typeof pages.memories.MemoriesPage, 'function')
    assert.equal(pages.locale.en.title, 'Memory')
    assert.equal(pages.locale.zh.title, '记忆')

    loaded = undefined
    const entryUrl = pathToFileURL(join(root, 'client', 'index.js'))
    await import(`${entryUrl.href}?probe=${Date.now()}`)
    const entryRegistration = lastLoaded()
    assert.equal(entryRegistration.id, 'dsh-memory-pro')
    const requireWithAsync = Object.assign(
      (specifier: unknown) => {
        if (specifier === 'react') return reactStub
        throw new Error(`unexpected entry require ${String(specifier)}`)
      },
      {
        async: async (specifier: string) => {
          assert.equal(specifier, './client.pages.js')
          return pages
        },
      },
    )
    const plugin = entryRegistration.factory(requireWithAsync) as {
      inject: string[]
      apply(ctx: unknown): Promise<void>
    }
    assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote'])

    const ctx = {
      locale: {
        register(namespace: string, dictionary: Record<string, Record<string, unknown>>) {
          localeNamespace = namespace
          localeDictionary = dictionary
          return () => {}
        },
        bind(namespace: string) {
          boundNamespace = namespace
          return (key: string) => key
        },
      },
      remote: {
        async $mount(contribution: { package?: string; descriptors?: Array<Record<string, any>> }) {
          mounted = contribution
          return async () => {}
        },
      },
      slots: {
        inject(_name: string, callback: () => unknown) {
          return callback()
        },
        register(options: Record<string, unknown>, component: unknown) {
          registrations.push({ name: String(options.name), options, component })
          return () => {}
        },
      },
      effect(callback: () => unknown) {
        const cleanup = callback()
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
    }
    await plugin.apply(ctx)

    assert.equal(localeNamespace, 'memory')
    assert.equal(boundNamespace, 'memory')
    assert.equal(localeDictionary!.en.title, 'Memory')

    const byName = new Map(registrations.map((registration) => [registration.name, registration]))
    assert.deepEqual([...byName.keys()].sort(), ['main', 'settings.section', 'sidebar.panellist'])
    const settings = byName.get('settings.section')!
    assert.equal(settings.options.id, 'memory')
    assert.equal(settings.options.locale, 'memory')
    assert.equal((settings.options.label as () => string)(), 'settingsTitle')
    assert.equal(settings.component, pages.settings.SettingsPage)
    const panel = byName.get('main')!
    assert.equal(panel.options.key, 'memory')
    assert.equal(panel.component, pages.memories.MemoriesPage)
    const sidebar = byName.get('sidebar.panellist')!
    assert.equal(sidebar.options.id, 'memory')
    assert.equal((sidebar.options.label as () => string)(), 'title')
    assert.equal(typeof sidebar.component, 'function')

    assert.ok(mounted, 'the memory namespace is mounted')
    assert.equal(mounted!.package, 'dsh-memory-pro')
    const descriptors = mounted!.descriptors!
    assert.deepEqual(
      descriptors.map((descriptor) => descriptor.method).sort(),
      [...REMOTE_METHOD_NAMES].sort(),
    )
    for (const descriptor of descriptors) {
      assert.equal(descriptor.namespace, 'memory')
      assert.deepEqual(descriptor.invocation, { kind: 'direct' })
      assert.deepEqual(descriptor.cancellation, { parameter: 'signal' })
      assert.equal(descriptor.result.mode, 'strict')
      for (const parameter of descriptor.parameters) {
        assert.equal(parameter.codec.mode, 'strict', `${descriptor.method}.${parameter.wire}`)
        assert.equal(parameter.wire, parameter.name)
      }
    }
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).window
  }
})
