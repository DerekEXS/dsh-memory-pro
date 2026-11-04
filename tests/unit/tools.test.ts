import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply, inject, name } from '../../src/index.ts'
import { Config } from '../../src/config.ts'
import { openDb } from '../../src/store/db.ts'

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

interface Harness {
  ctx: Context
  registered: Map<string, RegisteredTool>
  commands: Map<string, RegisteredCommand>
  dispose(): void
}

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-tools-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeHarness(options: { commands?: boolean } = {}): Harness {
  const registered = new Map<string, RegisteredTool>()
  const commands = new Map<string, RegisteredCommand>()
  const disposers: Array<() => void> = []
  const commandService = {
    register(command: RegisteredCommand) {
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
      return name === 'commands' && options.commands === true ? commandService : undefined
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
    commands,
    dispose() {
      while (disposers.length > 0) disposers.pop()!()
    },
  }
}

test('apply registers all memory tools against a real database', async () => {
  assert.equal(name, 'dsh-memory-pro')
  assert.deepEqual(inject, ['tools', 'systemPrompt'])

  const dataDir = makeDataDir()
  const harness = makeHarness()
  try {
    apply(harness.ctx, Config({ dataDir }))

    assert.deepEqual([...harness.registered.keys()].sort(), [
      'memory_delete',
      'memory_get',
      'memory_pin',
      'memory_save',
      'memory_search',
      'memory_stats',
      'memory_unpin',
    ])

    const save = harness.registered.get('memory_save')!
    const get = harness.registered.get('memory_get')!
    const remove = harness.registered.get('memory_delete')!

    const saved = (await save.execute(
      {
        scope: 'project',
        kind: 'decision',
        l0: 'Store runs in WAL mode',
        l1: 'SQLite is opened with journal_mode=WAL and a 5s busy timeout.',
        projectKey: 'E:/repo',
      },
      {},
    )) as { id: string }
    assert.equal(typeof saved.id, 'string')

    const found = (await get.execute({ id: saved.id }, {})) as {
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
      },
      {},
    )) as { id: string }

    const found = (await get.execute({ id: saved.id }, {})) as {
      found: boolean
      memory: { l0: string; l1: string; l2: string | null }
    }
    assert.equal(found.found, true)
    assert.match(found.memory.l0, /\[REDACTED:openai-key\]/)
    assert.match(found.memory.l1, /\[REDACTED:openai-key\]/)
    assert.match(String(found.memory.l2), /\[REDACTED:openai-key\]/)
    assert.doesNotMatch(JSON.stringify(found.memory), /MANUAL_SECRET_MARKER/)
  } finally {
    harness.dispose()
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

test('disposing the plugin closes the database connection', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  const save = harness.registered.get('memory_save')!

  harness.dispose()

  await assert.rejects(
    save.execute({ scope: 'user', kind: 'fact', l0: 'a', l1: 'b' }, {}),
    /database is not open/i,
  )
})

test('memory_pin fixes a memory at L1 and memory_unpin releases it', async () => {
  const harness = makeHarness()
  apply(harness.ctx, Config({ dataDir: makeDataDir() }))
  try {
    const save = harness.registered.get('memory_save')!
    const pin = harness.registered.get('memory_pin')!
    const unpin = harness.registered.get('memory_unpin')!
    const get = harness.registered.get('memory_get')!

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

    assert.deepEqual(await pin.execute({ id: 'missing-id' }, {}), {
      pinned: false,
      id: 'missing-id',
    })
  } finally {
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
      side.prepare("UPDATE memories SET tier = 3 WHERE id = ?").run(saved.id)
    } finally {
      side.close()
    }

    const result = (await search.execute({ query: 'Cold storage protocol' }, {})) as {
      items: { id: string }[]
      diagnostics: { revivedFromL3: string[] }
    }
    assert.deepEqual(
      result.items.map((item) => item.id),
      [saved.id],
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
