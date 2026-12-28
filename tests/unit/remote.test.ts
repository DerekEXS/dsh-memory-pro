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
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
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
import type { DreamStats } from '../../src/dream/mechanical.ts'
import { apply } from '../../src/index.ts'
import { exportJson } from '../../src/export.ts'
import {
  buildMemoryProvenance,
  createDecisionEvidenceIds,
  hashMemorySummary,
} from '../../src/model/evidence.ts'
import {
  MUTABLE_SETTINGS_PATHS,
  REMOTE_METHOD_NAMES,
  MemoryRemote,
  applySettingsOverrides,
  createMemoryRemote,
  markRemoteMethods,
  type DreamSchedulerLike,
  type RemoteDeps,
  type SettingsOverrides,
  type VaultSession,
} from '../../src/remote.ts'
import { recordAudit } from '../../src/store/audit.ts'
import { archiveMemory, getMemory, saveMemory, setMemoryVector } from '../../src/store/memories.ts'
import { openDb, resolveDataDir } from '../../src/store/db.ts'
import { recordHit } from '../../src/store/hits.ts'
import { searchFts } from '../../src/store/fts.ts'
import { VaultError, type VaultErrorCode } from '../../src/vault/keyguard.ts'
import type { VaultRuntime } from '../../src/vault/use.ts'

interface Fixture {
  dir: string
  db: DatabaseSync
  config: PluginConfig
  remote: MemoryRemote
  session: FakeVaultSession
}

/** Optional shape overrides of one fixture. */
interface FixtureOptions {
  /** Configuration override; the default is `Config({ dataDir: dir })`. */
  config?: PluginConfig
  /** Override of the data directory (used to prebuild a matching config). */
  dir?: string
  /** Injected vault session; the default is a fresh fake script. */
  session?: VaultSession
  /** Injected dream scheduler; omitted means "no scheduler mounted". */
  scheduler?: DreamSchedulerLike
  /** Fake vault convenience: `unlocked`. */
  unlocked?: boolean
  /** Fake vault convenience: `initialized`. */
  initialized?: boolean
  /** Lifecycle state used to exercise the shared Remote entry guard. */
  isStopping?: () => boolean
  /** Activity hooks used to verify the shared unload counter contract. */
  onCallStart?: () => void
  onCallEnd?: () => void
}

/** Options of the scripted vault session test double. */
interface FakeVaultOptions {
  enabled?: boolean
  initialized?: boolean
  unlocked?: boolean
  protectorKind?: 'dpapi' | 'passphrase' | 'memory'
  passphrase?: string
  /** Failure thrown by `initialize`. */
  initializeError?: VaultErrorCode
  /** Failure thrown by `unlock`. */
  unlockError?: VaultErrorCode
}

/** The fake session plus the call counters an assertion may read. */
interface FakeVaultSession extends VaultSession {
  readonly initializeCalls: number
  readonly unlockCalls: number
  readonly lockCalls: number
}

const FAKE_PASSPHRASE = 'correct horse battery staple'

/**
 * Scripted vault session: seals by prefixing the secret inside the ciphertext
 * bytes (no crypto is needed to test the Remote/UI contract) and reports
 * controllable status and failure codes.
 */
function makeFakeVaultSession(options: FakeVaultOptions = {}): FakeVaultSession {
  const enabled = options.enabled ?? true
  const protectorKind = options.protectorKind ?? 'passphrase'
  const passphrase = options.passphrase ?? FAKE_PASSPHRASE
  let initialized = options.initialized ?? false
  let unlocked = options.unlocked ?? false
  const counters = { initialize: 0, unlock: 0, lock: 0 }
  const stop = (code: VaultErrorCode): never => {
    throw new VaultError(code)
  }
  return {
    get initializeCalls() {
      return counters.initialize
    },
    get unlockCalls() {
      return counters.unlock
    },
    get lockCalls() {
      return counters.lock
    },
    status: () => ({
      enabled,
      initialized,
      unlocked,
      ...(enabled ? { protectorKind } : {}),
    }),
    isUnlocked: () => unlocked,
    async initialize(value: string): Promise<void> {
      counters.initialize += 1
      if (options.initializeError !== undefined) stop(options.initializeError)
      if (value !== passphrase) stop('wrong-passphrase')
      initialized = true
      unlocked = true
    },
    async unlock(value: string): Promise<void> {
      counters.unlock += 1
      if (options.unlockError !== undefined) stop(options.unlockError)
      if (value !== passphrase) stop('wrong-passphrase')
      initialized = true
      unlocked = true
    },
    lock(): void {
      counters.lock += 1
      unlocked = false
    },
    sealEntry(secret: string, _aad: Buffer) {
      if (!unlocked) stop('locked')
      return {
        ciphertext: Buffer.from(`sealed:${secret}`, 'utf8'),
        nonce: randomBytes(12),
        tag: randomBytes(16),
      }
    },
    openEntry(blob: { ciphertext: Buffer; nonce: Buffer; tag: Buffer }, _aad: Buffer): string {
      if (!unlocked) stop('locked')
      const text = Buffer.from(blob.ciphertext).toString('utf8')
      if (!text.startsWith('sealed:')) stop('locked')
      return text.slice('sealed:'.length)
    },
    fingerprint(secret: string): string {
      return createHash('sha256').update(secret).digest('hex')
    },
  }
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

function makeFixture(options: FixtureOptions = {}): Fixture {
  const dir = options.dir ?? makeDataDir()
  const db = openDb(dir)
  const config = options.config ?? makeConfig(dir)
  const session = (options.session ??
    makeFakeVaultSession({
      unlocked: options.unlocked ?? false,
      initialized: options.initialized ?? false,
    })) as FakeVaultSession
  const deps: RemoteDeps = {
    db,
    config,
    vaultStatus: () => session.status(),
    vaultSession: session,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    ...(options.isStopping === undefined ? {} : { isStopping: options.isStopping }),
    ...(options.onCallStart === undefined ? {} : { onCallStart: options.onCallStart }),
    ...(options.onCallEnd === undefined ? {} : { onCallEnd: options.onCallEnd }),
  }
  const remote = createMemoryRemote(new Context(), deps)
  return { dir, db, config, remote, session }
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
    projectKey: 'c:/work/beta',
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

test('every Remote method refuses new work once plugin stopping begins', async () => {
  let stopping = false
  const fixture = makeFixture({ isStopping: () => stopping })
  try {
    await fixture.remote.stats()
    stopping = true
    const methods = fixture.remote as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    for (const name of REMOTE_METHOD_NAMES) {
      await assert.rejects(
        () => methods[name]!(),
        (error: unknown) => error instanceof RemoteError && error.code === 'memory/stopped',
        name,
      )
    }
    assert.equal(fixture.db.prepare('SELECT COUNT(*) AS total FROM memories').get()?.total, 0)
  } finally {
    fixture.db.close()
  }
})

test('Remote activity hooks balance successful and failed calls', async () => {
  const counts = { started: 0, ended: 0, active: 0, peak: 0 }
  let stopping = false
  const fixture = makeFixture({
    isStopping: () => stopping,
    onCallStart: () => {
      counts.started += 1
      counts.active += 1
      counts.peak = Math.max(counts.peak, counts.active)
    },
    onCallEnd: () => {
      counts.ended += 1
      counts.active -= 1
    },
  })
  try {
    await fixture.remote.stats()
    assert.deepEqual(counts, { started: 1, ended: 1, active: 0, peak: 1 })
    await assert.rejects(
      () => fixture.remote.getMemory({ id: 'missing-id' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/not-found',
    )
    assert.deepEqual(counts, { started: 2, ended: 2, active: 0, peak: 1 })
    stopping = true
    await assert.rejects(
      () => fixture.remote.stats(),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/stopped',
    )
    assert.deepEqual(counts, { started: 2, ended: 2, active: 0, peak: 1 })
  } finally {
    fixture.db.close()
  }
})

test('markRemoteMethods keeps guard-only callbacks compatible', async () => {
  let guarded = 0
  const prototype = {
    async work(fail: boolean): Promise<number> {
      if (fail) throw new Error('work failed')
      return 42
    },
  }
  markRemoteMethods(prototype, ['work'], () => {
    guarded += 1
  })
  const instance = Object.create(prototype) as typeof prototype
  assert.equal(await instance.work(false), 42)
  await assert.rejects(() => instance.work(true), /work failed/)
  assert.equal(guarded, 2)
})

test('the guard wrapper keeps the identifier parameter list the Gateway reflects', async () => {
  const prototype = {
    async work(input: unknown, signal?: AbortSignal): Promise<unknown> {
      return { input, signal }
    },
  }
  markRemoteMethods(prototype, ['work'], () => {})
  // The Gateway's SRC mode reads wire argument names out of the function source
  // and rejects destructuring, defaults and rest parameters. A `(...args)`
  // wrapper makes every marked method uninvokable, so the parameter list must
  // survive the guard.
  const source = Function.prototype.toString.call(prototype.work)
  const open = source.indexOf('(')
  const close = source.indexOf(')', open + 1)
  const names = source.slice(open + 1, close).split(',').map((part) => part.trim()).filter(Boolean)
  assert.deepEqual(names, ['input', 'signal'])
  const instance = Object.create(prototype) as typeof prototype
  const result = await instance.work(7, undefined)
  assert.deepEqual(result, { input: 7, signal: undefined })
})

test('getSettings returns a public summary without any secret material', async () => {
  const fixture = makeFixture()
  const previous = process.env.BAILIAN
  process.env.BAILIAN = 'sk-test-secret-do-not-leak'
  try {
    const settings = await fixture.remote.getSettings()
    // Read the version instead of pinning it: a literal here turns every release into a test
    // edit, and the invariant worth asserting is that the reported version is the installed one.
    const manifest = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'),
    ) as { version: string }
    assert.equal(settings.version, manifest.version)
    assert.equal(settings.paths.dataDir, resolveDataDir(fixture.dir))
    assert.equal(settings.injection.enabled, true)
    assert.equal(typeof settings.retrieval.topK, 'number')
    assert.equal(typeof settings.models.embedding.model, 'string')
    // The model configuration page edits the endpoint, the model and the
    // credential *reference*; those are configuration names, not secrets.
    assert.equal(settings.models.embedding.baseURL, '')
    assert.equal(settings.models.embedding.apiKeyRef, 'bailian')
    assert.equal(settings.models.embedding.timeoutMs, 20000)
    assert.equal(settings.models.rerank.blendWeight, 0.6)
    assert.equal(settings.models.extraction.temperature, 0)
    assert.equal(settings.models.extraction.maxCandidates, 5)
    assert.equal(settings.vault.enabled, true)
    assert.equal(settings.vault.unlocked, false)

    const json = JSON.stringify(settings)
    assert.equal(json.includes('sk-test-secret-do-not-leak'), false)
    // The credential value and its environment-variable name never appear; the
    // reference name the user configured is configuration, not a secret.
    assert.equal(json.includes('BAILIAN'), false)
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

test('every settings field setSettings accepts is applied by applySettingsOverrides', () => {
  const config = Config({})
  const samples: SettingsOverrides = {
    'embedding.enabled': false,
    'embedding.protocol': 'dashscope',
    'embedding.baseURL': 'https://embedding.example.test/v1',
    'embedding.model': 'text-embedding-v3',
    'embedding.dimensions': 768,
    'embedding.timeoutMs': 9000,
    'embedding.apiKeyRef': 'MEMORY_EMBEDDING_API_KEY',
    'rerank.enabled': false,
    'rerank.protocol': 'jina',
    'rerank.baseURL': 'https://rerank.example.test/v1',
    'rerank.model': 'bge-reranker-v2',
    'rerank.topN': 10,
    'rerank.timeoutMs': 4000,
    'rerank.blendWeight': 0.5,
    'rerank.apiKeyRef': 'MEMORY_RERANK_API_KEY',
    'extraction.enabled': false,
    'extraction.provider': 'deepseek',
    'extraction.model': 'deepseek-flash',
    'extraction.temperature': 0.2,
    'extraction.maxInputTokens': 8000,
    'extraction.minNewMessages': 1,
    'extraction.debounceMs': 1500,
    'extraction.maxCandidates': 3,
    'injection.enabled': false,
    'injection.l1MaxItems': 4,
    'injection.l1MaxTokens': 400,
    'injection.promotedL1MaxItems': 3,
    'injection.l1MinRelevance': 0.25,
    'retrieval.topK': 3,
    'retrieval.candidateLimit': 9,
    'retrieval.decayHalfLifeDays': 2,
    'project.enabled': false,
    'project.refreshMinutes': 5,
    'dream.enabled': false,
    'dream.idleMinutes': 0,
    'dream.dailyAt': '05:30',
    'dream.semantic.mode': 'session',
    // A zero budget is a real value: it means unlimited, and the settings page
    // must be able to persist it.
    'dream.llmMaxCalls': 0,
    'dream.llmMaxTokens': 0,
  }
  assert.equal(
    MUTABLE_SETTINGS_PATHS.length,
    39,
    'the model configuration page adds 23 editable model fields; the other sections add 16',
  )
  assert.deepEqual(
    Object.keys(samples).sort(),
    [...MUTABLE_SETTINGS_PATHS].sort(),
    'this guard must cover every whitelisted field, so no accepted field is a silent no-op',
  )
  const effective = applySettingsOverrides(config, samples)
  assert.deepEqual(effective.applied.sort(), [...MUTABLE_SETTINGS_PATHS].sort())
  assert.deepEqual(effective.ignored, [])

  /** Read the effective value at one dotted path. */
  const valueAt = (path: string): unknown => {
    let cursor: unknown = effective.config
    for (const key of path.split('.')) cursor = (cursor as Record<string, unknown>)[key]
    return cursor
  }
  for (const [path, value] of Object.entries(samples)) {
    assert.deepEqual(valueAt(path), value, `the override ${path} is in force`)
  }
  // Everything else keeps the Loader value.
  assert.equal(effective.config.injection.includeProjectIndex, true)
  assert.equal(effective.config.retrieval.minVectorSimilarity, 0.2)
  assert.equal(effective.config.embedding.batchSize, 16)
})

test('model settings reject unknown protocols, malformed numbers and out-of-range values', async () => {
  const fixture = makeFixture()
  try {
    const result = await fixture.remote.setSettings({
      'embedding.protocol': 'anthropic',
      'embedding.dimensions': 8193,
      'embedding.timeoutMs': 200,
      'embedding.model': 'text-embedding-v3',
      'rerank.protocol': 'jina',
      'rerank.topN': 0,
      'rerank.blendWeight': 1.5,
      'extraction.temperature': 3,
      'extraction.maxCandidates': 0,
      'extraction.debounceMs': 'later',
    })
    assert.deepEqual(result.applied.sort(), [
      'embedding.model',
      'rerank.protocol',
    ])
    assert.deepEqual(result.rejected.sort(), [
      'embedding.dimensions',
      'embedding.protocol',
      'embedding.timeoutMs',
      'extraction.debounceMs',
      'extraction.maxCandidates',
      'extraction.temperature',
      'rerank.blendWeight',
      'rerank.topN',
    ])

    // The accepted values survived the whole-config re-validation.
    const settings = await fixture.remote.getSettings()
    assert.equal(settings.models.embedding.model, 'text-embedding-v3')
    assert.equal(settings.models.rerank.protocol, 'jina')
    assert.equal(settings.models.embedding.protocol, 'openai-compatible')
    assert.equal(settings.models.rerank.blendWeight, 0.6)

    // A hand-edited override document with an invalid value is ignored, not fatal.
    const manual: SettingsOverrides = {
      'embedding.protocol': 'anthropic',
      'extraction.temperature': 9,
      'embedding.timeoutMs': 30000,
    }
    const effective = applySettingsOverrides(Config({}), manual)
    assert.deepEqual(effective.applied, ['embedding.timeoutMs'])
    assert.deepEqual(effective.ignored.sort(), ['embedding.protocol', 'extraction.temperature'])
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
    assert.equal((await fixture.remote.listMemories({ project: 'C:/work/beta' })).total, 1)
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

test('listMemories filters by role and rejects an unknown role', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    // `core` is never derived from scope/kind: an explicit pin or a lifecycle
    // decision writes it, so seed that state to exercise the filter.
    fixture.db.prepare("UPDATE memories SET role = 'core' WHERE id = ?").run(ids.globalId)

    const core = await fixture.remote.listMemories({ role: 'core' })
    assert.equal(core.total, 1)
    assert.deepEqual(
      core.items.map((row) => row.id),
      [ids.globalId],
    )
    assert.equal(core.items[0]!.role, 'core')
    assert.equal((await fixture.remote.listMemories({ role: 'project' })).total, 1)
    // The remaining broad row is the archived preference, so the status filter
    // still applies after the role condition.
    assert.equal((await fixture.remote.listMemories({ role: 'broad' })).total, 0)
    assert.equal((await fixture.remote.listMemories({ role: 'broad', status: 'all' })).total, 1)
    assert.equal((await fixture.remote.listMemories({ role: 'thread' })).total, 0)

    await assert.rejects(
      () => fixture.remote.listMemories({ role: 'nope' } as never),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'memory/invalid-input',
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
    assert.equal(row!.l2, 'Alpha detail body', 'original evidence is preserved')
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
    assert.deepEqual(detail.fields.sort(), ['importance', 'kind', 'l0', 'l1', 'tags'])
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

test('searchMemories leaves the project index out of the browse results', async () => {
  const fixture = makeFixture()
  try {
    seed(fixture)
    // The scanner writes one row per indexed file. They are a browse index, not
    // memories: the agent search already excludes them, and the browser must
    // agree or a file list drowns every real match.
    saveMemory(fixture.db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'Alpha src/a.ts — module',
      l1: 'Title: Alpha module',
    })
    const found = await fixture.remote.searchMemories({ query: 'Alpha' })
    assert.equal(found.total, 1, 'the index row is not a searchable memory here')
    assert.deepEqual(
      found.items.map((item) => item.l0),
      ['Alpha global fact'],
    )
  } finally {
    fixture.db.close()
  }
})

test('listMemories keeps the project index out of a text search but still browses it', async () => {
  const fixture = makeFixture()
  try {
    seed(fixture)
    saveMemory(fixture.db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'Alpha src/a.ts — module',
      l1: 'Title: Alpha module',
    })
    // A text search is recall: the per-file index must not drown real matches.
    const searched = await fixture.remote.listMemories({ query: 'Alpha' })
    assert.equal(searched.total, 1)
    assert.deepEqual(
      searched.items.map((item) => item.l0),
      ['Alpha global fact'],
    )
    // Browsing by kind is how the index stays reachable from the UI.
    const browsed = await fixture.remote.listMemories({ kind: 'project_index' })
    assert.equal(browsed.total, 1)
    assert.equal(browsed.items[0]!.l0, 'Alpha src/a.ts — module')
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
    'client/pages/roles.js',
    'client/pages/vault.js',
    'client/pages/dream.js',
  ]
  for (const relative of files) runCheck(join(root, ...relative.split('/')))

  // Client copy contract: no literal colors (the host theme owns them), the
  // main panel reserves the desktop caption-bar clearance, table rows are
  // keyboard-activatable, and the save note is localized on the client while
  // the Host only returns its code.
  const pages = ['shared', 'settings', 'memories', 'roles', 'vault', 'dream']
  for (const page of pages) {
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
  // The model configuration UI stores provider keys through the credentials
  // remote, masks the input and never echoes the value back.
  assert.ok(settingsSource.includes("type: 'password'"), 'the API key input is masked')
  assert.ok(settingsSource.includes('saveCredential'), 'the key row uses the credentials remote')
  for (const marker of [
    'embeddingModelTitle',
    'rerankModelTitle',
    'extractionModelTitle',
    'protocolOpenaiCompatible',
    'extractionNoKeyNote',
  ]) {
    assert.ok(settingsSource.includes(marker), `settings.js renders ${marker}`)
  }

  // T17 surfaces: the role board reads the role columns and drives pin/unpin,
  // the vault page never reads a secret/ciphertext field from a response and
  // masks its input, and the dream page uses the health/history/run methods.
  const rolesSource = readFileSync(join(root, 'client', 'pages', 'roles.js'), 'utf8')
  for (const call of ['roleBoard', 'pin']) {
    assert.ok(rolesSource.includes(`'${call}'`), `roles.js calls ${call}`)
  }
  // v0.3.2: the physical tier board is gone; the role board must not keep a
  // dead entry point or the v0.2 legacy note.
  assert.equal(rolesSource.includes('tierBoard'), false, 'roles.js must not call tierBoard')
  assert.equal(rolesSource.includes("'promote'"), false, 'roles.js has no promote action')
  assert.equal(rolesSource.includes("'demote'"), false, 'roles.js has no demote action')
  assert.equal(rolesSource.includes('tierLegacyNote'), false, 'the legacy note is gone')
  for (const marker of ['roleCore', 'roleProject', 'roleBroad', 'roleThread']) {
    assert.ok(rolesSource.includes(marker), `roles.js renders the ${marker} column`)
  }
  const vaultSource = readFileSync(join(root, 'client', 'pages', 'vault.js'), 'utf8')
  for (const call of ['vaultStatus', 'vaultUnlock', 'vaultLock', 'vaultList', 'vaultAdd', 'vaultRotate', 'vaultSetAllowlist', 'vaultRemove', 'vaultAudit']) {
    assert.ok(vaultSource.includes(`'${call}'`), `vault.js calls ${call}`)
  }
  assert.ok(vaultSource.includes("'password'"), 'the secret input is masked')
  assert.ok(vaultSource.includes('lostKeyfile'), 'the Create form is blocked on a lost key file')
  assert.ok(vaultSource.includes('vaultEntryRequired'), 'an empty add form is validated locally')
  assert.ok(vaultSource.includes("'vaultSetAllowlist'"), 'the allowlist is editable per row')
  assert.equal(/\.(ciphertext|nonce|tag|fingerprint)\b/.test(vaultSource), false)
  const memoriesSource = readFileSync(join(root, 'client', 'pages', 'memories.js'), 'utf8')
  // Restore is its own Host path: it keeps the tier and role and writes no pin,
  // so a project-scoped row (which `pin` refuses) can come back too.
  // v0.3.2 presents the retrieval role in the list and filters by it; the
  // physical tier only survives in the detail panel as the injection budget.
  for (const marker of ['roleCore', 'roleProject', 'roleBroad', 'roleThread']) {
    assert.ok(memoriesSource.includes(marker), `memories.js renders ${marker}`)
  }
  assert.equal(memoriesSource.includes("t('allTiers')"), false, 'the tier filter is gone')
  assert.equal(memoriesSource.includes("t('colTier')"), false, 'the Tier column is gone')
  assert.ok(memoriesSource.includes("t('tierLabel')"), 'the detail panel still explains the tier')
  assert.ok(memoriesSource.includes("'restore'"), 'archived memories are restored through restore')
  const restoreHandler = memoriesSource.slice(
    memoriesSource.indexOf('const onRestore'),
    memoriesSource.indexOf('const startPin'),
  )
  assert.ok(restoreHandler.includes("'restore'"), 'the Restore action calls restore')
  assert.equal(
    restoreHandler.includes('pinned'),
    false,
    'the Restore action no longer sends a pin flag',
  )
  assert.ok(memoriesSource.includes("status === 'archived'"), 'Restore only shows for archived rows')
  // v0.3 pin lifetime: the detail dialog pins a pinnable active row and picks how
  // long the pin lasts instead of leaving the Host default in place.
  const pinHandler = memoriesSource.slice(
    memoriesSource.indexOf('const onPin'),
    memoriesSource.indexOf('const footer = h('),
  )
  assert.ok(pinHandler.includes("'pin'"), 'the detail dialog can pin a pinnable row')
  assert.ok(pinHandler.includes('pinned: true'), 'the pin action sets the flag')
  assert.ok(rolesSource.includes('pinMode'), 'the role board can show the pin mode')
  assert.ok(memoriesSource.includes("mode: 'decaying'"), 'the pin call sends an explicit mode')
  const dreamSource = readFileSync(join(root, 'client', 'pages', 'dream.js'), 'utf8')
  for (const call of ['health', 'dreamHistory', 'dreamRun']) {
    assert.ok(dreamSource.includes(`'${call}'`), `dream.js calls ${call}`)
  }
  assert.ok(dreamSource.includes('healthView.alerts'), 'the dream page renders health alerts')
  assert.ok(dreamSource.includes('healthView.recentHits'), 'the dream page renders recent hits')
  assert.ok(
    dreamSource.includes('semantic.mergeCandidates'),
    'the dream page renders the merge-candidate report',
  )
  assert.ok(
    dreamSource.includes('semantic.route'),
    'the dream page renders the semantic model route',
  )
  assert.ok(dreamSource.includes("t('dreamStatRoute')"), 'the route label is localized')
  const entrySource = readFileSync(join(root, 'client', 'index.js'), 'utf8')
  for (const marker of ['Tabs', 'RolesPage', 'VaultPage', 'DreamPage', 'roleBoard', 'vaultUnlock', 'dreamHistory', 'health', 'remote:credentials', 'remoteNamespace']) {
    assert.ok(entrySource.includes(marker), `client/index.js wires ${marker}`)
  }
  // The pages receive a plain Remote view; handing them `ctx.remote` made every
  // render throw "cannot get property remote.memory without inject" because the
  // plugin mounts that namespace itself.
  assert.equal(entrySource.includes('remote: ctx.remote'), false)

  // The generated chunk must stay in sync with the authored pages and locale JSON.
  execFileSync(process.execPath, [join(root, 'client', 'build-pages.mjs'), '--check'], {
    stdio: 'pipe',
  })

  const dictionaries: Record<string, Record<string, unknown>> = {}
  for (const language of ['en', 'zh']) {
    const document = JSON.parse(
      readFileSync(join(root, 'client', 'locale', `${language}.json`), 'utf8'),
    ) as { meta?: { title?: unknown; description?: unknown }; memory?: Record<string, unknown> }
    assert.equal(typeof document.meta?.title, 'string')
    assert.equal(typeof document.meta?.description, 'string')
    assert.ok(document.memory !== undefined && Object.keys(document.memory).length > 0)
    dictionaries[language] = document.memory!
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
      'tabMemories',
      'tabRoles',
      'tabVault',
      'tabDream',
      'rolesTitle',
      'rolesIntro',
      'roleEmpty',
      'perRoleLabel',
      'roleArchived',
      'rolePinnedCount',
      'roleChangesTitle',
      'noRoleChanges',
      'colFromRole',
      'colToRole',
      'roleReasonPromoteHits',
      'roleReasonCoreIdle',
      'roleReasonCoreExpired',
      'roleReasonProjectIdle',
      // The physical tier survives only as the injection budget, shown by the
      // dream/health by-tier line.
      'tierL1',
      'tierL2',
      'tierL3',
      'pin',
      'unpin',
      'vaultIntro',
      'vaultCreateAction',
      'vaultLostKeyfileTitle',
      'vaultUnlock',
      'vaultLock',
      'vaultAdd',
      'vaultRotate',
      'vaultAllowlistEdit',
      'vaultAuditTitle',
      'invalidInput',
      'vaultErrorWrongPassphrase',
      'vaultErrorDeviceMismatch',
      'vaultErrorDisabled',
      'vaultErrorNotInitialized',
      'vaultErrorProtectorFailed',
      'vaultErrorLocked',
      'vaultErrorNotFound',
      'dreamPageTitle',
      'healthTitle',
      'healthProviderEmbedding',
      'healthProviderRerank',
      'healthProviderExtraction',
      'healthAlertsTitle',
      'healthRecentHitsTitle',
      'dreamHistoryTitle',
      'dreamRunNow',
    ]) {
      assert.equal(typeof document.memory?.[key], 'string', `${language} memory.${key}`)
    }
  }
  assert.deepEqual(
    Object.keys(dictionaries.en!).sort(),
    Object.keys(dictionaries.zh!).sort(),
    'en and zh must expose the same locale keys',
  )
  // The lost-keyfile copy must not promise passphrase-only recovery; moving a
  // vault between machines is export/import work.
  assert.match(String(dictionaries.en!.vaultCreateHint), /export\/import/)
  assert.match(String(dictionaries.zh!.vaultCreateHint), /导出\/导入/)
  for (const removed of ['vaultRemove', 'dreamErrorText']) {
    assert.equal(Object.hasOwn(dictionaries.en!, removed), false, `${removed} is removed`)
    assert.equal(Object.hasOwn(dictionaries.zh!, removed), false, `${removed} is removed`)
  }

  // Every literal `t('key')` used by the client must exist in the dictionary
  // (keys passed through variables are listed explicitly above).
  const missing: string[] = []
  for (const relative of ['client/index.js', ...pages.map((page) => `client/pages/${page}.js`)]) {
    const source = readFileSync(join(root, ...relative.split('/')), 'utf8')
    for (const match of source.matchAll(/\bt\('([A-Za-z0-9_]+)'\)/g)) {
      const key = match[1]!
      if (typeof dictionaries.en![key] !== 'string') missing.push(`${relative}: ${key}`)
    }
  }
  assert.deepEqual(missing.sort(), [])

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
  // The peer range and the dev pin must describe the same host line; the exact
  // version is deliberately not pinned here so a host bump does not need a
  // second edit. A caret range on 0.x accepts `>=floor <0.(x+1).0`, so the dev
  // pin only has to start at the peer floor within that major.
  const peerRange = manifest.peerDependencies['@deepseek-ai/dsh-typert-protocol']
  const devPin = manifest.devDependencies['@deepseek-ai/dsh-typert-protocol']
  assert.match(peerRange, /^\^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/)
  assert.match(devPin, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/)
  const [peerMajor, peerMinor, peerPatch] = peerRange.slice(1).split('-')[0].split('.').map(Number)
  const [devMajor, devMinor, devPatch] = devPin.split('-')[0].split('.').map(Number)
  assert.equal(devMajor, peerMajor, 'the dev pin stays on the peer major')
  assert.ok(
    devMinor > peerMinor || (devMinor === peerMinor && devPatch >= peerPatch),
    'the dev pin is at or above the peer floor',
  )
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
      shared: {
        callRemote: unknown
        useRemoteCall: unknown
        Tabs: unknown
        clampOffset(total: number, limit: number, offset: number): number
      }
      settings: { SettingsPage: unknown }
      memories: { MemoriesPage: unknown }
      roles: {
        RolesPage: unknown
        roleLabel(t: (key: string) => string, role: string): string
        reasonKey(reason: string): string | null
        pinModeLabel(t: (key: string) => string, mode: string): string
      }
      vault: { VaultPage: unknown; vaultErrorKey(code: string): string | null }
      dream: { DreamPage: unknown; formatBytes(value: number): string }
      locale: Record<string, Record<string, unknown>>
    }
    assert.equal(typeof pages.settings.SettingsPage, 'function')
    assert.equal(typeof pages.memories.MemoriesPage, 'function')
    assert.equal(typeof pages.roles.RolesPage, 'function')
    assert.equal(typeof pages.vault.VaultPage, 'function')
    assert.equal(typeof pages.dream.DreamPage, 'function')
    assert.equal(typeof pages.shared.Tabs, 'function')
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
    assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote', 'remote:credentials'])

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
    // The host-provided credentials namespace the model sections save keys
    // through. It exists at load, so the client plugin may inject it statically.
    const credentialCalls: Array<{ ref: string; value: string }> = []
    const credentials = {
      async set(ref: string, value: string): Promise<undefined> {
        credentialCalls.push({ ref, value })
        return undefined
      },
    }
    ctx.provide('remote:credentials', credentials)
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

    // Regression guard for the live "cannot get property remote.memory without
    // inject" failure: the injected face hands the page a plain view whose
    // `memory` member resolves to the mounted namespace. Serving `ctx.remote`
    // directly made every page render throw, because this plugin mounts
    // `remote.memory` itself and therefore cannot declare it in `inject`.
    const face = (settings.options.inject as () => {
      t(key: string): string
      remote: {
        memory?: Record<string, (...args: unknown[]) => Promise<unknown>>
        credentials?: unknown
      }
      ready: Promise<void>
    })()
    await face.ready
    assert.equal(typeof face.remote.memory?.getSettings, 'function')
    assert.equal(typeof face.remote.memory?.setSettings, 'function')
    assert.equal(face.remote.credentials, credentials)
    const panel = byName.get('main')!
    assert.equal(panel.options.key, 'memory')
    // The main panel is the tab shell; the individual pages are asserted above.
    assert.equal(typeof panel.component, 'function')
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

// ---------------------------------------------------------------------------
// Task 17: tier board, vault session, dream control and health
// ---------------------------------------------------------------------------

/** Save one memory and return its id. */
function addMemory(fixture: Fixture, l0: string, extra: Record<string, unknown> = {}): string {
  return saveMemory(fixture.db, {
    scope: 'user',
    kind: 'fact',
    l0,
    l1: `${l0} overview`,
    ...extra,
  } as never)
}

test('roleBoard lists every active memory under its own role column', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    const coreId = addMemory(fixture, 'Core memory', { role: 'core' })
    const threadId = addMemory(fixture, 'Thread memory', { kind: 'thread_digest' })
    fixture.db.prepare('UPDATE memories SET role = ? WHERE id = ?').run('core', ids.globalId)
    fixture.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(1000, ids.globalId)
    fixture.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(2000, coreId)

    const board = await fixture.remote.roleBoard({})
    assert.deepEqual(board.counts, { core: 2, project: 1, broad: 0, thread: 1, archived: 1 })
    assert.deepEqual(
      board.columns.core.map((item) => item.id),
      [coreId, ids.globalId],
      'newest first, id ascending on a tie',
    )
    assert.deepEqual(board.columns.project.map((item) => item.id), [ids.projectId])
    assert.deepEqual(board.columns.broad, [])
    assert.deepEqual(board.columns.thread.map((item) => item.id), [threadId])
    for (const role of ['core', 'project', 'broad', 'thread'] as const) {
      const stored = board.columns[role].map(
        (item) =>
          (fixture.db.prepare('SELECT role FROM memories WHERE id = ?').get(item.id) as {
            role: string
          }).role,
      )
      assert.equal(
        stored.every((value) => value === role),
        true,
        `the ${role} column only holds ${role} rows`,
      )
    }
    // The row shape is a metadata projection: no body text and no physical tier.
    assert.deepEqual(Object.keys(board.columns.core[0]!).sort(), [
      'id',
      'importance',
      'kind',
      'l0',
      'lastHitAt',
      'pinMode',
      'pinned',
      'scope',
      'updatedAt',
    ])
    assert.equal(board.pinnedCount, 0)
    assert.deepEqual(board.recentChanges, [])
  } finally {
    fixture.db.close()
  }
})

test('roleBoard excludes project index rows from the columns, counts and pinned count', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    const indexId = saveMemory(fixture.db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: '/work/beta',
      l0: 'Index row',
      l1: 'i',
      role: 'project',
    })
    fixture.db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(indexId)

    const board = await fixture.remote.roleBoard({})
    assert.equal(board.counts.project, 1, 'the index row does not count as a project memory')
    assert.equal(
      board.columns.project.some((item) => item.id === indexId),
      false,
      'the index row never enters a column',
    )
    assert.equal(
      board.columns.broad.some((item) => item.id === indexId),
      false,
      'forcing another role does not smuggle the index row in',
    )
    assert.equal(board.pinnedCount, 0, 'an index row pin is a dream exemption, not a user pin')

    // A real user pin is still counted.
    assert.deepEqual(await fixture.remote.pin({ id: ids.globalId, pinned: true }), {
      ok: true,
      pinned: true,
    })
    assert.equal((await fixture.remote.roleBoard({})).pinnedCount, 1)
  } finally {
    fixture.db.close()
  }
})

test('roleBoard clamps perRole to 5..50 and defaults to 20', async () => {
  const fixture = makeFixture()
  try {
    seed(fixture)
    for (let index = 0; index < 6; index += 1) addMemory(fixture, `Working memory ${index}`)
    for (let index = 0; index < 51; index += 1) addMemory(fixture, `Overflow memory ${index}`)

    assert.equal((await fixture.remote.roleBoard({ perRole: 1 })).columns.broad.length, 5)
    assert.equal((await fixture.remote.roleBoard({ perRole: 999 })).columns.broad.length, 50)
    const wide = await fixture.remote.roleBoard({})
    assert.equal(wide.columns.broad.length, 20, 'the default page size is 20')
    assert.equal(wide.counts.broad, 58, 'counts are totals, not page sizes')

    await assert.rejects(
      () => fixture.remote.roleBoard({ perRole: 'many' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    fixture.db.close()
  }
})

test('roleBoard reports four empty columns and zero counts on an empty store', async () => {
  const fixture = makeFixture()
  try {
    const board = await fixture.remote.roleBoard(undefined)
    assert.deepEqual(board.counts, { core: 0, project: 0, broad: 0, thread: 0, archived: 0 })
    for (const role of ['core', 'project', 'broad', 'thread'] as const) {
      assert.deepEqual(board.columns[role], [])
    }
    assert.equal(board.pinnedCount, 0)
    assert.deepEqual(board.recentChanges, [])
  } finally {
    fixture.db.close()
  }
})

test('roleBoard lists only role-string audit transitions, newest first', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    recordAudit(fixture.db, {
      actor: 'tiers',
      action: 'promote',
      memoryId: ids.projectId,
      detail: { from: 'broad', to: 'project', reason: 'promote-hits' },
      at: 1000,
    })
    recordAudit(fixture.db, {
      actor: 'tiers',
      action: 'demote',
      memoryId: ids.globalId,
      detail: { from: 'core', to: 'broad', reason: 'core-idle' },
      at: 2000,
    })
    // Legacy numeric tier transitions and unrelated actions must be filtered out.
    recordAudit(fixture.db, {
      actor: 'ui',
      action: 'promote',
      memoryId: ids.globalId,
      detail: { from: 2, to: 1, source: 'manual' },
      at: 3000,
    })
    recordAudit(fixture.db, {
      actor: 'tiers',
      action: 'demote',
      memoryId: ids.globalId,
      detail: { from: 1, to: 2, reason: 'l1-idle' },
      at: 4000,
    })
    recordAudit(fixture.db, {
      actor: 'ui',
      action: 'pin',
      memoryId: ids.globalId,
      detail: { from: 2, to: 1 },
      at: 5000,
    })

    const board = await fixture.remote.roleBoard({})
    assert.equal(board.recentChanges.length, 2)
    assert.deepEqual(Object.keys(board.recentChanges[0]!).sort(), [
      'at',
      'from',
      'id',
      'l0',
      'reason',
      'to',
    ])
    assert.deepEqual(
      board.recentChanges.map((change) => [change.id, change.from, change.to, change.reason]),
      [
        [ids.globalId, 'core', 'broad', 'core-idle'],
        [ids.projectId, 'broad', 'project', 'promote-hits'],
      ],
    )
    assert.equal(board.recentChanges[0]!.l0, 'Alpha global fact')
    assert.ok(board.recentChanges[0]!.at > board.recentChanges[1]!.at, 'newest first')
  } finally {
    fixture.db.close()
  }
})

test('pin forces L1 and restores an archived memory while unpin keeps the tier', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    assert.deepEqual(await fixture.remote.pin({ id: ids.archivedId, pinned: true }), {
      ok: true,
      pinned: true,
    })
    const restored = getMemory(fixture.db, ids.archivedId)!
    assert.equal(restored.pinned, true)
    assert.equal(restored.tier, 1)
    assert.equal(restored.status, 'active')
    const pinAudit = fixture.db
      .prepare("SELECT action, detail FROM audit_log WHERE memory_id = ? AND action = 'pin'")
      .get(ids.archivedId) as { action: string; detail: string }
    assert.deepEqual(JSON.parse(pinAudit.detail), { from: 2, to: 1, mode: 'decaying', unarchived: true })

    assert.deepEqual(await fixture.remote.pin({ id: ids.archivedId, pinned: false }), {
      ok: true,
      pinned: false,
    })
    const released = getMemory(fixture.db, ids.archivedId)!
    assert.equal(released.pinned, false)
    assert.equal(released.tier, 1, 'unpin keeps the manual tier')
    const unpinAudit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE memory_id = ? AND action = 'unpin'")
      .get(ids.archivedId) as { detail: string }
    assert.deepEqual(JSON.parse(unpinAudit.detail), { from: 1, to: 1 })

    await assert.rejects(
      () => fixture.remote.pin({ id: 'missing-id', pinned: true }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/not-found',
    )
    await assert.rejects(
      () => fixture.remote.pin({ id: ids.globalId, pinned: 'yes' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    // Unpinning an already unpinned broad row is a no-op success: re-deriving
    // its role would silently undo a lifecycle demotion.
    fixture.db.prepare("UPDATE memories SET role = 'broad', pinned = 0 WHERE id = ?").run(ids.projectId)
    assert.deepEqual(await fixture.remote.pin({ id: ids.projectId, pinned: false }), {
      ok: true,
      pinned: false,
    })
    assert.equal(getMemory(fixture.db, ids.projectId)!.role, 'broad', 'a no-op unpin keeps the demotion')

    // A project-scoped memory exists but cannot be pinned; the UI must see a
    // validation error, not "not found".
    await assert.rejects(
      () => fixture.remote.pin({ id: ids.projectId, pinned: true }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )

    // A project index row's pinned flag is a dream exemption, not a user pin;
    // unpinning it is refused rather than reported as released.
    const indexId = saveMemory(fixture.db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: '/work/beta',
      l0: 'Index row',
      l1: 'i',
    })
    fixture.db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(indexId)
    await assert.rejects(
      () => fixture.remote.pin({ id: indexId, pinned: false }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    assert.equal(getMemory(fixture.db, indexId)!.pinned, true)
  } finally {
    fixture.db.close()
  }
})

test('restore unarchives a project memory without pinning it', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    // Project rows are the main session's own memories and the pin path refuses
    // them; restore is what brings an archived one back.
    fixture.db.prepare("UPDATE memories SET tier = 3, pool = 'cold', cold_since = COALESCE(cold_since, 0) WHERE id = ?").run(ids.projectId)
    assert.equal(archiveMemory(fixture.db, ids.projectId, 1200), true)

    assert.deepEqual(await fixture.remote.restore({ id: ids.projectId }), {
      ok: true,
      restored: true,
    })
    const row = getMemory(fixture.db, ids.projectId)!
    assert.equal(row.status, 'active')
    assert.equal(row.role, 'project')
    assert.equal(row.pinned, false, 'restore 不是 pin')
    assert.equal(row.pinMode, null)
    // v0.4.0: keeping tier 3 on an active row produced (active, 3), which no search
    // predicate matches — the row came back from restore and was still unreachable.
    // An L1/L2 tier is preserved; only the cold tier moves.
    assert.equal(row.tier, 2, 'restore moves the cold tier back into the active pool')
    const audit = fixture.db
      .prepare("SELECT action, detail FROM audit_log WHERE memory_id = ?")
      .get(ids.projectId) as { action: string; detail: string }
    assert.equal(audit.action, 'restore')
    assert.deepEqual(JSON.parse(audit.detail), { status: 'archived' })

    await assert.rejects(
      () => fixture.remote.restore({ id: 'missing-id' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/not-found',
    )
    // An active row has nothing to restore; say so instead of writing an audit row.
    await assert.rejects(
      () => fixture.remote.restore({ id: ids.globalId }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    const digestId = saveMemory(fixture.db, {
      scope: 'global',
      kind: 'thread_digest',
      l0: 'Thread digest',
      l1: 't',
    })
    assert.equal(archiveMemory(fixture.db, digestId, 1300), true)
    await assert.rejects(
      () => fixture.remote.restore({ id: digestId }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    assert.equal(getMemory(fixture.db, digestId)!.status, 'archived')
  } finally {
    fixture.db.close()
  }
})

test('an archived memory is listable and restorable through pin', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    fixture.db.prepare("UPDATE memories SET tier = 3, pool = 'cold', cold_since = COALESCE(cold_since, 0) WHERE id = ?").run(ids.archivedId)
    const archived = await fixture.remote.listMemories({ status: 'archived', limit: 50 })
    assert.ok(archived.items.some((item) => item.id === ids.archivedId))

    assert.deepEqual(await fixture.remote.pin({ id: ids.archivedId, pinned: true }), {
      ok: true,
      pinned: true,
    })
    const restored = getMemory(fixture.db, ids.archivedId)!
    assert.equal(restored.status, 'active')
    assert.equal(restored.tier, 1)
    const active = await fixture.remote.listMemories({ status: 'active', limit: 50 })
    assert.ok(active.items.some((item) => item.id === ids.archivedId))
  } finally {
    fixture.db.close()
  }
})

test('listMemories tolerates a corrupt tags column instead of failing the tag filter', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    fixture.db.prepare("UPDATE memories SET tags = '{not json' WHERE id = ?").run(ids.globalId)
    const filtered = await fixture.remote.listMemories({ tags: ['alpha'], status: 'all' })
    assert.equal(filtered.total, 0)
    assert.equal((await fixture.remote.listMemories({ tags: ['beta'], status: 'all' })).total, 1)
    const listed = await fixture.remote.listMemories({ status: 'all' })
    assert.equal(listed.total, 3)
    assert.deepEqual(listed.items.find((item) => item.id === ids.globalId)!.tags, [])
  } finally {
    fixture.db.close()
  }
})

test('vaultList exposes entry metadata only and no secret or ciphertext field', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    const secret = 'ghp_task17VaultSecretValue'
    const added = await fixture.remote.vaultAdd({ label: '  GitHub token  ', secret })
    assert.deepEqual(Object.keys(added).sort(), ['id', 'ok', 'placeholder'])
    assert.equal(added.ok, true)
    assert.equal(added.placeholder, `{{vault:${added.id}}}`)
    assert.equal(JSON.stringify(added).includes(secret), false)

    const list = await fixture.remote.vaultList()
    assert.equal(list.unlocked, true)
    assert.equal(list.items.length, 1)
    const item = list.items[0]!
    assert.deepEqual(Object.keys(item).sort(), [
      'allowlist',
      'auto',
      'commandAllowlist',
      'createdAt',
      'id',
      'lastUsedAt',
      'name',
      'pending',
      'sealKind',
      'updatedAt',
      'uses',
    ])
    assert.equal(item.id, added.id)
    assert.equal(item.name, 'GitHub token')
    assert.deepEqual(item.allowlist, [])
    assert.equal(item.auto, false)
    assert.equal(item.uses, 0)
    assert.equal(item.lastUsedAt, null)
    assert.equal(typeof item.createdAt, 'number')
    assert.equal(typeof item.updatedAt, 'number')
    const wire = JSON.stringify(list)
    for (const forbidden of [secret, 'ciphertext', 'nonce', 'tag', 'fingerprint']) {
      assert.equal(wire.includes(forbidden), false, `vaultList must not expose ${forbidden}`)
    }
  } finally {
    fixture.db.close()
  }
})

test('vaultAdd, vaultRotate and vaultRemove manage entries without returning the secret', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    const secret = 'sk-live-task17-abcdef'
    const added = await fixture.remote.vaultAdd({ label: 'App key', secret })
    const readBlob = (): { ciphertext: Buffer; nonce: Buffer } => {
      const row = fixture.db
        .prepare('SELECT ciphertext, nonce FROM vault_entries WHERE id = ?')
        .get(added.id) as { ciphertext: Uint8Array; nonce: Uint8Array }
      return { ciphertext: Buffer.from(row.ciphertext), nonce: Buffer.from(row.nonce) }
    }
    const before = readBlob()
    const rotated = await fixture.remote.vaultRotate({ id: added.id })
    assert.deepEqual(rotated, { ok: true, id: added.id })
    assert.equal(JSON.stringify(rotated).includes(secret), false)
    const after = readBlob()
    assert.notDeepEqual(after.nonce, before.nonce, 'rotate re-seals with a fresh nonce')

    const removed = await fixture.remote.vaultRemove({ id: added.id })
    assert.deepEqual(removed, { ok: true, id: added.id, deleted: true })
    assert.equal((await fixture.remote.vaultList()).items.length, 0)
    assert.deepEqual(await fixture.remote.vaultRemove({ id: added.id }), {
      ok: true,
      id: added.id,
      deleted: false,
    })
    const actions = fixture.db
      .prepare("SELECT action FROM audit_log WHERE action LIKE 'vault%' ORDER BY id")
      .all() as Array<{ action: string }>
    assert.deepEqual(
      actions.map((row) => row.action),
      ['vault_add', 'vault_rotate', 'vault_delete', 'vault_delete'],
    )
    const audited = JSON.stringify(
      fixture.db.prepare('SELECT detail FROM audit_log').all(),
    )
    assert.equal(audited.includes(secret), false)
  } finally {
    fixture.db.close()
  }
})

test('vaultAdd rolls the entry back when its audit row cannot be written', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    fixture.db.exec(
      `CREATE TRIGGER fail_vault_add_audit BEFORE INSERT ON audit_log
         WHEN NEW.action = 'vault_add'
       BEGIN SELECT RAISE(ABORT, 'audit boom'); END`,
    )
    await assert.rejects(
      () => fixture.remote.vaultAdd({ label: 'atomic', secret: 'sk-live-atomic' }),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'vault-protector-failed',
    )
    assert.equal(
      (await fixture.remote.vaultList()).items.length,
      0,
      'the ciphertext row rolled back with the failed audit',
    )
    fixture.db.exec('DROP TRIGGER fail_vault_add_audit')
    const added = await fixture.remote.vaultAdd({ label: 'atomic', secret: 'sk-live-atomic' })
    assert.equal((await fixture.remote.vaultList()).items[0]!.id, added.id)
  } finally {
    fixture.db.close()
  }
})

test('a throwing vault status probe degrades to disabled instead of failing the page', async () => {
  const session = makeFakeVaultSession({ initialized: true, unlocked: true })
  Object.defineProperty(session, 'status', {
    value: () => {
      throw new Error('probe down')
    },
  })
  const fixture = makeFixture({ session })
  try {
    const status = await fixture.remote.vaultStatus()
    assert.deepEqual(status, {
      enabled: false,
      initialized: false,
      unlocked: false,
      entryCount: 0,
      lostKeyfile: false,
    })
    assert.deepEqual(await fixture.remote.vaultList(), { unlocked: false, items: [] })
    await assert.rejects(
      () => fixture.remote.vaultAdd({ label: 'x', secret: 'y' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-disabled',
    )
  } finally {
    fixture.db.close()
  }
})

test('vaultSetAllowlist normalizes hosts, audits old/new counts and returns no secret', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    const secret = 'sk-live-task17-allowlist-secret'
    const added = await fixture.remote.vaultAdd({ label: 'API key', secret })
    const updated = await fixture.remote.vaultSetAllowlist({
      id: added.id,
      hosts: [' API.Example.COM ', 'api.example.com:8443', 'second.test', 'API.example.com', ''],
    })
    assert.deepEqual(updated, {
      ok: true,
      id: added.id,
      allowlist: ['api.example.com', 'api.example.com:8443', 'second.test'],
    })
    assert.equal(JSON.stringify(updated).includes(secret), false, 'the secret never returns')
    const listed = await fixture.remote.vaultList()
    assert.deepEqual(listed.items[0]!.allowlist, updated.allowlist)

    const audit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'vault_allowlist'")
      .get() as { detail: string }
    assert.deepEqual(JSON.parse(audit.detail), { id: added.id, before: 0, after: 3 })

    // A second edit records the previous count instead of the previous values.
    await fixture.remote.vaultSetAllowlist({ id: added.id, hosts: ['second.test'] })
    const secondAudit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'vault_allowlist' ORDER BY id DESC LIMIT 1")
      .get() as { detail: string }
    assert.deepEqual(JSON.parse(secondAudit.detail), { id: added.id, before: 3, after: 1 })

    const tooMany = Array.from({ length: 21 }, (_value, index) => `host${index}.test`)
    await assert.rejects(
      () => fixture.remote.vaultSetAllowlist({ id: added.id, hosts: tooMany }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    await assert.rejects(
      () => fixture.remote.vaultSetAllowlist({ id: added.id, hosts: 'example.com' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    await assert.rejects(
      () => fixture.remote.vaultSetAllowlist({ id: 'missing-id', hosts: ['example.com'] }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-not-found',
    )
  } finally {
    fixture.db.close()
  }
})

test('vault entry operations report vault-locked while the session is locked', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    const added = await fixture.remote.vaultAdd({ label: 'Locked key', secret: 'sk-live-locked' })
    assert.deepEqual(await fixture.remote.vaultLock(), { ok: true })
    assert.equal(fixture.session.lockCalls, 1)
    for (const operation of [
      () => fixture.remote.vaultAdd({ label: 'x', secret: 'y' }),
      () => fixture.remote.vaultRotate({ id: added.id }),
    ]) {
      await assert.rejects(
        operation,
        (error: unknown) => error instanceof RemoteError && error.code === 'vault-locked',
      )
    }
    // Metadata stays listable while locked; deletion does not need the key.
    const list = await fixture.remote.vaultList()
    assert.equal(list.unlocked, false)
    assert.equal(list.items.length, 1)
    assert.deepEqual((await fixture.remote.vaultRemove({ id: added.id })).deleted, true)
    await assert.rejects(
      () => fixture.remote.vaultRotate({ id: 'missing-id' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-locked',
    )
    const unlockedFixture = makeFixture({ unlocked: true, initialized: true })
    try {
      await assert.rejects(
        () => unlockedFixture.remote.vaultRotate({ id: 'missing-id' }),
        (error: unknown) => error instanceof RemoteError && error.code === 'vault-not-found',
      )
    } finally {
      unlockedFixture.db.close()
    }
  } finally {
    fixture.db.close()
  }
})

test('vaultUnlock initializes an empty vault on the first call', async () => {
  const session = makeFakeVaultSession({ initialized: false, unlocked: false })
  const fixture = makeFixture({ session })
  try {
    const result = await fixture.remote.vaultUnlock({ passphrase: FAKE_PASSPHRASE })
    assert.deepEqual(result, { ok: true, initialized: true, protectorKind: 'passphrase' })
    assert.equal(session.initializeCalls, 1)
    assert.equal(session.unlockCalls, 0)
    assert.equal(JSON.stringify(result).includes(FAKE_PASSPHRASE), false)
    const status = await fixture.remote.vaultStatus()
    assert.equal(status.initialized, true)
    assert.equal(status.unlocked, true)
    assert.equal(status.entryCount, 0)
    const audit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'vault_unlock' ORDER BY id DESC LIMIT 1")
      .get() as { detail: string }
    const detail = JSON.parse(audit.detail) as Record<string, unknown>
    assert.equal(JSON.stringify(detail).includes(FAKE_PASSPHRASE), false)
    assert.deepEqual(detail, { ok: true, initialized: true })
  } finally {
    fixture.db.close()
  }

  // A missing key file over existing ciphertext is not a first run: creating a
  // new vault would make every stored secret undecryptable.
  const protectedFixture = makeFixture({ initialized: false, unlocked: false })
  try {
    protectedFixture.db
      .prepare(
        `INSERT INTO vault_entries
           (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta, fingerprint, allowlist, auto)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, '[]', 0)`,
      )
      .run('kept-entry', 'kept', Buffer.from('sealed:kept'), Buffer.alloc(12, 1), Buffer.alloc(16, 2), 1, 1)
    const status = await protectedFixture.remote.vaultStatus()
    assert.equal(status.entryCount, 1)
    assert.equal(status.lostKeyfile, true, 'an absent key file over existing entries is reported')
    await assert.rejects(
      () => protectedFixture.remote.vaultUnlock({ passphrase: FAKE_PASSPHRASE }),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'vault-not-initialized',
    )
    assert.equal(protectedFixture.session.initializeCalls, 0)
    assert.equal(protectedFixture.session.unlockCalls, 0)
  } finally {
    protectedFixture.db.close()
  }

  // A fresh, empty vault is not "lost": the Create form is allowed.
  const emptyFixture = makeFixture({ initialized: false, unlocked: false })
  try {
    const status = await emptyFixture.remote.vaultStatus()
    assert.equal(status.entryCount, 0)
    assert.equal(status.lostKeyfile, false)
  } finally {
    emptyFixture.db.close()
  }
})

test('vaultUnlock fails closed when the vault entry count cannot be read', async () => {
  const session = makeFakeVaultSession({ initialized: false, unlocked: false })
  const fixture = makeFixture({ session })
  const original = fixture.db.prepare.bind(fixture.db)
  try {
    // Simulate a locked/corrupt store: the safety count throws, which must be
    // treated exactly like "entries exist" - never as "the vault is empty".
    fixture.db.prepare = ((sql: string) => {
      if (sql.includes('COUNT(*)') && sql.includes('FROM vault_entries')) {
        throw new Error('database is locked')
      }
      return original(sql)
    }) as typeof fixture.db.prepare

    await assert.rejects(
      () => fixture.remote.vaultUnlock({ passphrase: FAKE_PASSPHRASE }),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'vault-not-initialized',
    )
    assert.equal(session.initializeCalls, 0, 'initialize must never run after a failed count')
    assert.equal(session.unlockCalls, 0)

    const status = await fixture.remote.vaultStatus()
    assert.equal(status.entryCount, 0)
    assert.equal(status.lostKeyfile, true, 'an unknown count with no key file fails closed')
  } finally {
    fixture.db.prepare = original
    fixture.db.close()
  }
})

test('vaultUnlock maps session failures to stable codes and never echoes the passphrase', async () => {
  const cases: Array<[VaultErrorCode, string]> = [
    ['wrong-passphrase', 'vault-wrong-passphrase'],
    ['device-mismatch', 'vault-device-mismatch'],
    ['protector-failed', 'vault-protector-failed'],
    ['corrupt-keyfile', 'vault-protector-failed'],
  ]
  for (const [failure, code] of cases) {
    const session = makeFakeVaultSession({ initialized: true, unlockError: failure })
    const fixture = makeFixture({ session })
    try {
      const passphrase = 'do-not-echo-this-passphrase'
      await assert.rejects(
        () => fixture.remote.vaultUnlock({ passphrase }),
        (error: unknown) => error instanceof RemoteError && error.code === code,
      )
      const rows = fixture.db
        .prepare("SELECT detail FROM audit_log WHERE action = 'vault_unlock'")
        .all() as Array<{ detail: string }>
      assert.equal(JSON.stringify(rows).includes(passphrase), false)
    } finally {
      fixture.db.close()
    }
  }

  const notInitialized = makeFixture({
    session: makeFakeVaultSession({ initialized: false, initializeError: 'not-initialized' }),
  })
  try {
    await assert.rejects(
      () => notInitialized.remote.vaultUnlock({ passphrase: 'x' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-not-initialized',
    )
  } finally {
    notInitialized.db.close()
  }

  const disabled = makeFixture({ session: makeFakeVaultSession({ enabled: false }) })
  try {
    await assert.rejects(
      () => disabled.remote.vaultUnlock({ passphrase: 'x' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-disabled',
    )
    await assert.rejects(
      () => disabled.remote.vaultUnlock({ passphrase: '   ' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-disabled',
    )
  } finally {
    disabled.db.close()
  }

  const invalid = makeFixture()
  try {
    await assert.rejects(
      () => invalid.remote.vaultUnlock({ passphrase: '' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    await assert.rejects(
      () => invalid.remote.vaultUnlock({}),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    invalid.db.close()
  }
})

test('vaultAudit lists vault rows with redacted, bounded details', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    const secret = 'ghp_task17AuditSecret'
    await fixture.remote.vaultAdd({ label: 'Audit key', secret })
    fixture.db
      .prepare('INSERT INTO audit_log (at, actor, action, memory_id, detail) VALUES (?, ?, ?, ?, ?)')
      .run(
        999,
        'vault',
        'vault_use',
        null,
        '{"host":"api.example.test","token":"ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","__proto__":{"polluted":true},"constructor":{"x":1},"prototype":"p"}',
      )
    const audit = await fixture.remote.vaultAudit({ limit: 50 })
    assert.ok(audit.items.length >= 2)
    assert.deepEqual(Object.keys(audit.items[0]!).sort(), ['action', 'at', 'detail'])
    assert.ok(audit.items.some((item) => item.action === 'vault_add'))
    const wire = JSON.stringify(audit)
    assert.equal(wire.includes(secret), false)
    assert.equal(wire.includes('ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), false)
    // A hand-edited audit row cannot smuggle prototype keys into the response.
    assert.equal(wire.includes('polluted'), false)
    assert.equal(wire.includes('"__proto__"'), false)
    assert.equal(wire.includes('"prototype"'), false)
    assert.equal(
      ({} as Record<string, unknown>).polluted,
      undefined,
      'the global Object prototype is untouched',
    )
    assert.equal((await fixture.remote.vaultAudit({ limit: 0 })).items.length, 1)
  } finally {
    fixture.db.close()
  }
})

test('dreamRun invokes the injected scheduler once and reports its stats', async () => {
  const stats: DreamStats = {
    ranAt: 1_800_000_000_000,
    tierChanges: 2,
    roleChanges: 0,
    roleChangeDetails: [],
    roleChangeDetailsTruncated: 0,
    forgotten: 1,
    hitsPruned: 3,
    vacuumed: true,
    warnings: [],
  }
  const holder: { db?: DatabaseSync } = {}
  let calls = 0
  const scheduler: DreamSchedulerLike = {
    isRunning: () => false,
    async runNow(): Promise<DreamStats> {
      calls += 1
      holder.db!
        .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
        .run(stats.ranAt, stats.ranAt + 40, 'manual', JSON.stringify(stats))
      return stats
    },
  }
  const fixture = makeFixture({ scheduler })
  holder.db = fixture.db
  try {
    const result = await fixture.remote.dreamRun({ trigger: 'manual' })
    assert.equal(result.ok, true)
    assert.equal(calls, 1)
    assert.equal(typeof result.runId, 'number')
    assert.deepEqual(result.stats, stats)
    const audit = fixture.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'dream.run' ORDER BY id DESC LIMIT 1")
      .get() as { detail: string }
    assert.deepEqual(JSON.parse(audit.detail), {
      trigger: 'manual',
      ok: true,
      tierChanges: 2,
      forgotten: 1,
      hitsPruned: 3,
    })
  } finally {
    fixture.db.close()
  }
})

test('dreamRun bounds warning counts in the returned stats copy', async () => {
  const warning = (index: number): string => `warning ${index}`
  const stats: DreamStats = {
    ranAt: 1_800_000_000_500,
    tierChanges: 0,
    roleChanges: 0,
    roleChangeDetails: [],
    roleChangeDetailsTruncated: 0,
    forgotten: 0,
    hitsPruned: 0,
    vacuumed: false,
    warnings: Array.from({ length: 9 }, (_value, index) => warning(index)),
    semantic: {
      merges: 0,
      mergeCandidates: 0,
      superseded: 0,
      summarized: 0,
      llmCalls: 0,
      errors: Array.from({ length: 8 }, (_value, index) => `error ${index}`),
      warnings: Array.from({ length: 8 }, (_value, index) => warning(index)),
      warningsTruncated: 0,
      projectIndexed: 0,
      aborted: false,
      truncated: false,
    },
  }
  const fixture = makeFixture({
    scheduler: {
      isRunning: () => false,
      async runNow() {
        return stats
      },
    },
  })
  try {
    const result = await fixture.remote.dreamRun({ trigger: 'manual' })
    assert.equal(result.ok, true)
    assert.equal(result.stats!.warnings.length, 5)
    assert.equal(result.stats!.semantic!.warnings.length, 5)
    assert.equal(result.stats!.semantic!.errors.length, 5)
    // The scheduler's own object is not mutated.
    assert.equal(stats.warnings.length, 9)
  } finally {
    fixture.db.close()
  }
})

test('dreamRun reports busy, disabled, unavailable and invalid triggers without running', async () => {
  let calls = 0
  const busyFixture = makeFixture({
    scheduler: {
      isRunning: () => true,
      async runNow() {
        calls += 1
        return null
      },
    },
  })
  try {
    assert.deepEqual(await busyFixture.remote.dreamRun({}), { ok: false, busy: true })
    assert.equal(calls, 0)
  } finally {
    busyFixture.db.close()
  }

  const disabledDir = makeDataDir()
  const disabledFixture = makeFixture({
    dir: disabledDir,
    config: Config({ dataDir: disabledDir, dream: { enabled: false } }),
  })
  try {
    assert.deepEqual(await disabledFixture.remote.dreamRun({}), {
      ok: false,
      error: 'dream-disabled',
    })
  } finally {
    disabledFixture.db.close()
  }

  const unavailable = makeFixture()
  try {
    assert.deepEqual(await unavailable.remote.dreamRun({}), {
      ok: false,
      error: 'dream-unavailable',
    })
    await assert.rejects(
      () => unavailable.remote.dreamRun({ trigger: 'sometimes' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    unavailable.db.close()
  }

  const failed = makeFixture({
    scheduler: {
      isRunning: () => false,
      async runNow() {
        return null
      },
    },
  })
  try {
    assert.deepEqual(await failed.remote.dreamRun({}), { ok: false, error: 'dream-failed' })
  } finally {
    failed.db.close()
  }
})

test('dreamHistory returns bounded run reports with a stats summary', async () => {
  const fixture = makeFixture()
  try {
    const stats = {
      ranAt: 1000,
      tierChanges: 4,
      roleChanges: 5,
      roleChangeDetails: [],
      roleChangeDetailsTruncated: 0,
      forgotten: 2,
      hitsPruned: 6,
      vacuumed: true,
      warnings: ['a warning'],
      semantic: {
        merges: 1,
        superseded: 0,
        summarized: 2,
        llmCalls: 3,
        errors: [],
        warnings: [],
        warningsTruncated: 0,
        projectIndexed: 0,
        aborted: false,
        truncated: false,
      },
    }
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(1000, 1100, 'manual', JSON.stringify(stats))
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger) VALUES (?, ?, ?)')
      .run(2000, null, 'idle')
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, errors) VALUES (?, ?, ?, ?)')
      .run(3000, 3200, 'daily', JSON.stringify({ message: 'x'.repeat(1000) }))

    const history = await fixture.remote.dreamHistory({ limit: 2 })
    assert.equal(history.items.length, 2)
    const [latest, previous] = history.items
    assert.equal(latest!.id, 3)
    assert.equal(latest!.trigger, 'daily')
    assert.equal(latest!.startedAt, 3000)
    assert.equal(latest!.finishedAt, 3200)
    assert.equal(latest!.durationMs, 200)
    assert.equal(latest!.ok, false)
    assert.equal(latest!.stats, null)
    assert.ok(latest!.errors !== null && latest!.errors!.length <= 320)
    assert.equal(previous!.trigger, 'idle')
    assert.equal(previous!.finishedAt, null)
    assert.equal(previous!.durationMs, null)
    assert.equal(previous!.ok, false)

    const all = await fixture.remote.dreamHistory({ limit: 999 })
    assert.equal(all.items.length, 3)
    assert.equal(all.items.length, 3)
    assert.equal(all.items[2]!.durationMs, 100)
    assert.equal(all.items[2]!.ok, true)
    assert.deepEqual(all.items[2]!.stats, {
      tierChanges: 4,
      roleChanges: 5,
      roleChangeDetails: [],
      roleChangeDetailsTruncated: 0,
      forgotten: 2,
      hitsPruned: 6,
      vacuumed: true,
      warnings: ['a warning'],
      semantic: {
        merges: 1,
        mergeCandidates: 0,
        superseded: 0,
        summarized: 2,
        llmCalls: 3,
        projectIndexed: 0,
        aborted: false,
        truncated: false,
        warnings: [],
        errors: [],
      },
    })
    await assert.rejects(
      () => fixture.remote.dreamHistory({ limit: 'many' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    fixture.db.close()
  }
})

test('dreamHistory projects the merge-candidate report and defaults old runs to zero', async () => {
  const fixture = makeFixture()
  try {
    const base = {
      ranAt: 1000,
      tierChanges: 0,
      roleChanges: 0,
      roleChangeDetails: [],
      roleChangeDetailsTruncated: 0,
      forgotten: 0,
      hitsPruned: 0,
      vacuumed: false,
      warnings: [],
      semantic: {
        merges: 1,
        superseded: 0,
        summarized: 0,
        llmCalls: 0,
        projectIndexed: 0,
        aborted: false,
        truncated: false,
        warnings: [],
        errors: [],
        warningsTruncated: 0,
      },
    }
    // A run written by this build carries the count; a run stored before Task 7
    // has no such field and must still project.
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(1000, 1100, 'manual', JSON.stringify({ ...base, semantic: { ...base.semantic, mergeCandidates: 7 } }))
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(2000, 2100, 'daily', JSON.stringify(base))

    const history = await fixture.remote.dreamHistory({ limit: 10 })
    assert.equal(history.items[0]!.stats!.semantic!.mergeCandidates, 0, 'a run without the field reports 0')
    assert.equal(history.items[1]!.stats!.semantic!.mergeCandidates, 7, 'the merge report reaches the view')
  } finally {
    fixture.db.close()
  }
})

test('dreamHistory projects the semantic model route only when the run stored one', async () => {
  const fixture = makeFixture()
  try {
    const base = {
      ranAt: 1000,
      tierChanges: 0,
      roleChanges: 0,
      roleChangeDetails: [],
      roleChangeDetailsTruncated: 0,
      forgotten: 0,
      hitsPruned: 0,
      vacuumed: false,
      warnings: [],
      semantic: {
        merges: 0,
        superseded: 0,
        summarized: 0,
        llmCalls: 2,
        projectIndexed: 0,
        aborted: false,
        truncated: false,
        warnings: [],
        errors: [],
        warningsTruncated: 0,
      },
    }
    // A v0.3.0 run already stores the resolved route; a run written before that
    // field existed must not be given a made-up one, and a half-written route
    // (empty model) is not a route either.
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(1000, 1100, 'manual', JSON.stringify({
        ...base,
        semantic: { ...base.semantic, route: { provider: 'deepseek', model: 'deepseek-flash' } },
      }))
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(2000, 2100, 'daily', JSON.stringify(base))
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(3000, 3100, 'idle', JSON.stringify({
        ...base,
        semantic: { ...base.semantic, route: { provider: 'deepseek', model: '' } },
      }))

    const history = await fixture.remote.dreamHistory({ limit: 10 })
    assert.equal(Object.hasOwn(history.items[0]!.stats!.semantic!, 'route'), false, 'a half-written route is not projected')
    assert.equal(Object.hasOwn(history.items[1]!.stats!.semantic!, 'route'), false, 'a run stored before the route existed must not project one')
    assert.deepEqual(history.items[2]!.stats!.semantic!.route, {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
  } finally {
    fixture.db.close()
  }
})

test('health reports database, count, vault, dream, provider, alert and hit state', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    addMemory(fixture, 'Indexed project file', { kind: 'project_index', scope: 'project', projectKey: '/work/beta' })
    fixture.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, stats) VALUES (?, ?, ?, ?)')
      .run(5000, 5100, 'manual', '{}')
    // Hits on active memories make the recent-hit list; the archived row's hit
    // must stay out of the health view.
    recordHit(fixture.db, ids.globalId, 'tool', { now: 6000 })
    recordHit(fixture.db, ids.projectId, 'inject', { now: 7000 })
    recordHit(fixture.db, ids.archivedId, 'tool', { now: 8000 })

    const health = await fixture.remote.health()
    assert.ok(health.dbBytes > 0)
    assert.equal(typeof health.walBytes, 'number')
    assert.equal(health.counts.memories, 4)
    assert.deepEqual(health.counts.byTier, { 1: 0, 2: 4, 3: 0 })
    assert.equal(health.counts.byStatus.active, 3)
    assert.equal(health.counts.byStatus.archived, 1)
    assert.equal(health.counts.projectIndex, 1)
    assert.equal(health.vault.enabled, true)
    assert.equal(health.vault.initialized, false)
    assert.equal(health.vault.unlocked, false)
    assert.equal(health.vault.entryCount, 0)
    assert.equal(health.vault.lostKeyfile, false)
    assert.deepEqual(health.dream.lastRun, {
      at: 5000,
      trigger: 'manual',
      ok: true,
      durationMs: 100,
    })
    assert.deepEqual(health.providers, {
      embedding: { configured: false },
      rerank: { configured: false },
      extraction: { configured: true },
    })
    assert.deepEqual(
      health.alerts.map((alert) => [alert.code, alert.severity]),
      [
        ['embedding-not-configured', 'warn'],
        ['rerank-not-configured', 'warn'],
      ],
    )
    assert.deepEqual(health.recentHits, [
      { id: ids.projectId, l0: 'Beta project decision', at: 7000, kind: 'inject' },
      { id: ids.globalId, l0: 'Alpha global fact', at: 6000, kind: 'tool' },
    ])
  } finally {
    fixture.db.close()
  }

  const configuredDir = makeDataDir()
  const configured = makeFixture({
    dir: configuredDir,
    config: Config({
      dataDir: configuredDir,
      embedding: { enabled: true, baseURL: 'https://example.invalid/v1', model: 'embed-1' },
      rerank: { enabled: true, baseURL: 'https://example.invalid/rerank', protocol: 'tei' },
      extraction: { enabled: true, provider: 'fake', model: 'extract-1' },
    }),
  })
  try {
    const healthy = await configured.remote.health()
    assert.deepEqual(healthy.providers, {
      embedding: { configured: true },
      rerank: { configured: true },
      extraction: { configured: true },
    })
    assert.deepEqual(healthy.alerts, [], 'a fully configured healthy store has no alert')
    assert.deepEqual(healthy.recentHits, [])
  } finally {
    configured.db.close()
  }

  // Degraded store: lost keyfile over an entry, a failed dream run and both
  // size thresholds crossed. The WAL file is made sparse in a directory that
  // only serves the size probe, so the live database is untouched.
  const dataDir = makeDataDir()
  const probeDir = makeDataDir()
  const degraded = makeFixture({ dir: dataDir, config: Config({ dataDir: probeDir, embedding: { enabled: true, baseURL: 'https://example.invalid/v1', model: 'embed-1' }, rerank: { enabled: true, baseURL: 'https://example.invalid/rerank', protocol: 'tei' } }) })
  const original = degraded.db.prepare.bind(degraded.db)
  try {
    degraded.db
      .prepare(
        `INSERT INTO vault_entries
           (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta, fingerprint, allowlist, auto)
         VALUES ('lost-entry', 'lost', X'00', X'00', X'00', 1, 1, NULL, 0, NULL, NULL, '[]', 0)`,
      )
      .run()
    degraded.db
      .prepare('INSERT INTO dream_runs (started_at, finished_at, trigger, errors) VALUES (?, ?, ?, ?)')
      .run(9000, 9100, 'daily', JSON.stringify({ message: 'dream boom' }))
    const walPath = join(probeDir, 'memory.db-wal')
    writeFileSync(walPath, '')
    truncateSync(walPath, 65 * 1024 * 1024)
    degraded.db.prepare = ((sql: string) => {
      if (sql === 'PRAGMA page_count') return { get: () => ({ page_count: 60_000 }) }
      if (sql === 'PRAGMA page_size') return { get: () => ({ page_size: 4096 }) }
      return original(sql)
    }) as typeof degraded.db.prepare

    const health = await degraded.remote.health()
    assert.ok(health.dbBytes > 200 * 1024 * 1024)
    assert.ok(health.walBytes > 64 * 1024 * 1024)
    assert.deepEqual(
      health.alerts.map((alert) => [alert.code, alert.severity]),
      [
        ['vault-lost-keyfile', 'error'],
        ['dream-last-failed', 'warn'],
        ['db-too-large', 'warn'],
        ['wal-too-large', 'warn'],
      ],
    )
    assert.equal(health.alerts[0]!.detail, '1')
    assert.equal(health.alerts[2]!.detail, String(health.dbBytes))
    assert.equal(health.alerts[3]!.detail, String(health.walBytes))
    assert.equal(JSON.stringify(health).includes('lost-entry'), false, 'no vault entry field leaks')
  } finally {
    degraded.db.prepare = original
    degraded.db.close()
  }
})

test('health counts recent empty extractions and warns when any are recent', async () => {
  const fixture = makeFixture()
  try {
    assert.equal((await fixture.remote.health()).counts.extractEmptyRecent, 0)
    const now = Date.now()
    recordAudit(fixture.db, {
      actor: 'extraction', action: 'extract-empty', at: now - 25 * 60 * 60 * 1000,
      detail: { empty: true },
    })
    const oldOnly = await fixture.remote.health()
    assert.equal(oldOnly.counts.extractEmptyRecent, 0, 'the old observation is outside the 24-hour window')
    assert.equal(oldOnly.alerts.some((alert) => alert.code === 'extract-empty'), false)

    recordAudit(fixture.db, {
      actor: 'extraction', action: 'extract-empty', at: now, detail: { empty: true },
    })
    const warned = await fixture.remote.health()
    assert.equal(warned.counts.extractEmptyRecent, 1)
    assert.deepEqual(
      warned.alerts.find((alert) => alert.code === 'extract-empty'),
      { code: 'extract-empty', severity: 'warn', detail: '1' },
    )
  } finally { fixture.db.close() }
})

test('health caps recent hits at the ten newest active rows', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    for (let index = 1; index <= 12; index += 1) {
      recordHit(fixture.db, ids.globalId, 'tool', { now: index * 1000 })
    }
    const health = await fixture.remote.health()
    assert.equal(health.recentHits.length, 10)
    assert.equal(health.recentHits[0]!.at, 12_000)
    assert.equal(health.recentHits[9]!.at, 3000)
    assert.ok(health.recentHits.every((hit) => hit.id === ids.globalId))
  } finally {
    fixture.db.close()
  }
})

test('health omits hits recorded on archived memories', async () => {
  const fixture = makeFixture()
  try {
    const ids = seed(fixture)
    recordHit(fixture.db, ids.archivedId, 'tool', { now: 5000 })
    const health = await fixture.remote.health()
    assert.deepEqual(health.recentHits, [])
  } finally {
    fixture.db.close()
  }
})

test('health reports a degraded vault protector as a warning alert', async () => {
  const session = makeFakeVaultSession({ initialized: true, unlocked: true })
  Object.defineProperty(session, 'status', {
    value: () => ({
      enabled: true,
      initialized: true,
      unlocked: true,
      protectorKind: 'passphrase',
      degradation: {
        code: 'protector-fallback',
        requested: 'dpapi',
        effective: 'passphrase',
        message: 'degraded',
      },
    }),
  })
  const fixture = makeFixture({ session })
  try {
    const health = await fixture.remote.health()
    const alert = health.alerts.find((item) => item.code === 'vault-degraded')
    assert.ok(alert, 'the degradation is surfaced as an alert')
    assert.equal(alert!.severity, 'warn')
    assert.equal(alert!.detail, undefined)
    assert.equal(health.vault.lostKeyfile, false)
  } finally {
    fixture.db.close()
  }
})

test('vaultStatus reports lostKeyfile only when the key file is absent', async () => {
  const present = makeFixture({ initialized: true, unlocked: true })
  try {
    present.db
      .prepare(
        `INSERT INTO vault_entries
           (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta, fingerprint, allowlist, auto)
         VALUES ('present-entry', 'present', X'00', X'00', X'00', 1, 1, NULL, 0, NULL, NULL, '[]', 0)`,
      )
      .run()
    const status = await present.remote.vaultStatus()
    assert.equal(status.entryCount, 1)
    assert.equal(status.lostKeyfile, false, 'a present key file is never "lost"')
  } finally {
    present.db.close()
  }

  const absent = makeFixture({ initialized: true, unlocked: false })
  try {
    // Hide the key file from the session while the store still holds an entry.
    Object.defineProperty(absent.session, 'status', {
      value: () => ({ enabled: true, initialized: false, unlocked: false }),
    })
    absent.db
      .prepare(
        `INSERT INTO vault_entries
           (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta, fingerprint, allowlist, auto)
         VALUES ('absent-entry', 'absent', X'00', X'00', X'00', 1, 1, NULL, 0, NULL, NULL, '[]', 0)`,
      )
      .run()
    const status = await absent.remote.vaultStatus()
    assert.equal(status.entryCount, 1)
    assert.equal(status.lostKeyfile, true)
  } finally {
    absent.db.close()
  }
})

test('vaultSetAllowlist rejects malformed hosts with a validation failure', async () => {
  const fixture = makeFixture({ unlocked: true, initialized: true })
  try {
    const added = await fixture.remote.vaultAdd({ label: 'Hosts', secret: 'sk-live-hosts' })
    for (const hosts of [['bad host'], [42], ['example.com', null]]) {
      await assert.rejects(
        () => fixture.remote.vaultSetAllowlist({ id: added.id, hosts }),
        (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
      )
    }
    // Nothing was written by the rejected calls.
    assert.deepEqual((await fixture.remote.vaultList()).items[0]!.allowlist, [])
  } finally {
    fixture.db.close()
  }
})

test('vaultSetAllowlist reports vault-disabled without touching the store', async () => {
  const fixture = makeFixture({ session: makeFakeVaultSession({ enabled: false }) })
  try {
    await assert.rejects(
      () => fixture.remote.vaultSetAllowlist({ id: 'anything', hosts: ['example.com'] }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-disabled',
    )
  } finally {
    fixture.db.close()
  }
})

test('apply mounts the memory remote over the shared vault runtime and a real database', async () => {
  const dir = makeDataDir()
  const tools = new Map<string, { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }>()
  let unlocked = true
  const runtime: VaultRuntime = {
    cfg: { maxEntryBytes: 65536 },
    dataDir: dir,
    isUnlocked: () => unlocked,
    lock: () => {
      unlocked = false
    },
    sealEntry: (secret: string, _aad: Buffer) => ({
      ciphertext: Buffer.from(`sealed:${secret}`, 'utf8'),
      nonce: Buffer.alloc(12, 1),
      tag: Buffer.alloc(16, 2),
    }),
    openEntry: (blob: { ciphertext: Buffer }) =>
      Buffer.from(blob.ciphertext).toString('utf8').slice('sealed:'.length),
    fingerprint: (secret: string) => createHash('sha256').update(secret).digest('hex'),
  }
  const ctx = new Context()
  ctx.provide('tools', {
    register(tool: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
  })
  ctx.provide('systemPrompt', { section: () => () => {} })
  const fiber = ctx.plugin({
    apply: (child: Context) =>
      apply(
        child,
        Config({
          dataDir: dir,
          dream: { enabled: false },
          extraction: { enabled: false },
          project: { enabled: false },
          vault: { autoCapture: false, keyProtector: 'passphrase' },
        }),
        { vaultRuntime: runtime },
      ),
  })
  try {
    await fiber
    const remote = (ctx as unknown as { get(name: string): unknown }).get('memory') as
      | MemoryRemote
      | undefined
    assert.ok(remote, 'apply registered the memory remote service')

    const status = await remote.vaultStatus()
    assert.equal(status.enabled, true)
    assert.equal(status.initialized, false)
    assert.equal(status.unlocked, true, 'the injected runtime is the session runtime')

    // The vault tool and the Remote entry path share that same runtime.
    const addTool = tools.get('vault_add')
    assert.ok(addTool, 'vault_add is registered')
    await addTool.execute({ label: 'tool token', secret: 'sk-live-tool' }, {})
    assert.equal((await remote.vaultList()).items[0]!.name, 'tool token')
    await remote.vaultAdd({ label: 'ui token', secret: 'sk-live-ui' })
    assert.equal((await remote.vaultList()).items.length, 2)

    // Memories saved through the registered tool are visible to the role board.
    const saveTool = tools.get('memory_save')
    assert.ok(saveTool, 'memory_save is registered')
    await saveTool.execute(
      { scope: 'user', kind: 'fact', l0: 'Wired fact', l1: 'Visible through the remote board' },
      {},
    )
    const board = await remote.roleBoard({})
    assert.equal(board.counts.broad, 1)
    assert.equal(board.columns.broad[0]!.l0, 'Wired fact')

    // A disabled dream schedule is reported in-band instead of running.
    assert.deepEqual(await remote.dreamRun({}), { ok: false, error: 'dream-disabled' })

    // Locking the shared runtime is visible to the remote entry operations too.
    assert.deepEqual(await remote.vaultLock(), { ok: true })
    await assert.rejects(
      () => remote.vaultAdd({ label: 'x', secret: 'y' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-locked',
    )
    const health = await remote.health()
    assert.equal(health.counts.memories, 1)
    assert.equal(health.vault.entryCount, 2)
    assert.deepEqual(health.providers, {
      embedding: { configured: false },
      rerank: { configured: false },
      extraction: { configured: false },
    })
  } finally {
    await fiber.dispose()
  }
})

/** Wait until the vault lists at least `minimum` entries (auto-capture is async). */
async function waitForVaultEntries(
  remote: MemoryRemote,
  minimum: number,
): Promise<Awaited<ReturnType<MemoryRemote['vaultList']>>> {
  const deadline = Date.now() + 5000
  for (;;) {
    const list = await remote.vaultList()
    if (list.items.length >= minimum) return list
    if (Date.now() > deadline) throw new Error('timed out waiting for a captured vault entry')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Cheap scrypt cost for tests that exercise the real passphrase keyguard. */
const FAST_SCRYPT = { N: 16384, r: 8, p: 1 }

test('apply drives the real passphrase keyguard and auto-capture shares its session', async () => {
  const dir = makeDataDir()
  const ctx = new Context()
  const tools = new Map<string, { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }>()
  ctx.provide('tools', {
    register(tool: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
  })
  ctx.provide('systemPrompt', { section: () => () => {} })
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }),
  })
  ctx.provide('llm', {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: '{"memories":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const fiber = ctx.plugin({
    apply: (child: Context) =>
      apply(
        child,
        Config({
          dataDir: dir,
          dream: { enabled: false },
          embedding: { enabled: false },
          rerank: { enabled: false },
          project: { enabled: false },
          extraction: { debounceMs: 5 },
          vault: { keyProtector: 'passphrase', autoCapture: true, autoLockMinutes: 0 },
        }),
        { vaultScrypt: FAST_SCRYPT },
      ),
  })
  const passphrase = 'task 17 production passphrase'
  const keyFile = join(dir, 'vault-key.json')
  try {
    await fiber
    const remote = (ctx as unknown as { get(name: string): unknown }).get('memory') as
      | MemoryRemote
      | undefined
    assert.ok(remote, 'apply registered the memory remote service')

    // First unlock initializes the real keyguard and writes the key file.
    const first = await remote.vaultUnlock({ passphrase })
    assert.deepEqual(first, { ok: true, initialized: true, protectorKind: 'passphrase' })
    assert.equal(existsSync(keyFile), true, 'the first unlock writes the key file')

    // Lock, then a wrong passphrase, then the correct one: the whole production
    // path runs against the real passphrase protector.
    await remote.vaultLock()
    assert.equal((await remote.vaultStatus()).unlocked, false)
    await assert.rejects(
      () => remote.vaultUnlock({ passphrase: 'definitely wrong' }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-wrong-passphrase',
    )
    const second = await remote.vaultUnlock({ passphrase })
    assert.equal(second.ok, true)
    assert.equal(second.initialized, true)
    assert.equal((await remote.vaultStatus()).unlocked, true)

    // Automatic capture uses the same unlocked session: a finished turn that
    // quotes a credential creates an auto-captured entry.
    const secret = 'ghp_task17AutoCaptureSecret0123456789'
    const message = (id: string, role: string, text: string): unknown => ({
      id,
      role,
      content: [{ type: 'text', text }],
    })
    const agent = {
      id: 'agent-1',
      session: {
        id: 'session-vault',
        header: {},
        deriveMessages: () => [
          message('m1', 'user', `here is my token ${secret}`),
          message('m2', 'assistant', 'noted'),
        ],
      },
    }
    ;(ctx as unknown as { emit(event: string, payload: unknown): void }).emit(
      'agent/turn-stopping',
      { agent, turn: 1, signal: new AbortController().signal },
    )
    const list = await waitForVaultEntries(remote, 1)
    assert.equal(list.items.length, 1)
    assert.equal(list.items[0]!.auto, true, 'the entry came from auto-capture')
    assert.equal(JSON.stringify(list).includes(secret), false)

    // The captured entry opens under the same session (a second keyguard
    // instance would still be locked here).
    const capturedId = list.items[0]!.id
    assert.deepEqual(await remote.vaultRotate({ id: capturedId }), { ok: true, id: capturedId })

    // Lost key file over an existing entry: the production path must refuse to
    // initialize and must not write a replacement key file.
    await remote.vaultLock()
    rmSync(keyFile)
    assert.equal((await remote.vaultStatus()).lostKeyfile, true)
    await assert.rejects(
      () => remote.vaultUnlock({ passphrase }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-not-initialized',
    )
    assert.equal(existsSync(keyFile), false, 'no replacement key file was written')
    const stored = openDb(dir)
    try {
      assert.equal(
        (stored.prepare('SELECT COUNT(*) AS total FROM vault_entries').get() as { total: number })
          .total,
        1,
        'the ciphertext survived the refused re-initialization',
      )
    } finally {
      stored.close()
    }
    assert.equal(typeof tools.get('memory_save'), 'object')
  } finally {
    await fiber.dispose()
  }
})

/** Load the generated page chunk with a recording `createElement`. */
async function loadPagesWithRecorder(): Promise<{
  shared: Record<string, any>
  settings: Record<string, any>
  roles: Record<string, any>
  vault: Record<string, any>
  dream: Record<string, any>
  memories: Record<string, any>
}> {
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
    await import(`${chunkUrl.href}?probe=pages-${Date.now()}`)
    const registration = registrations[0]
    if (registration === undefined) throw new Error('no chunk registration was captured')
    const createElement = (
      type: unknown,
      props: Record<string, any> | null,
      ...children: unknown[]
    ): RecordedElement => ({ type, props: props ?? {}, children })
    return registration.factory((specifier: unknown) => {
      if (specifier === 'react') return { createElement }
      throw new Error(`unexpected chunk require ${String(specifier)}`)
    }) as never
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).window
  }
}

test('shared tabs expose the tablist contract and keyboard navigation', async () => {
  const pages = await loadPagesWithRecorder()
  const changed: string[] = []
  let prevented = 0
  const t = (key: string): string => key
  const tabs = [
    { key: 'memories', labelKey: 'tabMemories' },
    { key: 'roles', labelKey: 'tabRoles' },
    { key: 'vault', labelKey: 'tabVault' },
    { key: 'dream', labelKey: 'tabDream' },
  ]
  const bar = pages.shared.Tabs({
    t,
    tabs,
    active: 'roles',
    onChange: (key: string) => changed.push(key),
    idPrefix: 'memory',
  }) as RecordedElement
  assert.equal(bar.type, 'div')
  assert.equal(bar.props.role, 'tablist')
  assert.equal(bar.props['aria-label'], 'tabsLabel')
  const buttons = bar.children as RecordedElement[]
  assert.equal(buttons.length, 4)
  const active = buttons[1]!
  assert.equal(active.props.role, 'tab')
  assert.equal(active.props['aria-selected'], true)
  assert.equal(active.props['aria-controls'], 'memory-panel-roles')
  assert.equal(active.props.tabIndex, 0)
  assert.equal(buttons[0]!.props.tabIndex, -1)
  assert.equal(active.children[0], 'tabRoles')
  // Exactly one tab carries the indicator: the base style always sets an
  // explicit color, and the active style is the only one that changes it.
  assert.equal(active.props.style.borderBottomColor, 'var(--dsw-alias-label-primary)')
  for (const inactive of [buttons[0]!, buttons[2]!, buttons[3]!]) {
    assert.equal(inactive.props.style.borderBottomColor, 'transparent')
    assert.equal(inactive.props.style.fontWeight, undefined)
  }

  const press = (key: string): void => {
    bar.props.onKeyDown({ key, preventDefault: () => (prevented += 1) })
  }
  press('ArrowRight')
  press('ArrowLeft')
  press('Home')
  press('End')
  press('Tab')
  press('a')
  assert.deepEqual(changed, ['vault', 'memories', 'memories', 'dream'])
  assert.equal(prevented, 4)

  buttons[3]!.props.onClick()
  assert.deepEqual(changed, ['vault', 'memories', 'memories', 'dream', 'dream'])
})

test('callRemote reports the localized unavailable state when the namespace never mounts', async () => {
  const pages = await loadPagesWithRecorder()
  const t = (key: string): string => key
  await assert.rejects(
    () => pages.shared.callRemote({ memory: undefined }, Promise.resolve(), 'getSettings', [], t),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { code?: string }).code === 'memory/remote-unavailable' &&
      error.message === 'remoteUnavailable',
  )
})

test('the model configuration sections cover every editable model setting', async () => {
  const pages = await loadPagesWithRecorder()
  const sections = pages.settings.MUTABLE_SECTIONS as Array<{
    id: string
    apiKey?: { refPath: string; defaultRef: string }
    fields: Array<{ path: string; kind: string; viewPath?: string }>
  }>
  assert.deepEqual(
    sections.map((section) => section.id),
    ['embedding', 'rerank', 'extraction', 'injection', 'retrieval', 'project', 'dream'],
  )
  // The draft is keyed by config paths, but the model fields live under the
  // `models` container of the settings view.
  for (const section of sections.slice(0, 3)) {
    for (const field of section.fields) {
      assert.equal(field.viewPath, `models.${field.path}`, `the view path of ${field.path}`)
    }
  }
  for (const section of sections.slice(3)) {
    assert.equal(
      section.fields.every((field) => field.viewPath === undefined),
      true,
      `${section.id} fields keep their top-level view path`,
    )
  }
  const paths = sections.flatMap((section) => section.fields.map((field) => field.path)).sort()
  assert.deepEqual(paths, [...MUTABLE_SETTINGS_PATHS].sort())
  // The key rows point at the config field that names the reference, and their
  // fallback names satisfy the DSH credential reference grammar.
  const embedding = sections.find((section) => section.id === 'embedding')!
  const rerank = sections.find((section) => section.id === 'rerank')!
  assert.equal(embedding.apiKey?.refPath, 'embedding.apiKeyRef')
  assert.equal(rerank.apiKey?.refPath, 'rerank.apiKeyRef')
  for (const ref of [embedding.apiKey?.defaultRef, rerank.apiKey?.defaultRef]) {
    assert.match(String(ref), /^[A-Za-z_][A-Za-z0-9_]*$/)
  }
  const kinds = new Set(sections.flatMap((section) => section.fields.map((field) => field.kind)))
  for (const kind of ['boolean', 'select', 'text', 'number', 'clock']) {
    assert.equal(kinds.has(kind), true, `the ${kind} control is used`)
  }
})

test('the settings page draft round-trips the real Host settings view', async () => {
  const fixture = makeFixture()
  try {
    const before = await fixture.remote.getSettings()
    const pages = await loadPagesWithRecorder()
    const draft = pages.settings.draftOf(
      before as unknown as Record<string, unknown>,
    ) as Record<string, unknown>
    // Every editable field is read out of the view: model fields come from the
    // `models` container, so a missing mapping would leave the form blank.
    for (const path of MUTABLE_SETTINGS_PATHS) {
      assert.notEqual(draft[path], undefined, `the draft carries ${path}`)
    }
    assert.deepEqual(Object.keys(draft).sort(), [...MUTABLE_SETTINGS_PATHS].sort())

    // Change one field per model section and save the complete draft exactly as
    // the page's Save button does; every unchanged field must round-trip too.
    draft['embedding.model'] = 'embedded-model'
    draft['rerank.topN'] = 7
    draft['extraction.temperature'] = 0.4
    const result = await fixture.remote.setSettings(draft)
    assert.deepEqual(result.rejected, [])
    assert.deepEqual(result.applied.sort(), [...MUTABLE_SETTINGS_PATHS].sort())

    const after = await fixture.remote.getSettings()
    assert.equal(after.models.embedding.model, 'embedded-model')
    assert.equal(after.models.embedding.protocol, before.models.embedding.protocol)
    assert.equal(after.models.embedding.dimensions, before.models.embedding.dimensions)
    assert.equal(after.models.rerank.topN, 7)
    assert.equal(after.models.rerank.blendWeight, before.models.rerank.blendWeight)
    assert.equal(after.models.extraction.temperature, 0.4)
    assert.equal(after.models.extraction.model, before.models.extraction.model)
  } finally {
    fixture.db.close()
  }
})

test('the key rows store a credential through the remote without echoing it', async () => {
  const pages = await loadPagesWithRecorder()
  const t = (key: string): string => key
  const calls: Array<[string, string]> = []
  const remote = {
    credentials: {
      async set(ref: string, value: string): Promise<undefined> {
        calls.push([ref, value])
        return undefined
      },
    },
  }
  assert.deepEqual(await pages.settings.saveCredential(remote, 'MEMORY_EMBEDDING_API_KEY', '  sk-live  ', t), {
    ok: true,
  })
  assert.deepEqual(calls, [['MEMORY_EMBEDDING_API_KEY', 'sk-live']])

  // An empty key never reaches the Host.
  assert.deepEqual(await pages.settings.saveCredential(remote, 'REF', '   ', t), {
    ok: false,
    message: 'apiKeyRequired',
  })
  assert.equal(calls.length, 1)

  // A host without the credentials namespace reports localized copy.
  assert.deepEqual(await pages.settings.saveCredential({}, 'REF', 'sk', t), {
    ok: false,
    message: 'apiKeyUnavailable',
  })

  // The host rejection message is shown verbatim; an invalid reference is mapped.
  assert.deepEqual(
    await pages.settings.saveCredential(
      { credentials: { set: async () => ({ ok: false, error: { message: 'rejected by host' } }) } },
      'REF',
      'sk',
      t,
    ),
    { ok: false, message: 'rejected by host' },
  )
  const invalidRef = Object.assign(new Error('bad'), { code: 'gateway/bad-request' })
  assert.deepEqual(
    await pages.settings.saveCredential(
      {
        credentials: {
          set: async () => {
            throw invalidRef
          },
        },
      },
      'REF',
      'sk',
      t,
    ),
    { ok: false, message: 'apiKeyRefInvalid' },
  )
})

test('advanced pages expose localization and formatting helpers', async () => {
  const pages = await loadPagesWithRecorder()
  const reasons: Record<string, string> = {
    'promote-hits': 'roleReasonPromoteHits',
    'core-idle': 'roleReasonCoreIdle',
    'core-expired': 'roleReasonCoreExpired',
    'project-idle': 'roleReasonProjectIdle',
  }
  for (const [reason, key] of Object.entries(reasons)) {
    assert.equal(pages.roles.reasonKey(reason), key)
  }
  assert.equal(pages.roles.reasonKey('unknown-reason'), null)
  const idT = (key: string): string => key
  assert.equal(pages.roles.roleLabel(idT, 'core'), 'roleCore')
  assert.equal(pages.roles.roleLabel(idT, 'thread'), 'roleThread')
  assert.equal(pages.roles.roleLabel(idT, 'nope'), 'nope')
  assert.equal(pages.roles.pinModeLabel(idT, 'permanent'), 'pinModePermanent')
  assert.equal(pages.roles.pinModeLabel(idT, 'decaying'), 'pinModeDecaying')
  assert.equal(pages.roles.pinModeLabel(idT, 'odd'), 'odd')

  const vaultErrors: Record<string, string> = {
    'vault-wrong-passphrase': 'vaultErrorWrongPassphrase',
    'vault-device-mismatch': 'vaultErrorDeviceMismatch',
    'vault-disabled': 'vaultErrorDisabled',
    'vault-not-initialized': 'vaultErrorNotInitialized',
    'vault-protector-failed': 'vaultErrorProtectorFailed',
    'vault-locked': 'vaultErrorLocked',
    'vault-not-found': 'vaultErrorNotFound',
    'memory/invalid-input': 'invalidInput',
  }
  for (const [code, key] of Object.entries(vaultErrors)) {
    assert.equal(pages.vault.vaultErrorKey(code), key)
  }
  assert.equal(pages.vault.vaultErrorKey('something-else'), null)

  const alerts: Record<string, string> = {
    'vault-degraded': 'alertVaultDegraded',
    'vault-lost-keyfile': 'alertVaultLostKeyfile',
    'embedding-not-configured': 'alertEmbeddingNotConfigured',
    'rerank-not-configured': 'alertRerankNotConfigured',
    'extraction-not-configured': 'alertExtractionNotConfigured',
    'dream-last-failed': 'alertDreamLastFailed',
    'db-too-large': 'alertDbTooLarge',
    'wal-too-large': 'alertWalTooLarge',
  }
  for (const [code, key] of Object.entries(alerts)) {
    assert.equal(pages.dream.alertKey(code), key)
  }
  assert.equal(pages.dream.alertKey('something-else'), null)
  assert.equal(
    pages.dream.alertDetail(idT, { code: 'db-too-large', severity: 'warn', detail: String(2 * 1024 * 1024) }),
    ' · 2.0 MB',
  )
  assert.equal(
    pages.dream.alertDetail(idT, { code: 'vault-lost-keyfile', severity: 'error', detail: '3' }),
    ' · vaultEntryCount: 3',
  )
  assert.equal(pages.dream.alertDetail(idT, { code: 'embedding-not-configured', severity: 'warn' }), '')

  assert.equal(pages.dream.formatBytes(0), '0 B')
  assert.equal(pages.dream.formatBytes(999), '999 B')
  assert.equal(pages.dream.formatBytes(1536), '1.5 KB')
  assert.equal(pages.dream.formatBytes(1024 * 1024), '1.0 MB')
  assert.equal(pages.dream.formatBytes(Number.NaN), '—')
})

test('UI body writes redact secrets before storage', async () => {
  const fixture = makeFixture()
  try {
    const secret = 'sk-proj-UI_SECRET_MARKER_0123456789'
    const id = saveMemory(fixture.db, { scope: 'user', kind: 'fact', l0: 'before', l1: 'before' })
    await fixture.remote.updateMemory({ id, l0: `key ${secret}`, l1: `detail ${secret}`, l2: `body ${secret}` })
    const row = getMemory(fixture.db, id)!
    assert.match(row.l0, /\[REDACTED:/)
    assert.match(row.l1, /\[REDACTED:/)
    assert.match(row.l2!, /\[REDACTED:/)
    assert.doesNotMatch(JSON.stringify(row), /UI_SECRET_MARKER/)
  } finally { fixture.db.close() }
})

test('UI cannot overwrite existing original evidence', async () => {
  const fixture = makeFixture()
  try {
    const id = saveMemory(fixture.db, {
      scope: 'user', kind: 'fact', l0: 'summary', l1: 'detail', l2: 'immutable evidence',
      provenance: { evidenceId: 'EVD-ui-1', grounding: 'immutable evidence' },
    })
    await assert.rejects(() => fixture.remote.updateMemory({ id, l2: 'replacement evidence' }), /immutable/)
    assert.equal(getMemory(fixture.db, id)?.l2, 'immutable evidence')
  } finally {
    fixture.db.close()
  }
})

test('UI cross-family kind changes clear authority but preserve evidence identity', async () => {
  const fixture = makeFixture()
  try {
    const id = saveMemory(fixture.db, {
      scope: 'user', kind: 'decision', l0: 'decision', l1: 'summary', basis: 'user',
      provenance: { evidenceId: 'EVD-1', decisionId: 'DEC-1', grounding: 'quote', speakerEvidence: 'quote', speaker: 'user' },
    })
    await fixture.remote.updateMemory({ id, kind: 'fact' })
    const row = getMemory(fixture.db, id)!
    const stored = fixture.db.prepare('SELECT basis FROM memories WHERE id = ?').get(id) as { basis: string | null }
    assert.equal(stored.basis, null)
    assert.equal((row.provenance as any).grounding, undefined)
    assert.equal((row.provenance as any).speakerEvidence, undefined)
    assert.equal((row.provenance as any).evidenceId, 'EVD-1')
    await assert.rejects(() => fixture.remote.updateMemory({ id, kind: 'decision', l2: 'rewrite evidence' }), /immutable/)
  } finally { fixture.db.close() }
})

test('UI refuses fact/event promotion to decision without changing authority', async () => {
  const fixture = makeFixture()
  try {
    for (const kind of ['fact', 'event'] as const) {
      const id = saveMemory(fixture.db, {
        scope: 'user', kind, l0: `${kind} candidate`, l1: 'summary', basis: 'user',
        provenance: { evidenceId: 'EVD-legacy', grounding: 'original quote', speaker: 'user' },
      })
      await assert.rejects(
        () => fixture.remote.updateMemory({ id, kind: 'decision' }),
        (error: unknown) => error instanceof RemoteError && error.code === 'memory/invalid-input',
      )
      const row = getMemory(fixture.db, id)!
      const stored = fixture.db.prepare('SELECT basis FROM memories WHERE id = ?').get(id) as { basis: string | null }
      assert.equal(row.kind, kind)
      assert.equal(stored.basis, 'user')
      assert.equal((row.provenance as any).grounding, 'original quote')
    }
  } finally { fixture.db.close() }
})

test('UI kind policy refuses machine kinds and pinned cross-family changes', async () => {
  const fixture = makeFixture()
  try {
    const factId = saveMemory(fixture.db, { scope: 'user', kind: 'fact', l0: 'fact', l1: 'summary' })
    fixture.db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(factId)
    await assert.rejects(() => fixture.remote.updateMemory({ id: factId, kind: 'event' }), /pinned/)
    assert.equal(getMemory(fixture.db, factId)!.kind, 'fact')
    await fixture.remote.updateMemory({ id: factId, kind: 'preference' })
    assert.equal(getMemory(fixture.db, factId)!.kind, 'preference', 'same-family edits remain available')

    const indexId = saveMemory(fixture.db, {
      scope: 'project', projectKey: 'e:/repo', kind: 'project_index', l0: 'index', l1: 'summary',
    })
    await assert.rejects(() => fixture.remote.updateMemory({ id: indexId, kind: 'fact' }), /machine-managed/)
    await assert.rejects(() => fixture.remote.updateMemory({ id: factId, kind: 'project_index' }), /machine-managed/)

    const decisionId = saveMemory(fixture.db, { scope: 'user', kind: 'decision', l0: 'decision', l1: 'summary' })
    await assert.rejects(() => fixture.remote.updateMemory({ id: decisionId, kind: 'event' }), /fact or preference/)
    await fixture.remote.updateMemory({ id: decisionId, kind: 'preference' })
    assert.equal(getMemory(fixture.db, decisionId)!.kind, 'preference')
  } finally { fixture.db.close() }
})

test('UI summary edits leave legacy rows without fabricated revision metadata', async () => {
  const fixture = makeFixture()
  try {
    const id = saveMemory(fixture.db, {
      scope: 'user', kind: 'fact', l0: 'legacy', l1: 'old overview', provenance: { sessionId: 'legacy-session' },
    })
    await fixture.remote.updateMemory({ id, l0: 'edited legacy', l1: 'new overview' })
    assert.deepEqual(getMemory(fixture.db, id)!.provenance, { sessionId: 'legacy-session' })
  } finally { fixture.db.close() }
})

test('UI summary edits use the evidence revision helper and preserve original evidence', async () => {
  const fixture = makeFixture()
  try {
    const ids = createDecisionEvidenceIds()
    const provenance = buildMemoryProvenance({
      ...ids,
      evidence: { text: 'Use journald', quote: 'journald' },
      summaryModel: 'extractor',
      summaryUpdatedAt: 1000,
    })
    const id = saveMemory(fixture.db, {
      scope: 'user', kind: 'decision', l0: 'Use journald', l1: 'old overview', l2: 'Use journald',
      tags: ['old'], provenance,
    })
    await fixture.remote.updateMemory({ id, l0: 'Use journald everywhere', l1: 'new overview', tags: ['new'] })
    const row = getMemory(fixture.db, id)!
    const revised = row.provenance as Record<string, unknown>
    assert.equal(row.l2, 'Use journald')
    assert.equal(revised.evidenceId, ids.evidenceId)
    assert.equal(revised.decisionId, ids.decisionId)
    assert.equal(revised.summaryRevision, 2)
    assert.equal(revised.summaryModel, 'ui')
    assert.equal(revised.summaryPreviousHash, hashMemorySummary({
      l0: 'Use journald', l1: 'old overview', tags: ['old'],
    }))
  } finally { fixture.db.close() }
})

test('UI backup import redacts secrets without corrupting evidence identifiers', async () => {
  const source = makeFixture()
  const target = makeFixture()
  const secret = 'sk-proj-IMPORT_SECRET_MARKER_0123456789'
  try {
    const ids = createDecisionEvidenceIds()
    const id = saveMemory(source.db, {
      scope: 'user', kind: 'fact', l0: `key ${secret}`, l1: `overview ${secret}`,
      l2: `evidence ${secret}`, tags: [`tag-${secret}`],
      provenance: buildMemoryProvenance({
        ...ids,
        evidence: { text: `quote ${secret}`, quote: `quote ${secret}` },
      }),
    })
    const backup = await exportJson(source.db, { pretty: true })
    await target.remote.importBackup({ text: backup.text, strategy: 'merge' })
    const row = getMemory(target.db, id)!
    assert.match(row.l0, /\[REDACTED:/)
    assert.match(row.l1, /\[REDACTED:/)
    assert.match(row.l2!, /\[REDACTED:/)
    // DEC/EVD identifiers are stable references, not high-entropy credentials.
    assert.equal((row.provenance as any).evidenceId, ids.evidenceId)
    assert.equal((row.provenance as any).decisionId, ids.decisionId)
    assert.equal((row.provenance as any).summaryOf, ids.evidenceId)
    assert.doesNotMatch(JSON.stringify(row), /IMPORT_SECRET_MARKER/)
  } finally {
    source.db.close()
    target.db.close()
  }
})
