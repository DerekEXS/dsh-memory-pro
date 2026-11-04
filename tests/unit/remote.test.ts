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
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import * as cordis from '@deepseek-ai/cordis'
import { RemoteError, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import * as zod from 'zod'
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
    // The Host returns a stable code, never English UI copy.
    assert.deepEqual(result.note, { code: 'save-reloads' })
    assert.equal(JSON.stringify(result).includes('take effect'), false)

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
    assert.deepEqual(item!.tags, ['alpha', 'remote'])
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
    // `tags` matches any requested tag against the stored JSON array.
    assert.equal((await fixture.remote.listMemories({ tags: ['remote'] })).total, 1)
    assert.equal((await fixture.remote.listMemories({ tags: ['alpha', 'gamma'] })).total, 1)
    assert.equal(
      (await fixture.remote.listMemories({ tags: ['alpha', 'gamma'], status: 'all' })).total,
      2,
    )
    assert.equal((await fixture.remote.listMemories({ tags: ['absent'] })).total, 0)
    assert.equal((await fixture.remote.listMemories({ tags: [] })).total, 2)
    assert.equal((await fixture.remote.listMemories({ tags: ['alpha'], query: 'Alpha' })).total, 1)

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
      { tags: 'alpha' },
      { tags: ['ok', ''] },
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
      .prepare("SELECT detail FROM audit_log WHERE action = 'memory.update'")
      .get() as { detail: string }
    const detail = JSON.parse(audit.detail) as { fields: string[]; vectorStale: boolean }
    assert.deepEqual(detail.fields.sort(), ['importance', 'kind', 'l0', 'l1', 'l2', 'tags'])
    assert.equal(detail.vectorStale, true)
  } finally {
    fixture.db.close()
  }
})

test('updateMemory audits an importance-only edit and keeps a healthy vector', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    setMemoryVector(fixture.db, ids.globalId, Buffer.alloc(8, 1), 'test|model|2')
    const updated = await fixture.remote.updateMemory({ id: ids.globalId, importance: 0.2 })
    assert.equal(updated.vectorStale, false)
    const row = getMemory(fixture.db, ids.globalId)
    assert.equal(row!.importance, 0.2)
    assert.deepEqual(Array.from(row!.vector ?? []), Array.from(Buffer.alloc(8, 1)))
    const audit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'memory.update'")
      .get() as { detail: string }
    const detail = JSON.parse(audit.detail) as { fields: string[]; vectorStale: boolean }
    assert.deepEqual(detail.fields, ['importance'])
    assert.equal(detail.vectorStale, false)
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

test('deleteMemory hard-deletes the memory, its hits and links, and audits it', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    recordHit(fixture.db, ids.globalId, 'tool')
    recordHit(fixture.db, ids.globalId, 'manual')
    fixture.db
      .prepare('INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)')
      .run(ids.globalId, ids.projectId, 'related', Date.now())
    fixture.db
      .prepare('INSERT INTO memory_links (from_id, to_id, rel, created_at) VALUES (?, ?, ?, ?)')
      .run(ids.projectId, ids.globalId, 'related', Date.now())

    const deleted = await fixture.remote.deleteMemory({ id: ids.globalId })
    assert.deepEqual(deleted, { ok: true, deleted: true })
    await assert.rejects(
      () => fixture.remote.getMemory({ id: ids.globalId }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/not-found',
    )
    const hits = fixture.db
      .prepare('SELECT COUNT(*) AS total FROM memory_hits WHERE memory_id = ?')
      .get(ids.globalId) as { total: number }
    assert.equal(Number(hits.total), 0)
    const links = fixture.db
      .prepare('SELECT COUNT(*) AS total FROM memory_links WHERE from_id = ? OR to_id = ?')
      .get(ids.globalId, ids.globalId) as { total: number }
    assert.equal(Number(links.total), 0)
    const audit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'memory.delete'")
      .get() as { detail: string }
    assert.deepEqual(JSON.parse(audit.detail), { hits: 2, links: 2 })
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
    // `total` counts every match, not just the rows the page returns.
    saveMemory(fixture.db, {
      scope: 'global',
      kind: 'fact',
      l0: 'Alpha second fact',
      l1: 'Another alpha match for the count test',
    })
    const capped = await fixture.remote.searchMemories({ query: 'Alpha', limit: 1 })
    assert.equal(capped.items.length, 1)
    assert.equal(capped.total, 2)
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

  // Client copy contract: no literal colors (the host theme owns them), the
  // main panel reserves the desktop caption-bar clearance, table rows are
  // keyboard-activatable, and the save note is localized on the client while
  // the Host only returns its code.
  for (const page of ['shared', 'settings', 'memories']) {
    const source = readFileSync(join(root, 'client', 'pages', `${page}.js`), 'utf8')
    assert.equal(
      /rgba?\(|Canvas|#[0-9a-fA-F]{3,8}\b/.test(source),
      false,
      `${page}.js must not contain literal colors`,
    )
  }
  const sharedSource = readFileSync(join(root, 'client', 'pages', 'shared.js'), 'utf8')
  assert.ok(sharedSource.includes('--dsh-frame-top-clearance'))
  assert.ok(sharedSource.includes('tabIndex'))
  // Source-level guard only: both activation keys must appear. The real
  // behavior (Enter/Space activate, other keys do not) is exercised against
  // the loaded page chunk below, so a reformulated condition (for example the
  // `event.key !== 'Enter' && event.key !== ' '` guard) cannot fail a working
  // handler and a missing key cannot pass.
  assert.ok(sharedSource.includes("'Enter'"))
  assert.ok(sharedSource.includes("' '"))
  const settingsSource = readFileSync(join(root, 'client', 'pages', 'settings.js'), 'utf8')
  assert.equal(settingsSource.includes('saveResult.note'), false)
  assert.ok(settingsSource.includes("t('saveNote')"))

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
      'saveNote',
      'memoryDeleted',
      'colTags',
      'colHits',
      'filterTags',
      'filterProject',
      'categoryLabel',
      'confidenceLabel',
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
  // `files` must only name paths that exist in the package; the locale copy
  // lives under client/locale and is already covered by the `client` entry.
  assert.equal(manifest.files.includes('locale'), false)
  assert.equal(manifest.dsh.client?.platform, 'web')
  assert.ok(
    manifest.dsh.client?.inject?.includes('@deepseek-ai/dsh-api-remotes'),
    'the remote API assembly is a client dependency',
  )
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

/** Binary module shape exported by a DSH client browser bundle. */
interface BrowserBundleModule {
  inject?: string[]
  apply(ctx: Context): unknown
}

/**
 * Evaluate one installed DSH client browser bundle and materialize its module.
 *
 * The bundles are written for the DSH browser loader: a script registers a
 * `{ id, factory }` record on `window.__ModuleLoader__`, and the factory
 * `require`s platform modules. Passing a minimal `window` through `new Function`
 * keeps the bundle out of the global scope while still running the exact
 * validation/mount code the browser runs.
 *
 * @param packageName Installed `@deepseek-ai` package that owns the bundle.
 * @param modules Factory-level module table (platform seeds such as Zod).
 * @returns The bundle's exported module.
 */
function loadBrowserBundle(
  packageName: string,
  modules: Readonly<Record<string, unknown>>,
): BrowserBundleModule {
  const localRequire = createRequire(import.meta.url)
  const manifestPath = localRequire.resolve(`${packageName}/package.json`)
  const bundlePath = join(dirname(manifestPath), 'lib', 'client.browser.js')
  const source = readFileSync(bundlePath, 'utf8')
  const holder: {
    registration?: { id?: string; factory?: (require: (specifier: string) => unknown) => unknown }
  } = {}
  new Function('window', source)({
    __ModuleLoader__: {
      load(value: typeof holder.registration) {
        holder.registration = value
      },
    },
  })
  const registration = holder.registration
  if (registration === undefined || typeof registration.factory !== 'function') {
    throw new Error(`${packageName}: client browser bundle did not register`)
  }
  return registration.factory((specifier: string) => {
    if (specifier === '@deepseek-ai/cordis') return cordis
    if (Object.hasOwn(modules, specifier)) return modules[specifier]
    throw new Error(`${packageName}: unexpected platform module ${specifier}`)
  }) as BrowserBundleModule
}

/** A descriptor shaped like one contribution entry. */
function probeDescriptor(resultCodec: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'contract-probe#probe/get',
    service: 'probe',
    namespace: 'probe',
    method: 'get',
    invocation: { kind: 'direct' },
    parameters: [],
    cancellation: { parameter: 'signal' },
    result: resultCodec,
  }
}

test('client entry mounts the memory contribution and registers its UI surfaces', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const reactStub = { createElement: () => null }
  const registrations: SlotRegistration[] = []
  let loaded: LoadedClientModule | undefined
  let localeNamespace: string | undefined
  let localeDictionary: Record<string, Record<string, unknown>> | undefined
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
      shared: { callRemote: unknown; useRemoteCall: unknown; clampOffset(total: number, limit: number, offset: number): number }
      settings: { SettingsPage: unknown }
      memories: { MemoriesPage: unknown }
      locale: Record<string, Record<string, unknown>>
    }
    assert.equal(typeof pages.settings.SettingsPage, 'function')
    assert.equal(typeof pages.memories.MemoriesPage, 'function')
    assert.equal(pages.locale.en.title, 'Memory')
    assert.equal(pages.locale.zh.title, '记忆')
    // Deleting the only row of the last page must fall back to a real page.
    assert.equal(pages.shared.clampOffset(0, 20, 40), 0)
    assert.equal(pages.shared.clampOffset(1, 20, 20), 0)
    assert.equal(pages.shared.clampOffset(21, 20, 40), 20)
    assert.equal(pages.shared.clampOffset(40, 20, 20), 20)
    assert.equal(pages.shared.clampOffset(41, 20, 20), 20)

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

    // Run the real Client Remote stack: the installed Typert registry and API
    // Gateway browser bundles, one stub carrier connection, and stub slot/locale
    // services. This executes the exact `$mount` → registry validation →
    // namespace install → dispatch path the browser uses, so a codec the
    // registry rejects fails this test instead of only the UI.
    const registry = loadBrowserBundle('@deepseek-ai/dsh-typert-registry', { zod })
    const gateway = loadBrowserBundle('@deepseek-ai/dsh-api-gateway', {})
    const calls: Array<{ path: string; endpoint: string; payload: unknown }> = []
    const connection = {
      interactions: 'none',
      isLoopback: true,
      rpc: {
        // A defined in-process opener keeps the mux from constructing a
        // WebSocket; unary methods only use `call`.
        open: () => {
          throw new Error('the contract test does not open streams')
        },
        async call(path: string, endpoint: string, payload: unknown) {
          calls.push({ path, endpoint, payload })
          return { ok: true, value: { endpoint } }
        },
      },
      generation: { getSnapshot: () => undefined },
      start: () => ({ stop() {} }),
      openWebSocket: () => {
        throw new Error('the contract test does not open a WebSocket')
      },
    }
    const ctx = new Context()
    ctx.provide('connection', connection)
    ctx.provide('slots', {
      inject(_name: string, callback: () => unknown) {
        return callback()
      },
      register(options: Record<string, unknown>, component: unknown) {
        registrations.push({ name: String(options.name), options, component })
        return () => {}
      },
    })
    ctx.provide('locale', {
      register(namespace: string, dictionary: Record<string, Record<string, unknown>>) {
        localeNamespace = namespace
        localeDictionary = dictionary
        return () => {}
      },
      bind(namespace: string) {
        boundNamespace = namespace
        return (key: string) => key
      },
    })

    const registryFiber = ctx.plugin({ inject: registry.inject ?? [], apply: registry.apply })
    await registryFiber
    const gatewayFiber = ctx.plugin({ inject: gateway.inject ?? [], apply: gateway.apply })
    await gatewayFiber
    const entryFiber = ctx.plugin({
      inject: plugin.inject,
      apply: (context) => plugin.apply(context),
    })
    await entryFiber

    const remote = (ctx as unknown as {
      remote: { memory?: Record<string, (...args: unknown[]) => Promise<unknown>> }
    }).remote
    const mountDeadline = Date.now() + 3000
    while (remote.memory === undefined && Date.now() < mountDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(remote.memory, 'the real client gateway $mount installed ctx.remote.memory')
    for (const name of REMOTE_METHOD_NAMES) {
      assert.equal(typeof remote.memory![name], 'function', `memory.${name}`)
    }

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

    // The real registry accepted and stored the contribution: its descriptors
    // show the shape it validated, including every codec `create()` factory.
    const typert = (ctx as unknown as {
      typert: {
        remotes: {
          list(): Array<Record<string, any>>
          register(contribution: Record<string, unknown>): unknown
        }
      }
    }).typert
    const descriptors = typert.remotes
      .list()
      .filter((descriptor) => descriptor.namespace === 'memory')
    assert.deepEqual(
      descriptors.map((descriptor) => descriptor.method).sort(),
      [...REMOTE_METHOD_NAMES].sort(),
    )
    const assertStrictCodec = (codec: Record<string, any>, subject: string): void => {
      assert.equal(codec.mode, 'strict', subject)
      assert.equal(typeof codec.typeSymbol, 'string', subject)
      assert.equal(typeof codec.create, 'function', `${subject} has create()`)
      const schema = codec.create()
      assert.equal(typeof schema.parse, 'function', `${subject} create().parse`)
      assert.equal(schema.parse('probe'), 'probe')
    }
    for (const descriptor of descriptors) {
      assert.equal(descriptor.service, 'memory')
      assert.deepEqual(descriptor.invocation, { kind: 'direct' })
      assert.deepEqual(descriptor.cancellation, { parameter: 'signal' })
      assertStrictCodec(descriptor.result, `${descriptor.method}.result`)
      for (const parameter of descriptor.parameters) {
        assert.equal(parameter.wire, parameter.name)
        assertStrictCodec(parameter.codec, `${descriptor.method}.${parameter.name}`)
      }
    }

    // Prove the validation is real: the loaded registry bundle rejects a strict
    // codec without a create() factory (the round-1 Critical finding).
    assert.throws(
      () =>
        typert.remotes.register({
          package: 'contract-probe',
          descriptors: [
            probeDescriptor({
              mode: 'strict',
              typeSymbol: 'contract-probe#probe/get:result',
            }),
          ],
        }),
      /strict codec has no create\(\) factory/,
    )

    // Dispatch through the installed namespace: the gateway builds
    // `{ args: {...} }` from the descriptor parameters.
    assert.deepEqual(await remote.memory!.getSettings(), {
      ok: true,
      value: { endpoint: 'memory/getSettings' },
    })
    await remote.memory!.listMemories({ status: 'all', tags: ['alpha'] })
    // The gateway builds null-prototype argument records; serialize them so the
    // assertion compares the wire payload, not object prototypes.
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      path: '/api',
      endpoint: 'memory/getSettings',
      payload: { args: {} },
    })
    assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), {
      path: '/api',
      endpoint: 'memory/listMemories',
      payload: { args: { input: { status: 'all', tags: ['alpha'] } } },
    })

    await entryFiber.dispose()
    await gatewayFiber.dispose()
    await registryFiber.dispose()
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).window
  }
})

/** Minimal React element recorded by the stub `createElement` below. */
interface RecordedElement {
  type: unknown
  props: Record<string, any>
  children: unknown[]
}

/**
 * Table rows must stay reachable without a mouse.
 *
 * `DataTable` is behavior, not markup: this loads the generated page chunk with
 * a recording `createElement`, builds a real table and fires the row handlers.
 * Enter and Space activate the row (and prevent the page scroll a bare Space
 * would cause), other keys leave it alone, and a table without `onRowClick`
 * keeps its rows out of the tab order. This replaces the earlier check that
 * matched one exact source expression: a working handler written as a negation
 * is accepted, a handler that drops a key is not.
 */
test('shared table rows activate from the keyboard with Enter and Space', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const registrations: LoadedClientModule[] = []
  ;(globalThis as unknown as Record<string, unknown>).window = {
    __ModuleLoader__: {
      load(registration: LoadedClientModule) {
        registrations.push(registration)
      },
    },
  }
  try {
    const chunkUrl = pathToFileURL(join(root, 'client', 'client.pages.js'))
    await import(`${chunkUrl.href}?probe=table-${Date.now()}`)
    const registration = registrations[0]
    if (registration === undefined) throw new Error('no chunk registration was captured')
    const createElement = (
      type: unknown,
      props: Record<string, any> | null,
      ...children: unknown[]
    ): RecordedElement => ({ type, props: props ?? {}, children })
    const pages = registration.factory((specifier: unknown) => {
      if (specifier === 'react') return { createElement }
      throw new Error(`unexpected chunk require ${String(specifier)}`)
    }) as { shared: { DataTable(props: Record<string, unknown>): RecordedElement } }

    const activated: string[] = []
    let prevented = 0
    const table = pages.shared.DataTable({
      columns: [{ key: 'l0', label: 'Summary' }],
      rows: [
        { id: 'row-a', l0: 'Alpha' },
        { id: 'row-b', l0: 'Beta' },
      ],
      rowKey: (row: { id: string }) => row.id,
      onRowClick: (row: { id: string }) => activated.push(row.id),
    })
    const tableElement = table.children[0] as RecordedElement
    const body = tableElement.children[1] as RecordedElement
    const rows = body.children[0] as RecordedElement[]
    assert.equal(rows.length, 2)
    const firstRow = rows[0]
    assert.equal(firstRow.props.tabIndex, 0)
    assert.equal(typeof firstRow.props.onKeyDown, 'function')

    const press = (key: string): void => {
      firstRow.props.onKeyDown({ key, preventDefault: () => (prevented += 1) })
    }
    press('Enter')
    press(' ')
    // Neither key-less navigation nor a bare letter activates the row.
    press('Tab')
    press('a')
    assert.deepEqual(activated, ['row-a', 'row-a'])
    assert.equal(prevented, 2)
    // The row click target and the keyboard target are the same row.
    firstRow.props.onClick()
    assert.deepEqual(activated, ['row-a', 'row-a', 'row-a'])

    // No `onRowClick` means a plain, non-focusable data row.
    const inert = pages.shared.DataTable({
      columns: [],
      rows: [{ id: 'row-c' }],
      rowKey: (row: { id: string }) => row.id,
    })
    const inertBody = (inert.children[0] as RecordedElement).children[1] as RecordedElement
    const inertRow = (inertBody.children[0] as RecordedElement[])[0]
    assert.equal(inertRow.props.tabIndex, undefined)
    assert.equal(inertRow.props.onKeyDown, undefined)
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).window
  }
})
