import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb, resolveDataDir } from '../../src/store/db.ts'
import { migrate, SCHEMA_VERSION } from '../../src/store/migrations.ts'
import { deleteMemory, getMemory, saveMemory } from '../../src/store/memories.ts'
import { newId } from '../../src/util/ids.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-store-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

test('saveMemory stores the memory text that getMemory returns', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'preference',
      l0: 'Prefers dark mode',
      l1: 'The user prefers a dark theme in editors and terminals.',
    })

    const row = getMemory(db, id)
    assert.ok(row, 'getMemory should return the saved row')
    assert.equal(row.id, id)
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(row.scope, 'user')
    assert.equal(row.kind, 'preference')
    assert.equal(row.l0, 'Prefers dark mode')
    assert.equal(row.l1, 'The user prefers a dark theme in editors and terminals.')
    assert.equal(row.l2, null, 'l2 defaults to NULL')
    assert.equal(row.tier, 2)
    assert.equal(row.status, 'active')
    assert.equal(row.importance, 0.5)
    assert.equal(row.confidence, 0.5)
    assert.deepEqual(row.tags, [])
    assert.equal(row.provenance, null)
  } finally {
    db.close()
  }
})

test('saveMemory keeps optional l2, tags and provenance', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'project',
      kind: 'decision',
      l0: 'Use WAL mode',
      l1: 'The store runs SQLite in WAL mode with a busy timeout.',
      l2: 'Full discussion transcript.',
      projectKey: 'E:/repo',
      tags: ['sqlite', 'storage'],
      importance: 0.9,
      confidence: 0.8,
      provenance: { sessionId: 's-1', messageIds: ['m-1'] },
    })

    const row = getMemory(db, id)
    assert.ok(row)
    assert.equal(row.l2, 'Full discussion transcript.')
    assert.equal(row.projectKey, 'E:/repo')
    assert.deepEqual(row.tags, ['sqlite', 'storage'])
    assert.deepEqual(row.provenance, { sessionId: 's-1', messageIds: ['m-1'] })
    assert.equal(row.importance, 0.9)
    assert.equal(row.confidence, 0.8)
  } finally {
    db.close()
  }
})

test('saveMemory rejects project scope without a projectKey', () => {
  const db = openDb(makeTempDir())
  try {
    assert.throws(
      () => saveMemory(db, { scope: 'project', kind: 'fact', l0: 'a', l1: 'b' }),
      /projectKey/,
    )
  } finally {
    db.close()
  }
})

test('deleteMemory removes the memory so getMemory returns undefined', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'a', l1: 'b' })
    assert.ok(getMemory(db, id))

    deleteMemory(db, id)

    assert.equal(getMemory(db, id), undefined)
  } finally {
    db.close()
  }
})

test('saveMemory maintains search_text and the FTS index', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Editor theme',
      l1: 'The editor theme is solarized.',
      tags: ['editor', 'theme'],
    })
    const row = getMemory(db, id)
    assert.ok(row)
    assert.match(row.searchText, /Editor theme/)
    assert.match(row.searchText, /solarized/)
    assert.match(row.searchText, /editor/)

    const matches = db
      .prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?')
      .all('solarized')
    assert.equal(matches.length, 1, 'the saved memory should be findable through FTS5')

    deleteMemory(db, id)
    const remaining = db
      .prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?')
      .all('solarized')
    assert.equal(remaining.length, 0, 'deleting the memory should remove the FTS row')
  } finally {
    db.close()
  }
})

test('migrate creates the full v1 schema and is idempotent on an empty database', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, 1)
    migrate(db, 1)
    migrate(db, 1)

    const version = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined
    assert.equal(version?.value, String(SCHEMA_VERSION))

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((row) => row.name)
    for (const table of [
      'meta',
      'memories',
      'memories_fts',
      'memory_hits',
      'memory_links',
      'vault_entries',
      'dream_runs',
      'audit_log',
    ]) {
      assert.ok(tables.includes(table), `missing table ${table}`)
    }

    const columns = (
      db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    for (const column of ['l2', 'last_injected_at', 'search_text', 'embedding_signature', 'vector']) {
      assert.ok(columns.includes(column), `missing memories column ${column}`)
    }
  } finally {
    db.close()
  }
})

test('openDb creates the data directory and enables WAL with a busy timeout', () => {
  const dataDir = join(makeTempDir(), 'nested', 'memory-pro')
  const db = openDb(dataDir)
  try {
    assert.ok(existsSync(join(dataDir, 'memory.db')))
    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    assert.equal(journal.journal_mode, 'wal')
    const busy = db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
    assert.equal(busy.timeout, 5000)
  } finally {
    db.close()
  }
})

test('resolveDataDir falls back to <DSH_HOME>/memory-pro and honors an explicit directory', () => {
  const previous = process.env.DSH_HOME
  const home = makeTempDir()
  process.env.DSH_HOME = home
  try {
    assert.equal(resolveDataDir(''), join(home, 'memory-pro'))
    assert.equal(resolveDataDir('   '), join(home, 'memory-pro'))
    assert.equal(resolveDataDir('./custom-memory'), resolve('./custom-memory'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('newId returns time-ordered uuid v7 identifiers', () => {
  const earlier = newId(1_700_000_000_000)
  const later = newId(1_700_000_000_001)
  assert.ok(earlier < later, 'uuid v7 identifiers sort by creation time')
  assert.equal(new Set(Array.from({ length: 100 }, () => newId())).size, 100)
})
