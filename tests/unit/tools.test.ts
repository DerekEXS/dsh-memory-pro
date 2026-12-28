import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { apply, inject, name } from '../../src/index.ts'
import { Config } from '../../src/config.ts'
import type { DreamTimer } from '../../src/dream/scheduler.ts'
import { projectKeyOf, readProjectRoots } from '../../src/project/index.ts'
import { writeSettingsOverrides } from '../../src/remote.ts'
import { isLanceDbInstalled } from '../../src/retrieval/lancedb-index.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory } from '../../src/store/memories.ts'
import { decodeVector } from '../../src/retrieval/vectors.ts'
import { createMemoryTools } from '../../src/tools.ts'

interface RegisteredTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: unknown
  execute(args: unknown, exec: unknown): Promise<unknown>
}

interface CommandInvocation {
  agent?: unknown
  rawInput?: string
}

interface CommandResult {
  kind: 'success' | 'error'
  text: string
}

interface RegisteredCommand {
  name: string
  description: string
  input?: { hint?: string }
  handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult>
}

/** A `ctx.std.timer` host service: `setTimeout` returns a disposer, as the host does. */
interface FakeHostTimer {
  setTimeout(callback: () => void, delay: number): () => void
  readonly pending: number
  readonly armed: number
}

/** Deterministic stand-in for the `DreamTimer` pair the scheduler expects. */
interface FakeSchedulerTimer {
  readonly timer: DreamTimer
  readonly pending: number
  readonly armed: number[]
  readonly cleared: number
}

interface Harness {
  ctx: Context
  registered: Map<string, RegisteredTool>
  commands: Map<string, RegisteredCommand>
  /** Every warning the plugin logged through `ctx.logger`, in order. */
  warnings: string[]
  emitPreStep(payload?: unknown, decision?: unknown): Promise<unknown[]>
  dispose(): Promise<void>
}

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-tools-'))
  createdDirs.push(dir)
  return dir
}

/** One throwaway project directory with its files written up front. */
function makeProjectDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-wiring-'))
  createdDirs.push(root)
  for (const [relative, content] of Object.entries(files)) {
    const full = join(root, ...relative.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return root
}

/** Structural agent double carrying a session cwd. */
function projectAgent(root: string): unknown {
  return {
    id: 'agent-wiring',
    session: { id: 'session-wiring', header: { cwd: root }, deriveMessages: () => [] },
  }
}

/** An `enter` decision carrying one user message, as the host would pass it. */
function enterDecision(text = 'hello'): unknown {
  return {
    kind: 'enter',
    messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
  }
}

/** Every text block of every `enter` decision the listeners returned. */
function injectedTexts(results: unknown[]): string[] {
  const texts: string[] = []
  for (const result of results) {
    if (result === null || typeof result !== 'object') continue
    const decision = result as { kind?: unknown; messages?: unknown }
    if (decision.kind !== 'enter' || !Array.isArray(decision.messages)) continue
    for (const message of decision.messages as Array<{ content?: unknown }>) {
      if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) {
        continue
      }
      for (const block of message.content as Array<{ type?: unknown; text?: unknown }>) {
        if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
      }
    }
  }
  return texts
}

/** The injected project block among the pre-step results, when there is one. */
function projectBlockText(results: unknown[]): string | undefined {
  return injectedTexts(results).find((text) => text.includes('<project-context'))
}

/** Index one project through `/memory project`, then verify rows exist. */
async function indexProject(harness: Harness, dataDir: string, root: string): Promise<void> {
  const command = harness.commands.get('memory')
  assert.ok(command, 'the /memory command is registered')
  const result = await command.handler({ rawInput: 'project', agent: projectAgent(root) })
  assert.equal(result.kind, 'success', result.text)
  const db = openDb(dataDir)
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS total FROM memories WHERE kind = 'project_index'")
      .get() as { total: number }
    assert.ok(Number(row.total) > 0, 'the fixture project was indexed')
  } finally {
    db.close()
  }
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeHarness(
  options: {
    commands?: boolean
    hostTimer?: FakeHostTimer
    /** Make the command registry reject the registration (duplicate name). */
    duplicateCommand?: boolean
    /** Make the service registry reject the Remote registration. */
    throwingRemote?: boolean
  } = {},
): Harness {
  const registered = new Map<string, RegisteredTool>()
  const commands = new Map<string, RegisteredCommand>()
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []
  const warnings: string[] = []
  const commandService = {
    register(command: RegisteredCommand) {
      if (options.duplicateCommand === true) {
        throw new Error(`command already registered: ${command.name}`)
      }
      commands.set(command.name, command)
      return () => commands.delete(command.name)
    },
  }
  const ctx = {
    effect(effect: () => () => void) {
      disposers.push(effect())
      return () => {}
    },
    get(name: string) {
      if (name === 'commands' && options.commands === true) return commandService
      if (name === 'std:timer') return options.hostTimer
      return undefined
    },
    logger: {
      warn(message: string) {
        warnings.push(message)
      },
    },
    reflect:
      options.throwingRemote === true
        ? {
            provide() {
              throw new Error('memory service is already registered')
            },
          }
        : undefined,
    on(event: string, listener: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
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
    commands,
    warnings,
    async emitPreStep(
      payload: unknown = {},
      decision: unknown = { kind: 'reject' },
    ): Promise<unknown[]> {
      const results: unknown[] = []
      for (const listener of listeners.get('agent/pre-step') ?? []) {
        results.push(await listener(payload, async () => decision))
      }
      return results
    },
    async dispose() {
      while (disposers.length > 0) await disposers.pop()!()
    },
  }
}

/** Host timer service double with observable pending timers. */
function makeFakeHostTimer(): FakeHostTimer {
  const pending = new Set<() => void>()
  let armed = 0
  return {
    setTimeout(_callback: () => void, _delay: number) {
      armed += 1
      const dispose = (): void => {
        pending.delete(dispose)
      }
      pending.add(dispose)
      return dispose
    },
    get pending(): number {
      return pending.size
    },
    get armed(): number {
      return armed
    },
  }
}

/** Scheduler timer double: records armed delays and pending handles. */
function makeFakeSchedulerTimer(): FakeSchedulerTimer {
  const timers = new Map<number, () => void>()
  const armed: number[] = []
  let nextId = 1
  let cleared = 0
  return {
    timer: {
      setTimeout: ((callback: () => void, delay: number): unknown => {
        const id = nextId
        nextId += 1
        timers.set(id, callback)
        armed.push(delay)
        return id
      }) as unknown as typeof setTimeout,
      clearTimeout: ((handle: unknown): void => {
        if (timers.delete(Number(handle))) cleared += 1
      }) as unknown as typeof clearTimeout,
    },
    get pending(): number {
      return timers.size
    },
    get armed(): number[] {
      return armed
    },
    get cleared(): number {
      return cleared
    },
  }
}

test('apply registers all memory tools against a real database', async () => {
  assert.equal(name, 'dsh-memory-pro')
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'skills'])

  const dataDir = makeDataDir()
  const harness = makeHarness()
  try {
    apply(harness.ctx, Config({ dataDir }))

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
    const remove = harness.registered.get('memory_delete')!

    const saved = (await save.execute(
      {
        scope: 'project',
        kind: 'fact',
        l0: 'Store runs in WAL mode',
        l1: 'SQLite is opened with journal_mode=WAL and a 5s busy timeout.',
        projectKey: 'E:/repo',
      },
      {},
    )) as { id: string }
    assert.equal(typeof saved.id, 'string')

    const found = (await get.execute({ id: saved.id, includeEvidence: true }, {})) as {
      found: boolean
      memory: { l0: string; searchText: string }
    }
    assert.equal(found.found, true)
    assert.equal(found.memory.l0, 'Store runs in WAL mode')
    assert.match(found.memory.searchText, /busy timeout/)

    const deleted = (await remove.execute({ id: saved.id }, {})) as { deleted: boolean; id: string }
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.id, saved.id)

    const deletedAgain = (await remove.execute({ id: saved.id }, {})) as {
      deleted: boolean
      id: string
    }
    assert.equal(deletedAgain.deleted, false, 'deleting a missing memory is not a deletion')
    assert.equal(deletedAgain.id, saved.id)

    const missing = (await get.execute({ id: saved.id }, {})) as { found: boolean }
    assert.equal(missing.found, false)
  } finally {
    harness.dispose()
  }
})

test('memory_save redacts secrets before storing a manual memory', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    const save = harness.registered.get('memory_save')!
    const get = harness.registered.get('memory_get')!
    const secret = 'sk-proj-MANUAL_SECRET_MARKER_0123456789'

    const saved = (await save.execute(
      {
        scope: 'user',
        kind: 'fact',
        l0: `The deploy key is ${secret}`,
        l1: `The credential was used as ${secret}.`,
        l2: `Full log line: key=${secret}`,
        tags: ['deploy', `key-${secret}`],
        provenance: {
          note: `credential ${secret}`,
          nested: [{ evidence: `sk-proj-MANUAL_SECRET_MARKER_0123456789` }],
        },
      },
      {},
    )) as { id: string }

    const found = (await get.execute({ id: saved.id, includeEvidence: true }, {})) as {
      found: boolean
      memory: { l0: string; l1: string; l2: string | null; tags: string[]; provenance: { note: string; nested: Array<{ evidence: string }> } }
    }
    assert.equal(found.found, true)
    assert.match(found.memory.l0, /\[REDACTED:openai-key\]/)
    assert.match(found.memory.l1, /\[REDACTED:openai-key\]/)
    assert.match(String(found.memory.l2), /\[REDACTED:openai-key\]/)
    assert.match(found.memory.tags[1], /\[REDACTED:openai-key\]/)
    assert.match(found.memory.provenance.note, /\[REDACTED:openai-key\]/)
    assert.match(found.memory.provenance.nested[0].evidence, /\[REDACTED:openai-key\]/)
    assert.doesNotMatch(JSON.stringify(found.memory), /MANUAL_SECRET_MARKER/)
  } finally {
    harness.dispose()
  }
})

test('memory_save embeds the new memory so semantic search can find it', async () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    const embedder = {
      signature: 'fake|embed|2',
      async embed(texts: string[]) {
        return { vectors: texts.map(() => [1, 0]), model: 'fake-embed', dim: 2 }
      },
      async embedOne() {
        return [1, 0]
      },
    }
    const tools = createMemoryTools(db, { embedder: () => embedder })
    const save = tools.find((tool) => tool.name === 'memory_save')! as unknown as RegisteredTool
    const saved = (await save.execute(
      {
        scope: 'project',
        kind: 'fact',
        l0: 'Embedded memory',
        l1: 'A saved memory must carry a vector so vector search can reach it.',
        projectKey: 'E:/repo',
      },
      {},
    )) as { id: string }

    const row = db
      .prepare('SELECT vector, embedding_signature FROM memories WHERE id = ?')
      .get(saved.id) as { vector: Uint8Array | null; embedding_signature: string | null }
    assert.ok(row.vector !== null, 'the saved row carries an embedding')
    assert.equal(row.embedding_signature, 'fake|embed|2')
    assert.equal(decodeVector(Buffer.from(row.vector!), 2).length, 2)
  } finally {
    db.close()
  }
})

test('tool render always returns text even when JSON cannot serialize the value', () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    const get = harness.registered.get('memory_get')!
    const render = (get.output as { render(args: unknown, value: unknown): unknown }).render
    assert.deepEqual(render({}, undefined), [{ type: 'text', text: '' }])
  } finally {
    harness.dispose()
  }
})

test('disposing the plugin refuses new tool work before database access', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  const save = harness.registered.get('memory_save')!

  await harness.dispose()

  await assert.rejects(
    save.execute({ scope: 'user', kind: 'fact', l0: 'a', l1: 'b' }, {}),
    /memory plugin is stopping/i,
  )
})

test('memory_pin fixes a memory at L1 and memory_unpin releases it', async () => {
  const harness = makeHarness()
  const dataDir = makeDataDir()
  apply(harness.ctx, Config({ dataDir }))
  try {
    const save = harness.registered.get('memory_save')!
    const pin = harness.registered.get('memory_pin')!
    const unpin = harness.registered.get('memory_unpin')!
    const get = harness.registered.get('memory_get')!

    assert.deepEqual(
      Object.keys((unpin.parameters as { properties: Record<string, unknown> }).properties),
      ['id'],
      'memory_unpin advertises only an id, never pin lifetime arguments',
    )

    const saved = (await save.execute(
      { scope: 'user', kind: 'fact', l0: 'Pin this memory', l1: 'Pinned memories stay in L1.' },
      {},
    )) as { id: string }

    assert.deepEqual(await pin.execute({ id: saved.id }, {}), { pinned: true, id: saved.id })
    const pinned = (await get.execute({ id: saved.id }, {})) as {
      memory: { pinned: boolean; tier: number }
    }
    assert.equal(pinned.memory.pinned, true)
    assert.equal(pinned.memory.tier, 1)

    assert.deepEqual(await unpin.execute({ id: saved.id }, {}), {
      pinned: false,
      id: saved.id,
    })
    const released = (await get.execute({ id: saved.id }, {})) as {
      memory: { pinned: boolean; tier: number }
    }
    assert.equal(released.memory.pinned, false)
    assert.equal(released.memory.tier, 1)

    const project = (await save.execute(
      { scope: 'project', kind: 'fact', projectKey: 'e:/repo', l0: 'P', l1: 'p' },
      {},
    )) as { id: string }
    await assert.rejects(pin.execute({ id: project.id }, {}), /cannot be pinned/)

    // A project index row's pinned flag is a dream exemption, not a user pin;
    // attempting to unpin it must say so instead of rendering "Unpinned".
    const raw = openDb(dataDir)
    try {
      const index = saveMemory(raw, { scope: 'project', kind: 'project_index', projectKey: 'e:/repo', l0: 'I', l1: 'i' })
      raw.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(index)
      await assert.rejects(unpin.execute({ id: index }, {}), /machine-managed/)
    } finally {
      raw.close()
    }

    assert.deepEqual(await pin.execute({ id: 'missing-id' }, {}), {
      pinned: false,
      id: 'missing-id',
    })
  } finally {
    harness.dispose()
  }
})

test('memory_restore unarchives a project-scoped memory without pinning it', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir }))
  try {
    const save = harness.registered.get('memory_save')!
    const restore = harness.registered.get('memory_restore')!
    assert.deepEqual(
      Object.keys((restore.parameters as { properties: Record<string, unknown> }).properties),
      ['id'],
      'memory_restore advertises only an id, never pin lifetime arguments',
    )

    const saved = (await save.execute(
      { scope: 'project', kind: 'fact', projectKey: 'e:/repo', l0: 'Archived', l1: 'detail' },
      {},
    )) as { id: string }
    const seeding = openDb(dataDir)
    try {
      seeding
        .prepare("UPDATE memories SET status = 'archived', pool = 'cold', role = 'broad' WHERE id = ?")
        .run(saved.id)
    } finally {
      seeding.close()
    }

    assert.deepEqual(await restore.execute({ id: saved.id }, {}), {
      restored: true,
      id: saved.id,
    })

    const verify = openDb(dataDir)
    try {
      const row = verify
        .prepare('SELECT status, role, pinned FROM memories WHERE id = ?')
        .get(saved.id) as { status: string; role: string; pinned: number }
      assert.equal(row.status, 'active')
      assert.equal(row.role, 'project')
      assert.equal(Number(row.pinned), 0)
    } finally {
      verify.close()
    }
  } finally {
    harness.dispose()
  }
})

test('memory_restore refuses an already active memory and names its status', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    const save = harness.registered.get('memory_save')!
    const restore = harness.registered.get('memory_restore')!
    const saved = (await save.execute(
      { scope: 'global', kind: 'fact', l0: 'Active memory', l1: 'detail' },
      {},
    )) as { id: string }

    await assert.rejects(restore.execute({ id: saved.id }, {}), /not archived.*status: active/)
  } finally {
    harness.dispose()
  }
})

test('memory_restore refuses a project index row as machine-managed', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir }))
  try {
    const restore = harness.registered.get('memory_restore')!
    const raw = openDb(dataDir)
    let index: string
    try {
      index = saveMemory(raw, { scope: 'project', kind: 'project_index', projectKey: 'e:/repo', l0: 'Index', l1: 'i' })
      raw.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(index)
    } finally {
      raw.close()
    }

    await assert.rejects(restore.execute({ id: index }, {}), /machine-managed/)
  } finally {
    await harness.dispose()
  }
})

test('memory_restore rejects an unknown id as not found', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    const restore = harness.registered.get('memory_restore')!
    await assert.rejects(restore.execute({ id: 'missing-id' }, {}), /memory missing-id not found/)
  } finally {
    harness.dispose()
  }
})

test('memory_save can pin in one call and rejects role core', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }), {})
  try {
    const save = harness.registered.get('memory_save')!
    const get = harness.registered.get('memory_get')!
    const saved = (await save.execute(
      { scope: 'global', kind: 'fact', l0: 'Keep me', l1: 'detail', pin: true }, {},
    )) as { id: string }
    const row = (await get.execute({ id: saved.id }, {})) as {
      memory: { role: string; pinMode: string }
    }
    assert.equal(row.memory.role, 'core')
    assert.equal(row.memory.pinMode, 'decaying')

    await assert.rejects(
      save.execute({ scope: 'global', kind: 'fact', l0: 'x', l1: 'y', role: 'core' }, {}),
      /role/,
    )
    await assert.rejects(
      save.execute({ scope: 'project', kind: 'fact', projectKey: 'e:/r', l0: 'x', l1: 'y', pin: true }, {}),
      /pin/,
    )
    await assert.rejects(
      save.execute({ scope: 'global', kind: 'project_index', l0: 'x', l1: 'y', pin: true }, {}),
      /model cannot create/,
    )
    await assert.rejects(
      save.execute({ scope: 'global', kind: 'thread_digest', l0: 'x', l1: 'y', pin: true }, {}),
      /model cannot create/,
    )
  } finally {
    harness.dispose()
  }
})

test('memory_save rolls the row back when the pin fails', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir }), {})
  const db = openDb(dataDir)
  try {
    db.exec(
      `CREATE TRIGGER fail_save_pin BEFORE UPDATE OF pinned ON memories
       BEGIN SELECT RAISE(ABORT, 'pin boom'); END`,
    )
    const save = harness.registered.get('memory_save')!
    await assert.rejects(
      save.execute({ scope: 'global', kind: 'fact', l0: 'Rollback me', l1: 'd', pin: true }, {}),
      /pin boom/,
    )
    const row = db
      .prepare("SELECT COUNT(*) AS total FROM memories WHERE l0 = 'Rollback me'")
      .get() as { total: number }
    assert.equal(Number(row.total), 0, 'the saved row rolled back with the failed pin')
  } finally {
    db.close()
    harness.dispose()
  }
})

test('apply registers /memory with a stats summary and the dream subcommand', async () => {
  const harness = makeHarness({ commands: true })
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    const command = harness.commands.get('memory')
    assert.ok(command, 'the /memory command must be registered when the host provides commands')
    assert.match(command.description, /stat/i)
    assert.match(command.input?.hint ?? '', /dream/)

    const save = harness.registered.get('memory_save')!
    await save.execute(
      { scope: 'user', kind: 'fact', l0: 'Command summary target', l1: 'Counted by /memory.' },
      {},
    )

    const summary = await command.handler({ rawInput: '' })
    assert.equal(summary.kind, 'success')
    assert.match(summary.text, /memories: 1/)
    assert.match(summary.text, /L1/)

    const dreamed = await command.handler({ rawInput: 'dream' })
    assert.equal(dreamed.kind, 'success')
    assert.match(dreamed.text, /dream \(manual\)/)
    assert.match(dreamed.text, /tier change/i)

    const unknown = await command.handler({ rawInput: 'nonsense' })
    assert.equal(unknown.kind, 'error')
  } finally {
    harness.dispose()
  }
})

test('/memory dream reports a disabled dream task', async () => {
  const harness = makeHarness({ commands: true })
  apply(harness.ctx, Config({ dataDir: makeDataDir(), dream: { enabled: false } }))
  try {
    const command = harness.commands.get('memory')!
    const result = await command.handler({ rawInput: 'dream' })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /disabled/i)
  } finally {
    harness.dispose()
  }
})

test('apply arms the dream scheduler through an injected timer and the pre-step re-arms it', async () => {
  const fake = makeFakeSchedulerTimer()
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }), { schedulerTimer: fake.timer })
  try {
    assert.equal(fake.pending, 2, 'one daily and one idle timer are armed on apply')
    assert.equal(fake.armed.length, 2)

    const results = await harness.emitPreStep()

    assert.deepEqual(results, [{ kind: 'reject' }, { kind: 'reject' }, { kind: 'reject' }])
    assert.equal(fake.pending, 2, 'the idle timer was replaced, not duplicated')
    assert.ok(fake.armed.length >= 3, 'the pre-step re-armed the idle timer')
    assert.ok(fake.cleared >= 1, 'the previous idle timer was cleared')
  } finally {
    harness.dispose()
  }
  assert.equal(fake.pending, 0, 'the effect disposer stops every timer')
})

test('apply adapts the host timer service and stops it on dispose', () => {
  const host = makeFakeHostTimer()
  const harness = makeHarness({ hostTimer: host })
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    assert.equal(host.pending, 2, 'ctx.std.timer is used when no timer is injected')
    assert.equal(host.armed, 2)
  } finally {
    harness.dispose()
  }
  assert.equal(host.pending, 0, 'the disposers clear the host timers')
})

test('a disabled dream task arms no timer even when a timer is available', () => {
  const fake = makeFakeSchedulerTimer()
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir(), dream: { enabled: false } }), {
    schedulerTimer: fake.timer,
  })
  try {
    assert.equal(fake.pending, 0)
    assert.equal(fake.armed.length, 0)
  } finally {
    harness.dispose()
  }
})

test('a throwing host timer cannot break plugin load or a pre-step', async () => {
  const throwingTimer: DreamTimer = {
    setTimeout: ((): never => {
      throw new Error('timer boom')
    }) as unknown as typeof setTimeout,
    clearTimeout: ((): never => {
      throw new Error('timer boom')
    }) as unknown as typeof clearTimeout,
  }
  const harness = makeHarness()

  assert.doesNotThrow(() => {
    apply(harness.ctx, Config({ dataDir: makeDataDir() }), { schedulerTimer: throwingTimer })
  })
  try {
    assert.deepEqual(await harness.emitPreStep(), [{ kind: 'reject' }, { kind: 'reject' }, { kind: 'reject' }])
  } finally {
    harness.dispose()
  }
})

test('a search that revives an L3 memory promotes it back to L2', async () => {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  apply(
    harness.ctx,
    Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false } }),
  )
  try {
    const save = harness.registered.get('memory_save')!
    const search = harness.registered.get('memory_search')!
    const get = harness.registered.get('memory_get')!

    const saved = (await save.execute(
      {
        scope: 'global',
        kind: 'fact',
        l0: 'Cold storage protocol',
        l1: 'The cold protocol lives in the archive tier.',
      },
      {},
    )) as { id: string }
    const side = openDb(dataDir)
    try {
      side.prepare("UPDATE memories SET tier = 3, pool = 'cold' WHERE id = ?").run(saved.id)
    } finally {
      side.close()
    }

    const result = (await search.execute({ query: 'Cold storage protocol' }, {})) as {
      items: { id: string; tier: number }[]
      diagnostics: { revivedFromL3: string[] }
    }
    assert.deepEqual(
      result.items.map((item) => item.id),
      [saved.id],
    )
    assert.equal(
      result.items[0].tier,
      2,
      'the returned item reports the revived tier, not the cold pool it was read from',
    )
    assert.deepEqual(result.diagnostics.revivedFromL3, [saved.id])

    const row = (await get.execute({ id: saved.id }, {})) as { memory: { tier: number } }
    assert.equal(row.memory.tier, 2, 'the pipeline revival is applied immediately')

    const verify = openDb(dataDir)
    try {
      const actions = verify
        .prepare('SELECT action FROM audit_log WHERE memory_id = ? ORDER BY id')
        .all(saved.id)
        .map((entry) => String(entry.action))
      assert.deepEqual(actions, ['revive'])
    } finally {
      verify.close()
    }
  } finally {
    harness.dispose()
  }
})


test('/memory project refreshes the current agent project index and reports the counts', async () => {
  const dataDir = makeDataDir()
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-cmd-project-'))
  createdDirs.push(root)
  writeFileSync(join(root, 'AGENTS.md'), '# Rules\n\nFollow the plan.\n')
  writeFileSync(join(root, 'README.md'), '# Readme\n\n')
  const harness = makeHarness({ commands: true })
  apply(harness.ctx, Config({ dataDir }))
  try {
    const command = harness.commands.get('memory')!
    assert.match(command.input?.hint ?? '', /project/)
    const agent = { session: { header: { cwd: root } } }

    const first = await command.handler({ rawInput: 'project', agent })
    assert.equal(first.kind, 'success', first.text)
    assert.ok(first.text.includes(projectKeyOf(root)), first.text)
    assert.match(first.text, /added 2/)
    assert.match(first.text, /updated 0/)
    assert.match(first.text, /removed 0/)
    assert.match(first.text, /unchanged 0/)
    assert.match(first.text, /skipped/)

    const second = await command.handler({ rawInput: 'project', agent })
    assert.equal(second.kind, 'success', second.text)
    assert.match(second.text, /added 0/)
    assert.match(second.text, /unchanged 2/)

    const noAgent = await command.handler({ rawInput: 'project' })
    assert.equal(noAgent.kind, 'error')
    assert.match(noAgent.text, /cwd/)
  } finally {
    harness.dispose()
  }
})

test('the pre-step registers the session cwd and refreshes the project index in the background', async () => {
  const dataDir = makeDataDir()
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-bg-project-'))
  createdDirs.push(root)
  writeFileSync(join(root, 'AGENTS.md'), '# Rules\n')
  writeFileSync(join(root, 'src.ts'), 'export const x = 1\n')
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir }))
  try {
    const agent = {
      id: 'agent-project-background',
      session: { id: 'session-project-background', header: { cwd: root }, deriveMessages: () => [] },
    }
    await harness.emitPreStep({ agent })

    const db = openDb(dataDir)
    try {
      const deadline = Date.now() + 5000
      let rows = 0
      while (Date.now() < deadline) {
        rows = Number(
          (
            db
              .prepare("SELECT COUNT(*) AS total FROM memories WHERE kind = 'project_index'")
              .get() as { total: number }
          ).total,
        )
        if (rows > 0) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.ok(rows >= 2, 'the background refresh indexed the session project')
      assert.deepEqual(readProjectRoots(db), [projectKeyOf(root)])
    } finally {
      db.close()
    }
  } finally {
    harness.dispose()
  }
})

test('the injected project block honours injection.projectIndexMaxEntries', async () => {
  const dataDir = makeDataDir()
  const files: Record<string, string> = {}
  for (let index = 0; index < 5; index += 1) files[`file-${index}.md`] = `# File ${index}\n`
  const root = makeProjectDir(files)
  const harness = makeHarness({ commands: true })
  apply(harness.ctx, Config({ dataDir, injection: { projectIndexMaxEntries: 2 } }))
  try {
    await indexProject(harness, dataDir, root)

    const results = await harness.emitPreStep({ agent: projectAgent(root) }, enterDecision())
    const block = projectBlockText(results)
    assert.ok(block, 'an indexed project injects its block')
    const entries = block.split('\n').filter((line) => line.startsWith('- '))
    assert.equal(entries.length, 2, 'the configured entry cap bounds the listed entries')
    assert.ok(
      block.includes('[INDEX] 5 file(s) indexed'),
      'the count still reports the whole index, not the capped list',
    )
  } finally {
    harness.dispose()
  }
})

test('injection.enabled=false suppresses the project block as well as the memory block', async () => {
  const dataDir = makeDataDir()
  const root = makeProjectDir({ 'AGENTS.md': '# Rules\n', 'src/a.ts': 'export const a = 1\n' })

  const indexing = makeHarness({ commands: true })
  try {
    apply(indexing.ctx, Config({ dataDir }))
    await indexProject(indexing, dataDir, root)
  } finally {
    indexing.dispose()
  }

  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir, injection: { enabled: false } }))
  try {
    const results = await harness.emitPreStep({ agent: projectAgent(root) }, enterDecision())
    assert.equal(
      projectBlockText(results),
      undefined,
      'the injection master switch covers the project block (R14c)',
    )
    assert.ok(
      !injectedTexts(results).some((text) => text.includes('<memory-context')),
      'the memory block is suppressed too',
    )
  } finally {
    harness.dispose()
  }
})

test('project.enabled=false disables the project block and the command', async () => {
  const dataDir = makeDataDir()
  const root = makeProjectDir({ 'AGENTS.md': '# Rules\n', 'src/a.ts': 'export const a = 1\n' })

  const indexing = makeHarness({ commands: true })
  try {
    apply(indexing.ctx, Config({ dataDir }))
    await indexProject(indexing, dataDir, root)
  } finally {
    indexing.dispose()
  }

  const harness = makeHarness({ commands: true })
  apply(harness.ctx, Config({ dataDir, project: { enabled: false } }))
  try {
    const results = await harness.emitPreStep({ agent: projectAgent(root) }, enterDecision())
    assert.equal(projectBlockText(results), undefined)

    const command = harness.commands.get('memory')!
    const result = await command.handler({ rawInput: 'project', agent: projectAgent(root) })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /disabled/)
  } finally {
    harness.dispose()
  }
})

test('a step without a session cwd injects no project block', async () => {
  const dataDir = makeDataDir()
  const root = makeProjectDir({ 'AGENTS.md': '# Rules\n', 'src/a.ts': 'export const a = 1\n' })
  const harness = makeHarness({ commands: true })
  apply(harness.ctx, Config({ dataDir }))
  try {
    await indexProject(harness, dataDir, root)

    const results = await harness.emitPreStep(
      { agent: { id: 'agent-no-cwd', session: { header: {}, deriveMessages: () => [] } } },
      enterDecision(),
    )
    assert.equal(projectBlockText(results), undefined)
  } finally {
    harness.dispose()
  }
})

test('memory_search output schema documents cold paths and omits provenance', () => {
  const harness = makeHarness()
  try {
    apply(harness.ctx, Config({ dataDir: makeDataDir() }))
    const search = harness.registered.get('memory_search')
    assert.ok(search)
    const output = search.output as {
      schema: {
        properties: {
          items: { items: { properties: Record<string, unknown>; additionalProperties: boolean } }
          diagnostics: { properties: { cold: { enum: string[] } } }
        }
      }
    }
    assert.equal('provenance' in output.schema.properties.items.items.properties, false)
    assert.equal(output.schema.properties.items.items.additionalProperties, false)
    assert.deepEqual(output.schema.properties.diagnostics.properties.cold.enum, [
      'lancedb',
      'bruteforce',
      'fallback',
      'empty',
      'off',
    ])
  } finally {
    harness.dispose()
  }
})

test('apply leaves the cold mirror off when LanceDB is not installed', async (t) => {
  if (isLanceDbInstalled()) {
    t.skip('@lancedb/lancedb is installed in this environment')
    return
  }
  const dataDir = makeDataDir()
  const harness = makeHarness()
  try {
    apply(harness.ctx, Config({ dataDir, retrieval: { cold: { enabled: true } } }))

    assert.equal(
      existsSync(join(dataDir, 'cold-index')),
      false,
      'no native mirror is created, and no redundant brute mirror is synced',
    )

    const search = harness.registered.get('memory_search')!
    const result = (await search.execute({ query: 'anything' }, {})) as {
      diagnostics: { cold: string }
    }
    assert.equal(
      result.diagnostics.cold,
      'off',
      'without a served adapter retrieval keeps the SQLite L3 scan',
    )
  } finally {
    harness.dispose()
  }
})

test('persisted settings overrides are applied on the next plugin load', async () => {
  const dataDir = makeDataDir()
  // Nine searchable L2 memories and two injectable L1 memories. Nine matters:
  // the relevance threshold keeps ~6 of a 9-item FTS-only result set, so both
  // the baseline (topK 20) and the override (topK 3) are observable.
  const seedDb = openDb(dataDir)
  try {
    for (let index = 0; index < 9; index += 1) {
      saveMemory(seedDb, {
        scope: 'global',
        kind: 'fact',
        l0: `override memory ${index}`,
        l1: `override detail ${index}`,
      })
    }
    for (let index = 0; index < 2; index += 1) {
      saveMemory(seedDb, {
        scope: 'global',
        kind: 'fact',
        l0: `injectable memory ${index}`,
        l1: `injectable detail ${index}`,
      })
    }
    seedDb.prepare("UPDATE memories SET tier = 1, pool = 'active', cold_since = NULL, role = 'core' WHERE l0 LIKE 'injectable memory %'").run()
  } finally {
    seedDb.close()
  }

  // Control: the Loader config (injection on, topK 20, idle 15) injects and
  // returns every match.
  const control = makeHarness()
  try {
    apply(control.ctx, Config({ dataDir }), {
      schedulerTimer: makeFakeSchedulerTimer().timer,
    })
    const results = await control.emitPreStep(
      { agent: { id: 'agent-overrides', session: { header: {}, deriveMessages: () => [] } } },
      enterDecision(),
    )
    assert.ok(
      injectedTexts(results).some((text) => text.includes('<memory-context')),
      'the baseline config injects the L1 block',
    )
    const search = control.registered.get('memory_search')!
    const baseline = (await search.execute({ query: 'override' }, {})) as { items: unknown[] }
    assert.ok(baseline.items.length > 3, 'the baseline topK returns every relevant match')
  } finally {
    control.dispose()
  }

  // Persist the settings-page patch, then reload exactly as the host does.
  const settingsDb = openDb(dataDir)
  try {
    writeSettingsOverrides(settingsDb, {
      'injection.enabled': false,
      'retrieval.topK': 3,
      'dream.idleMinutes': 1,
    })
  } finally {
    settingsDb.close()
  }

  const harness = makeHarness()
  const timers = makeFakeSchedulerTimer()
  try {
    apply(harness.ctx, Config({ dataDir, injection: { enabled: true } }), {
      schedulerTimer: timers.timer,
    })
    const results = await harness.emitPreStep(
      { agent: { id: 'agent-overrides', session: { header: {}, deriveMessages: () => [] } } },
      enterDecision(),
    )
    assert.equal(
      injectedTexts(results).some((text) => text.includes('<memory-context')),
      false,
      'injection.enabled=false from the settings page is in force after reload',
    )

    const search = harness.registered.get('memory_search')!
    const overridden = (await search.execute({ query: 'override' }, {})) as { items: unknown[] }
    assert.equal(overridden.items.length, 3, 'retrieval.topK=3 from the settings page is in force')

    // dream.idleMinutes=1 arms a one-minute idle timer instead of the default 15.
    assert.ok(
      timers.armed.some((delay) => delay >= 59_000 && delay <= 60_001),
      `the idle timer used the overridden minute (armed: ${timers.armed.join(', ')})`,
    )
    assert.equal(harness.warnings.some((line) => /override/.test(line)), false)
  } finally {
    harness.dispose()
  }
})

test('a rejected settings patch leaves the effective config untouched', async () => {
  const dataDir = makeDataDir()
  const db = openDb(dataDir)
  try {
    // A hand-edited document can name an unknown path or an out-of-range value;
    // the loader ignores it instead of failing the plugin.
    writeSettingsOverrides(db, {
      'retrieval.topK': 0,
      'unrelated.field': 1,
    })
  } finally {
    db.close()
  }
  const harness = makeHarness()
  try {
    const fake = makeFakeSchedulerTimer()
    apply(harness.ctx, Config({ dataDir }), { schedulerTimer: fake.timer })
    assert.ok(
      harness.warnings.some((line) => /could not be applied/.test(line)),
      `the ignored overrides are reported: ${harness.warnings.join(' | ')}`,
    )
    // The plugin still loads and serves tools with the Loader values.
    const search = harness.registered.get('memory_search')!
    assert.ok(search)
  } finally {
    harness.dispose()
  }
})

test('a failing Remote registration or /memory command does not abort the plugin load', async () => {
  // A duplicate service key (or an older registry) must cost the settings page,
  // not tools, injection, extraction and dream.
  const remoteHarness = makeHarness({ throwingRemote: true })
  try {
    apply(remoteHarness.ctx, Config({ dataDir: makeDataDir() }))
    assert.ok(remoteHarness.registered.has('memory_save'))
    assert.ok(remoteHarness.registered.has('memory_search'))
    assert.ok(
      remoteHarness.warnings.some((line) => /memory remote is unavailable/.test(line)),
      `the Remote failure is reported: ${remoteHarness.warnings.join(' | ')}`,
    )
    // The pre-step listeners still work.
    await remoteHarness.emitPreStep({ agent: { session: { header: {} } } })
  } finally {
    remoteHarness.dispose()
  }

  // A duplicate /memory command registration is the same class of failure.
  const commandHarness = makeHarness({ commands: true, duplicateCommand: true })
  try {
    apply(commandHarness.ctx, Config({ dataDir: makeDataDir() }))
    assert.ok(commandHarness.registered.has('memory_save'))
    assert.ok(
      commandHarness.warnings.some((line) => /\/memory command could not be registered/.test(line)),
      `the command failure is reported: ${commandHarness.warnings.join(' | ')}`,
    )
  } finally {
    commandHarness.dispose()
  }
})

test('memory_save refuses to store a decision', async () => {
  // The schema no longer offers the kind, but a tool call can still name it: without
  // this refusal the attribution guard is bypassed by the simplest route available.
  const harness = makeHarness()
  const dataDir = makeDataDir()
  try {
    apply(harness.ctx, Config({ dataDir, embedding: { enabled: false }, rerank: { enabled: false } }))
    const save = harness.registered.get('memory_save')!
    await assert.rejects(
      () =>
        save.execute(
          { scope: 'global', kind: 'decision', l0: 'decided to delete it', l1: 'detail' },
          {},
        ),
      /a decision cannot be stored directly/,
    )
    const db = openDb(dataDir)
    try {
      assert.equal(
        (db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'decision'").get() as { n: number }).n,
        0,
        'nothing was written',
      )
    } finally {
      db.close()
    }
  } finally {
    harness.dispose()
  }
})
