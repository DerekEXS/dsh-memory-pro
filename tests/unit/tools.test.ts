import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply, inject, name } from '../../src/index.ts'
import { Config } from '../../src/config.ts'

interface RegisteredTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: unknown, exec: unknown): Promise<unknown>
}

interface Harness {
  ctx: Context
  registered: Map<string, RegisteredTool>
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

function makeHarness(): Harness {
  const registered = new Map<string, RegisteredTool>()
  const disposers: Array<() => void> = []
  const ctx = {
    effect(effect: () => () => void) {
      disposers.push(effect())
      return () => {}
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
    dispose() {
      while (disposers.length > 0) disposers.pop()!()
    },
  }
}

test('apply registers memory_save, memory_get and memory_delete against a real database', async () => {
  assert.equal(name, 'dsh-memory-pro')
  assert.deepEqual(inject, ['tools'])

  const dataDir = makeDataDir()
  const harness = makeHarness()
  try {
    apply(harness.ctx, Config({ dataDir }))

    assert.deepEqual([...harness.registered.keys()].sort(), [
      'memory_delete',
      'memory_get',
      'memory_save',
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

    const deleted = (await remove.execute({ id: saved.id }, {})) as { deleted: boolean }
    assert.equal(deleted.deleted, true)

    const missing = (await get.execute({ id: saved.id }, {})) as { found: boolean }
    assert.equal(missing.found, false)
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
