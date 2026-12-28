import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from '../../src/config.ts'
import { createInjector } from '../../src/inject.ts'
import type { PreStepDecision } from '../../src/inject.ts'
import { openDb } from '../../src/store/db.ts'
import { saveMemory } from '../../src/store/memories.ts'
import { refreshThreadDigest } from '../../src/thread.ts'
import { normalizeProjectKey } from '../../src/util/project-key.ts'

const UPDATED_AT = Date.UTC(2026, 9, 1, 12)
const createdDirs: string[] = []

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-inject-v081-'))
  createdDirs.push(dir)
  return openDb(dir)
}

function injectionConfig(overrides: Record<string, unknown> = {}) {
  return Config({ injection: overrides }).injection
}

interface SaveOptions {
  scope?: 'global' | 'user' | 'project'
  kind?: 'fact' | 'preference' | 'decision' | 'event' | 'lesson' | 'pattern'
  l0?: string
  l1?: string
  projectKey?: string
  importance?: number
  role?: 'core' | 'project' | 'thread' | 'broad'
}

function saveL1(db: DatabaseSync, options: SaveOptions = {}): string {
  const id = saveMemory(db, {
    scope: options.scope ?? 'user',
    kind: options.kind ?? 'preference',
    l0: options.l0 ?? 'Prefers dark mode',
    l1: options.l1 ?? 'The user prefers a dark theme in editors and terminals.',
    projectKey: options.projectKey,
    importance: options.importance,
  })
  db.prepare(
    "UPDATE memories SET tier = 1, pool = 'active', cold_since = NULL, role = ?, pinned = 1, promote_score = 0, updated_at = ? WHERE id = ?",
  ).run(options.role ?? 'core', UPDATED_AT, id)
  return id
}

interface FakeAgent {
  id: string
  session: {
    id: string
    header: { cwd?: string }
    messages: UserMessage[]
    deriveMessages(): UserMessage[]
  }
}

function makeAgent(options: { id?: string; cwd?: string } = {}): FakeAgent {
  const id = options.id ?? 'agent-root'
  return {
    id,
    session: {
      id: `session-${id}`,
      header: { ...(options.cwd === undefined ? {} : { cwd: options.cwd }) },
      messages: [],
      deriveMessages() {
        return this.messages
      },
    },
  }
}

function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function enter(...messages: UserMessage[]): PreStepDecision {
  return { kind: 'enter', messages }
}

function memoryTexts(decision: PreStepDecision): string[] {
  if (decision.kind === 'reject') return []
  return decision.messages.flatMap((message) =>
    message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
  )
}

test('A: a memory written by the current session is excluded, a foreign one is injected', async () => {
  const db = makeDb()
  try {
    const agent = makeAgent({ id: 'current' })
    const own = saveL1(db, { l0: 'Written this session' })
    db.prepare('UPDATE memories SET provenance = ? WHERE id = ?').run(
      JSON.stringify({ sessionId: agent.session.id }),
      own,
    )
    const foreign = saveL1(db, { l0: 'Written by another session' })
    db.prepare('UPDATE memories SET provenance = ? WHERE id = ?').run(
      JSON.stringify({ sessionId: 'session-other' }),
      foreign,
    )
    const unknown = saveL1(db, { l0: 'No session provenance' })

    const injector = createInjector({ db }, injectionConfig())
    const selection = await injector.selectFor(agent, 'hello')
    const ids = selection.items.map((row) => row.id)
    assert.ok(!ids.includes(own), 'current-session row is excluded')
    assert.ok(ids.includes(foreign), 'foreign row is injected')
    assert.ok(ids.includes(unknown), 'a row without a session id still injects')
  } finally {
    db.close()
  }
})

test('A: the exclusion can be switched off for comparison', async () => {
  const db = makeDb()
  try {
    const agent = makeAgent({ id: 'current' })
    const own = saveL1(db, { l0: 'Written this session' })
    db.prepare('UPDATE memories SET provenance = ? WHERE id = ?').run(
      JSON.stringify({ sessionId: agent.session.id }),
      own,
    )
    const injector = createInjector({ db }, injectionConfig({ excludeCurrentSession: false }))
    const selection = await injector.selectFor(agent, 'hello')
    assert.ok(selection.items.some((row) => row.id === own))
  } finally {
    db.close()
  }
})

test('C: the digest skips events and the block renders the digest overview', async () => {
  const db = makeDb()
  try {
    const cwd = 'E:\\proj\\demo'
    const projectKey = normalizeProjectKey(cwd)
    saveL1(db, {
      scope: 'project',
      projectKey,
      kind: 'decision',
      l0: 'Use journald for logs',
      l1: 'Use journald for logs\nKeep the existing rotation',
      role: 'project',
      importance: 0.9,
    })
    saveL1(db, {
      scope: 'project',
      projectKey,
      kind: 'fact',
      l0: 'Rotation is weekly',
      l1: 'Rotation is weekly',
      role: 'project',
    })
    saveL1(db, {
      scope: 'project',
      projectKey,
      kind: 'event',
      l0: 'Temporary cable swap',
      role: 'project',
    })

    refreshThreadDigest({ db, projectKey, now: UPDATED_AT })
    const digest = db
      .prepare("SELECT l0, l1 FROM memories WHERE kind = 'thread_digest' AND project_key = ? LIMIT 1")
      .get(projectKey) as { l0?: string; l1?: string } | undefined
    assert.ok(digest !== undefined, 'a digest was built')
    assert.ok((digest.l1 ?? '').includes('Use journald for logs'))
    assert.ok(!(digest.l1 ?? '').includes('Temporary cable swap'), 'events are excluded')

    const injector = createInjector(
      { db },
      injectionConfig({ threadMaxItems: 1, threadDetail: 'l1', adaptiveGating: false }),
    )
    const agent = makeAgent({ cwd })
    const decision = await injector.handlePreStep({ agent }, async () => enter(userMessage('hello')))
    const block = memoryTexts(decision).join('\n')
    assert.ok(block.includes('跨对话'), 'the thread digest is injected')
    assert.ok(block.includes('- Use journald for logs'), 'the digest overview is rendered, not only its title')
  } finally {
    db.close()
  }
})
