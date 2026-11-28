/**
 * Pin lifecycle at the integration layer (v0.3.1 closeout).
 *
 * `tests/unit/tiers.test.ts` covers the store functions and
 * `tests/unit/dream-lifecycle.test.ts` covers the role lifecycle in isolation.
 * These tests join the two through the real tool surface (`apply` + the
 * registered `memory_*` tools) and a real dream phase A0 (`runRoleLifecycle`),
 * which is the path a user actually exercises:
 *
 * 1. a decaying pin expires and A0 demotes it, target role from the project key;
 * 2. a permanent pin survives well past the idle window;
 * 3. an explicit expiry outranks `permanent`;
 * 4. `memory_restore` puts an archived project row back into project injection;
 * 5. `memory_unpin` on an unpinned row is a role-preserving no-op.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { Config } from '../../src/config.ts'
import { runRoleLifecycle, type RoleLifecycleConfig } from '../../src/dream/lifecycle.ts'
import { apply } from '../../src/index.ts'
import { createInjector } from '../../src/inject.ts'
import { openDb } from '../../src/store/db.ts'

interface RegisteredTool {
  name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

interface Harness {
  ctx: Context
  registered: Map<string, RegisteredTool>
  dispose(): Promise<void>
}

const createdDirs: string[] = []
const DAY = 86_400_000

/** Thresholds mirroring the shipped defaults (`tiers.*` plus `dream.*`). */
const LIFECYCLE: RoleLifecycleConfig = {
  promoteWindowDays: 30,
  promoteHits: 3,
  coreDecayDays: 30,
  projectDecayDays: 30,
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-pin-'))
  createdDirs.push(dir)
  return dir
}

/**
 * Minimal plugin context: a tool registry plus the effect machinery `apply`
 * uses. Providers are disabled, so no test asks for credentials or the network.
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

interface Fixture {
  harness: Harness
  db: DatabaseSync
  config: ReturnType<typeof Config>
  tool(name: string): RegisteredTool
  close(): Promise<void>
}

/** Boot one plugin instance over a fresh temp database and open its store. */
function makeFixture(): Fixture {
  const dataDir = makeDataDir()
  const harness = makeHarness()
  const config = Config({
    dataDir,
    embedding: { enabled: false },
    rerank: { enabled: false },
  })
  apply(harness.ctx, config)
  const db = openDb(dataDir)
  return {
    harness,
    db,
    config,
    tool(name: string): RegisteredTool {
      const tool = harness.registered.get(name)
      assert.ok(tool !== undefined, `tool ${name} must be registered`)
      return tool
    },
    async close() {
      db.close()
      await harness.dispose()
    },
  }
}

/** Save one memory through the real tool and return its id. */
async function save(
  fixture: Fixture,
  input: { scope: string; kind: string; l0: string; projectKey?: string },
): Promise<string> {
  const result = (await fixture.tool('memory_save').execute(
    { l1: 'pin lifecycle integration row', ...input },
    {},
  )) as { id: string }
  return result.id
}

/** Read the lifecycle-relevant columns of one row. */
function rowOf(db: DatabaseSync, id: string): Record<string, SQLOutputValue> {
  const row = db
    .prepare(
      `SELECT role, status, pinned, pin_mode, core_until, last_used_at, project_key
         FROM memories WHERE id = ?`,
    )
    .get(id)
  assert.ok(row !== undefined, `memory ${id} must exist`)
  return row
}

/** Audit rows of one action for one memory, newest last. */
function auditRows(
  db: DatabaseSync,
  id: string,
  action: string,
): Array<{ detail: string | null; at: number }> {
  return db
    .prepare('SELECT detail, at FROM audit_log WHERE memory_id = ? AND action = ? ORDER BY id')
    .all(id, action)
    .map((row) => ({
      detail: typeof row.detail === 'string' ? row.detail : null,
      at: Number(row.at),
    }))
}

function assertDemoted(fixture: Fixture, id: string, target: 'project' | 'broad'): void {
  const row = rowOf(fixture.db, id)
  assert.equal(row.role, target)
  assert.equal(Number(row.pinned), 0)
  assert.equal(row.pin_mode, null)
  assert.equal(row.core_until, null)

  const demotions = auditRows(fixture.db, id, 'demote')
  assert.equal(demotions.length, 1, 'one expired pin writes exactly one demote audit row')
  assert.match(String(demotions[0].detail), /"reason":"core-expired"/)
}

test('a decaying pin expires: A0 demotes to project or broad and clears the pin fields', async () => {
  const fixture = makeFixture()
  try {
    // `memory_pin` refuses project-scope rows, so the keyed branch of the
    // demote target is only reachable through a non-project row with a key.
    const keyless = await save(fixture, {
      scope: 'global',
      kind: 'fact',
      l0: 'keyless pinned fact',
    })
    const keyed = await save(fixture, {
      scope: 'global',
      kind: 'fact',
      l0: 'pinned fact attached to a project',
      projectKey: 'E:/repo',
    })

    const pin = fixture.tool('memory_pin')
    for (const id of [keyless, keyed]) {
      const before = Date.now()
      const result = (await pin.execute({ id, mode: 'decaying', untilDays: 1 }, {})) as {
        pinned: boolean
      }
      assert.equal(result.pinned, true)
      const row = rowOf(fixture.db, id)
      assert.equal(row.role, 'core')
      assert.equal(Number(row.pinned), 1)
      assert.equal(row.pin_mode, 'decaying')
      // Pin time is one event time: the expiry is exactly one day later and
      // `last_used_at` restarts the idle window at the same instant.
      assert.equal(Number(row.core_until) - Number(row.last_used_at), DAY)
      assert.ok(Number(row.last_used_at) >= before - 5000)
      assert.ok(Math.abs(Number(row.core_until) - (Date.now() + DAY)) < 60_000)
    }

    // Pins take separate clock readings, so A0 must run past the later expiry.
    const expiresAt = Math.max(
      ...[keyless, keyed].map((id) => Number(rowOf(fixture.db, id).core_until)),
    )
    runRoleLifecycle(fixture.db, expiresAt + 1, LIFECYCLE)

    assertDemoted(fixture, keyless, 'broad')
    assertDemoted(fixture, keyed, 'project')
  } finally {
    await fixture.close()
  }
})

test('a permanent pin without untilDays never demotes', async () => {
  const fixture = makeFixture()
  try {
    const id = await save(fixture, {
      scope: 'global',
      kind: 'fact',
      l0: 'permanently pinned decision',
    })
    const pinned = (await fixture.tool('memory_pin').execute(
      { id, mode: 'permanent' },
      {},
    )) as { pinned: boolean }
    assert.equal(pinned.pinned, true)

    const row = rowOf(fixture.db, id)
    assert.equal(row.pin_mode, 'permanent')
    assert.equal(row.core_until, null)

    runRoleLifecycle(fixture.db, Number(row.last_used_at) + 100 * DAY, LIFECYCLE)

    const after = rowOf(fixture.db, id)
    assert.equal(after.role, 'core')
    assert.equal(Number(after.pinned), 1)
    assert.equal(after.pin_mode, 'permanent')
    assert.equal(after.core_until, null)
    assert.equal(auditRows(fixture.db, id, 'demote').length, 0)
  } finally {
    await fixture.close()
  }
})

test('an explicit untilDays expiry still demotes a permanent pin', async () => {
  const fixture = makeFixture()
  try {
    const id = await save(fixture, { scope: 'user', kind: 'preference', l0: 'pin with expiry' })
    const pinned = (await fixture.tool('memory_pin').execute(
      { id, mode: 'permanent', untilDays: 30 },
      {},
    )) as { pinned: boolean }
    assert.equal(pinned.pinned, true)

    const row = rowOf(fixture.db, id)
    assert.equal(row.pin_mode, 'permanent')
    assert.equal(Number(row.core_until) - Number(row.last_used_at), 30 * DAY)

    runRoleLifecycle(fixture.db, Number(row.core_until) + 1, LIFECYCLE)

    assertDemoted(fixture, id, 'broad')
  } finally {
    await fixture.close()
  }
})

test('memory_restore returns an archived project row to project injection', async () => {
  const fixture = makeFixture()
  try {
    const id = await save(fixture, {
      scope: 'project',
      kind: 'fact',
      l0: 'archived project decision',
      projectKey: 'E:/repo',
    })
    fixture.db
      .prepare("UPDATE memories SET status = 'archived', pool = 'cold', role = 'broad' WHERE id = ?")
      .run(id)

    const restored = (await fixture.tool('memory_restore').execute({ id }, {})) as {
      restored: boolean
      id: string
    }
    assert.deepEqual(restored, { restored: true, id })

    const read = (await fixture.tool('memory_get').execute({ id }, {})) as {
      found: boolean
      memory: { status: string; role: string; pinned: boolean }
    }
    assert.equal(read.found, true)
    assert.equal(read.memory.status, 'active')
    assert.equal(read.memory.role, 'project')
    assert.equal(read.memory.pinned, false)

    // The project section of the injector selects `role='project'` rows by
    // project key, so this is the real "visible again" check.
    const injector = createInjector({ db: fixture.db }, fixture.config.injection)
    const selection = await injector.selectFor(
      { id: 'agent-r3', session: { header: { cwd: 'E:/repo' } } },
      'what did the project decide?',
    )
    assert.deepEqual(
      selection.projectItems.map((item) => item.id),
      [id],
      'the restored row must be the project candidate of its own project',
    )
  } finally {
    await fixture.close()
  }
})

test('memory_unpin on an unpinned broad row is a no-op that keeps the role', async () => {
  const fixture = makeFixture()
  try {
    const id = await save(fixture, {
      // No project key needed here: the case is about role preservation on an
      // unpinned row, and a project key would make the default role `project`.
      scope: 'global',
      kind: 'event',
      l0: 'never pinned row',
    })
    assert.equal(rowOf(fixture.db, id).role, 'broad')

    const result = (await fixture.tool('memory_unpin').execute({ id }, {})) as {
      pinned: boolean
      id: string
    }
    assert.deepEqual(result, { pinned: false, id })

    const row = rowOf(fixture.db, id)
    assert.equal(row.role, 'broad', 'an unpinned row keeps its role; unpin must not re-derive it')
    assert.equal(Number(row.pinned), 0)
    assert.equal(auditRows(fixture.db, id, 'unpin').length, 0)
  } finally {
    await fixture.close()
  }
})