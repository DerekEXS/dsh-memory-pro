import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb, resolveDataDir } from '../../src/store/db.ts'
import { ftsDriftDetected, searchFts } from '../../src/store/fts.ts'
import { migrate, SCHEMA_VERSION } from '../../src/store/migrations.ts'
import {
  addMemoryLink,
  buildSearchText,
  deleteMemory,
  getMemory,
  saveMemory,
} from '../../src/store/memories.ts'
import { newId } from '../../src/util/ids.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-store-'))
  createdDirs.push(dir)
  return dir
}

function schemaVersionOf(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined
  return row?.value
}

/** Count actual FTS postings, not external-content rows. */
function ftsDocCount(db: DatabaseSync): number {
  db.exec(
    `CREATE VIRTUAL TABLE temp.fts_docs
     USING fts5vocab('main', 'memories_fts', 'instance')`,
  )
  try {
    const row = db.prepare('SELECT COUNT(DISTINCT doc) AS total FROM temp.fts_docs').get() as {
      total: number
    }
    return row.total
  } finally {
    db.exec('DROP TABLE temp.fts_docs')
  }
}

/**
 * Wrap a connection so `onWriteLock` runs just before the migration takes its
 * `BEGIN IMMEDIATE` write lock. That deterministically reproduces the race where
 * another process commits a newer schema version after this connection was
 * opened but before the migration acquires the lock.
 */
function withCommitDuringWriteLock(db: DatabaseSync, onWriteLock: () => void): DatabaseSync {
  let raced = false
  const racing = {
    exec(sql: string): void {
      if (!raced && sql.trimStart().startsWith('BEGIN IMMEDIATE')) {
        raced = true
        onWriteLock()
      }
      db.exec(sql)
    },
    prepare(sql: string) {
      return db.prepare(sql)
    },
  }
  return racing as unknown as DatabaseSync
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

test('saveMemory writes visibility, basis and source in the initial insert', () => {
  const db = openDb(makeTempDir())
  try {
    db.exec(`
      CREATE TABLE insert_observed (visibility TEXT, basis TEXT, source TEXT);
      CREATE TRIGGER observe_memory_insert AFTER INSERT ON memories BEGIN
        INSERT INTO insert_observed VALUES (NEW.visibility, NEW.basis, NEW.source);
      END;
    `)
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Atomic metadata',
      l1: 'No follow-up update is needed to make this row retrievable.',
      visibility: 'global',
      basis: 'manual',
      source: 'acp',
    })

    const observed = db.prepare('SELECT visibility, basis, source FROM insert_observed').get()
    assert.deepEqual({ ...observed }, { visibility: 'global', basis: 'manual', source: 'acp' })
    const row = getMemory(db, id)
    assert.equal(row?.visibility, 'global')
    assert.equal(row?.source, 'acp')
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

test('a project index row is never given the auto-injected project role', () => {
  const db = openDb(makeTempDir())
  try {
    // The scanner writes one row per indexed file. Those rows are a browse index,
    // not recall material: the project role is injected every turn, so an index
    // row holding it would push real project memories out of the budget.
    const indexed = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'src/a.ts — module',
      l1: 'Title: module',
    })
    const row = getMemory(db, indexed)
    assert.equal(row?.role, 'broad')
    assert.equal(row?.pool, 'active')

    // A normal project memory keeps the project role, and an explicit role wins.
    const normal = saveMemory(db, {
      scope: 'project',
      kind: 'decision',
      projectKey: 'e:/repo',
      l0: 'Decision',
      l1: 'Detail',
    })
    assert.equal(getMemory(db, normal)?.role, 'project')
    const explicit = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      role: 'thread',
      l0: 'Explicit',
      l1: 'Detail',
    })
    assert.equal(getMemory(db, explicit)?.role, 'thread')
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

test('deleteMemory reports whether it removed a row', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'a', l1: 'b' })

    assert.equal(deleteMemory(db, id), true)
    assert.equal(deleteMemory(db, id), false)
    assert.equal(deleteMemory(db, '00000000-0000-7000-8000-000000000000'), false)
  } finally {
    db.close()
  }
})

test('deleteMemory cascades hits and both link directions', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'Delete me', l1: 'd' })
    const other = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'Keep me', l1: 'k' })
    db.prepare('INSERT INTO memory_hits (memory_id, at, kind) VALUES (?, ?, ?)').run(id, 1, 'tool')
    addMemoryLink(db, id, other, 'related', 2)
    addMemoryLink(db, other, id, 'related', 3)

    assert.equal(deleteMemory(db, id), true)
    assert.equal(getMemory(db, id), undefined)
    assert.equal(getMemory(db, other)?.l0, 'Keep me')
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM memory_hits WHERE memory_id = ?').get(id) as { total: number }).total,
      0,
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM memory_links WHERE from_id = ? OR to_id = ?').get(id, id) as { total: number }).total,
      0,
    )
  } finally {
    db.close()
  }
})

test('buildSearchText builds the search text from one input object', () => {
  assert.equal(
    buildSearchText({ l0: 'alpha', l1: 'beta', tags: ['gamma', 'delta'] }),
    'alpha\nbeta\ngamma\ndelta',
  )
  assert.equal(buildSearchText({ l0: 'alpha', l1: 'beta' }), 'alpha\nbeta')
  assert.equal(buildSearchText({ l0: '   ', l1: 'beta', tags: [''] }), 'beta')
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
    // Task 2 tokenizes search_text: Latin runs are lowercased and the trailing
    // period is dropped as punctuation.
    assert.equal(
      row.searchText,
      'editor theme\nthe editor theme is solarized\neditor\ntheme',
    )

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

test('migrate creates the full current schema and is idempotent on an empty database', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(SCHEMA_VERSION, 19)
    migrate(db)
    migrate(db)
    migrate(db)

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
    for (const column of [
      'l2',
      'last_injected_at',
      'search_text',
      'embedding_signature',
      'vector',
      'pinned',
      'summarized_at',
      'pin_mode',
      'core_until',
    ]) {
      assert.ok(columns.includes(column), `missing memories column ${column}`)
    }
  } finally {
    db.close()
  }
})

test('migrate upgrades a v1 database to the current schema without losing memories', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, 1)
    assert.equal(schemaVersionOf(db), '1')

    const before = (
      db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    assert.ok(!before.includes('pinned'), 'v1 has no pinned column yet')
    assert.ok(!before.includes('summarized_at'), 'v1 has no summarized_at column yet')

    const id = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Survives the migration',
      l1: 'Rows written before the v3 migration keep their content.',
    })

    migrate(db)
    assert.equal(
      schemaVersionOf(db),
      String(SCHEMA_VERSION),
      'the v1 to current migration bumps the version',
    )

    const row = db.prepare('SELECT pinned, summarized_at, l0 FROM memories WHERE id = ?').get(id) as
      | { pinned: number; summarized_at: number | null; l0: string }
      | undefined
    assert.ok(row, 'the v1 row survives the upgrade')
    assert.equal(row.pinned, 0, 'pinned defaults to 0 for existing rows')
    assert.equal(row.summarized_at, null, 'summarized_at starts empty for existing rows')
    assert.equal(row.l0, 'Survives the migration')
    const decoded = getMemory(db, id)!
    assert.equal(decoded.pinned, false, 'the decoded row reports the default')
    assert.equal(decoded.summarizedAt, null, 'the decoded row reports no summary yet')

    migrate(db)
    migrate(db, SCHEMA_VERSION)
    assert.equal(schemaVersionOf(db), String(SCHEMA_VERSION), 'repeating the migration is a no-op')
  } finally {
    db.close()
  }
})

test('migrate upgrades a v2 database to the current schema without losing memories or pins', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, 2)
    assert.equal(schemaVersionOf(db), '2')
    const before = (
      db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    assert.ok(!before.includes('summarized_at'), 'v2 has no summarized_at column yet')

    const id = saveMemory(db, {
      scope: 'project',
      kind: 'decision',
      projectKey: 'repo',
      l0: 'Pinned before the upgrade',
      l1: 'The pin and the text survive the v3 migration.',
    })
    db.prepare('UPDATE memories SET pinned = 1, tier = 1 WHERE id = ?').run(id)

    migrate(db)
    assert.equal(
      schemaVersionOf(db),
      String(SCHEMA_VERSION),
      'the v2 to current migration bumps the version',
    )

    const decoded = getMemory(db, id)!
    assert.equal(decoded.l0, 'Pinned before the upgrade', 'the text is preserved')
    assert.equal(decoded.pinned, true, 'the pin is preserved')
    assert.equal(decoded.tier, 1, 'the tier is preserved')
    assert.equal(decoded.summarizedAt, null, 'the new column starts empty')

    migrate(db)
    assert.equal(schemaVersionOf(db), String(SCHEMA_VERSION), 'repeating the migration is a no-op')
  } finally {
    db.close()
  }
})

test('migrate v9 adds pin columns and leaves existing core pins alone', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    // 造一个 v7 时期的现场：扫描器写的索引行被 pin（设计如此），
    // 用户自己也 pin 了一条语义记忆——两者都不可被迁移改写。
    const indexRow = saveMemory(db, {
      scope: 'project', kind: 'project_index', projectKey: 'e:/repo',
      l0: 'src/a.ts — module', l1: 'Title: module',
    })
    const userPin = saveMemory(db, {
      scope: 'global', kind: 'decision', l0: 'Owner pinned this', l1: 'A deliberate pin',
    })
    const unpinnedCore = saveMemory(db, {
      scope: 'global', kind: 'decision', role: 'core',
      l0: 'Core without a pin', l1: 'Not pinned',
    })
    db.prepare("UPDATE memories SET pinned = 1, role = 'broad' WHERE id = ?").run(indexRow)
    db.prepare("UPDATE memories SET pinned = 1, role = 'core' WHERE id = ?").run(userPin)
    db.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run()

    migrate(db)

    assert.equal(getMemory(db, indexRow)?.role, 'broad', '索引行不得升成 core')
    assert.equal(getMemory(db, indexRow)?.pinned, true, '索引行的梦境豁免保留')
    assert.equal(getMemory(db, indexRow)?.pinMode, null, '索引行不设 pin_mode')

    assert.equal(getMemory(db, userPin)?.role, 'core', '迁移不得改写用户自己的 pin')
    assert.equal(getMemory(db, userPin)?.pinned, true)
    assert.equal(getMemory(db, userPin)?.pinMode, 'decaying', '存量 pin 默认按会过期处理')
    assert.equal(getMemory(db, userPin)?.coreUntil, null)

    assert.equal(getMemory(db, unpinnedCore)?.role, 'core', '迁移不得改写未 pin 的 core 行')
    assert.equal(getMemory(db, unpinnedCore)?.pinMode, null, '未 pin 的 core 行不设 pin_mode')
  } finally {
    db.close()
  }
})

test('migrate v9 repairs a pinned semantic row that lost its core role', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    const broken = saveMemory(db, { scope: 'user', kind: 'fact', l0: 'Pinned but broad', l1: 'd' })
    db.prepare("UPDATE memories SET pinned = 1, role = 'broad' WHERE id = ?").run(broken)
    db.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run()

    migrate(db)

    assert.equal(getMemory(db, broken)?.role, 'core', 'pin 断链被修好')
    assert.equal(getMemory(db, broken)?.pinMode, 'decaying')
  } finally {
    db.close()
  }
})

test('migrate v9 leaves a pinned thread digest out of the core role', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    // A database upgraded from v7 can hold a pinned digest: v7's CASE order put
    // thread_digest first, so the row carried `thread`, and A0 skips digests —
    // promoting it to `core` would hand it the per-turn injection budget with no
    // automatic way out.
    const digest = saveMemory(db, {
      scope: 'global', kind: 'thread_digest', role: 'thread', l0: 'Digest', l1: 'A digest',
    })
    db.prepare("UPDATE memories SET pinned = 1, role = 'thread' WHERE id = ?").run(digest)
    db.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run()

    migrate(db)

    assert.equal(getMemory(db, digest)?.role, 'thread', 'digest 的角色语义不变')
    assert.equal(getMemory(db, digest)?.pinned, true, 'pinned 保持原样')
    assert.equal(getMemory(db, digest)?.pinMode, null, 'digest 不参与 pin 语义')
  } finally {
    db.close()
  }
})

test('migrate v8 stops project index rows from being auto-injected', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    // A database written by the v7 build: the scanner's per-file rows carry the
    // project role, so every turn injected the file list instead of recall.
    const indexRow = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'src/a.ts — module',
      l1: 'Title: module',
    })
    const recallRow = saveMemory(db, {
      scope: 'project',
      kind: 'decision',
      projectKey: 'e:/repo',
      l0: 'Real project decision',
      l1: 'Kept for recall.',
    })
    db.prepare("UPDATE memories SET role = 'project' WHERE id IN (?, ?)").run(indexRow, recallRow)
    db.prepare("UPDATE meta SET value = '7' WHERE key = 'schema_version'").run()

    migrate(db)

    assert.equal(getMemory(db, indexRow)?.role, 'broad')
    assert.equal(getMemory(db, recallRow)?.role, 'project', 'real project memories keep their role')
  } finally {
    db.close()
  }
})

test('migrate v4 rewrites legacy project keys to one canonical key', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    // Rows written by an older build carry whatever spelling its component used:
    // the raw session cwd, a slash form, or a trailing separator.
    const legacyKeys = ['E:\\Repo', 'E:/Repo/', 'e:/Repo']
    const ids = legacyKeys.map((projectKey, index) =>
      saveMemory(db, {
        scope: 'project',
        kind: 'decision',
        projectKey,
        l0: `Legacy row ${index}`,
        l1: 'One project stored under three spellings.',
      }),
    )
    // An index row from the first project-index build: unpinned, tiered down by
    // a dream run, with a credential in its text and no body in search_text.
    const secret = 'sk-test1234567890abcdefghij'
    const projectIndexId = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'E:/Repo/',
      l0: `secrets.yaml — ${secret}`,
      l1: `Title: ${secret}`,
      l2: `token: ${secret} zzbodytoken`,
    })
    db.prepare("UPDATE memories SET pinned = 0, tier = 3, pool = 'cold', cold_since = 0 WHERE id = ?").run(projectIndexId)

    // Re-run the v4 step on a database labelled v3, as an older build would be.
    db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run()
    migrate(db)

    const keys = (
      db
        .prepare('SELECT DISTINCT project_key AS key FROM memories ORDER BY key')
        .all() as Array<{ key: string }>
    ).map((row) => row.key)
    assert.deepEqual(keys, ['e:/Repo'], 'every spelling collapses into one project key')
    for (const id of ids) {
      assert.equal(getMemory(db, id)?.projectKey, 'e:/Repo', 'the row content survives the rewrite')
    }

    const projectRow = db
      .prepare('SELECT pinned, tier, l0, l1, l2, search_text FROM memories WHERE id = ?')
      .get(projectIndexId) as {
      pinned: number
      tier: number
      l0: string
      l1: string
      l2: string
      search_text: string
    }
    assert.equal(projectRow.pinned, 1, 'an upgraded index row is pinned (R14b)')
    assert.equal(projectRow.tier, 2, 'an upgraded index row is back in tier 2')
    assert.ok(!JSON.stringify(projectRow).includes(secret), 'the stored text is redacted (R14d)')
    assert.ok(projectRow.l0.includes('[REDACTED:'), projectRow.l0)
    assert.ok(projectRow.l2.includes('zzbodytoken'), 'the pointer body is preserved')
    assert.equal(projectRow.search_text, '', 'v18 keeps the pointer body out of FTS')

    // The step is idempotent: running it a second time changes nothing.
    db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run()
    migrate(db)
    const after = (
      db.prepare('SELECT DISTINCT project_key AS key FROM memories ORDER BY key').all() as Array<{
        key: string
      }>
    ).map((row) => row.key)
    assert.deepEqual(after, ['e:/Repo'])
    const repeat = db
      .prepare('SELECT pinned, tier, l2, search_text FROM memories WHERE id = ?')
      .get(projectIndexId) as { pinned: number; tier: number; l2: string; search_text: string }
    assert.equal(repeat.pinned, 1)
    assert.equal(repeat.tier, 2)
    assert.equal(repeat.l2, projectRow.l2)
    assert.equal(repeat.search_text, projectRow.search_text)
  } finally {
    db.close()
  }
})

test('migrate v17 to v18 preserves project pointers and rebuilds only semantic postings', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, 17)
    const semanticId = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Semantic summary',
      l1: 'Short overview',
      l2: 'raw evidence needle',
      tags: ['evidence'],
    })
    const pointerId = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'src/a.ts',
      l1: 'Title: module',
      l2: 'pointeronly body preserved',
      tags: ['project'],
    })
    // Simulate the v17 writer/import shape: semantic search_text omitted l2,
    // while a stale project_index posting still existed.
    db.prepare('UPDATE memories SET search_text = ? WHERE id = ?').run(
      buildSearchText({ l0: 'Semantic summary', l1: 'Short overview', tags: ['evidence'] }),
      semanticId,
    )
    const pointerText = buildSearchText({
      l0: 'src/a.ts',
      l1: 'Title: module',
      body: 'pointeronly body preserved',
      tags: ['project'],
    })
    db.prepare('UPDATE memories SET search_text = ? WHERE id = ?').run(pointerText, pointerId)
    const pointerRowid = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(pointerId) as { rowid: number }
    db.prepare('INSERT INTO memories_fts(rowid, search_text) VALUES (?, ?)').run(
      pointerRowid.rowid,
      pointerText,
    )
    assert.equal(ftsDriftDetected(db), true, 'a pointer posting is drift')
    assert.deepEqual(searchFts(db, 'pointeronly').map((hit) => hit.id), [pointerId])

    migrate(db)

    assert.equal(schemaVersionOf(db), '19')
    const pointer = getMemory(db, pointerId)
    assert.ok(pointer)
    assert.equal(pointer.l2, 'pointeronly body preserved')
    assert.equal(pointer.searchText, '')
    const semantic = getMemory(db, semanticId)
    assert.ok(semantic)
    assert.match(semantic.searchText, /raw evidence needle/)
    assert.deepEqual(searchFts(db, 'raw evidence needle').map((hit) => hit.id), [semanticId])
    assert.deepEqual(searchFts(db, 'pointeronly'), [])
    assert.equal(ftsDocCount(db), 1, 'FTS contains exactly the one semantic memory')
    assert.equal(ftsDriftDetected(db), false)

    migrate(db)
    db.prepare("UPDATE meta SET value = '17' WHERE key = 'schema_version'").run()
    migrate(db)
    assert.equal(schemaVersionOf(db), '19')
    assert.equal(getMemory(db, pointerId)?.l2, 'pointeronly body preserved')
    assert.equal(getMemory(db, pointerId)?.searchText, '')
    assert.equal(ftsDocCount(db), 1, 'repeating v18 is idempotent')
    assert.equal(ftsDriftDetected(db), false)
  } finally {
    db.close()
  }
})

test('migrate is idempotent across two connections on the same database file', () => {
  const file = join(makeTempDir(), 'shared.db')
  const first = new DatabaseSync(file)
  const second = new DatabaseSync(file)
  try {
    migrate(first)
    migrate(second)
    migrate(first)
    migrate(second)

    assert.equal(schemaVersionOf(first), String(SCHEMA_VERSION))
    assert.equal(schemaVersionOf(second), String(SCHEMA_VERSION))
  } finally {
    first.close()
    second.close()
  }
})

test('migrate re-reads the version under the write lock and refuses to downgrade a newer database', () => {
  const file = join(makeTempDir(), 'racing.db')
  const newer = new DatabaseSync(file)
  const older = new DatabaseSync(file)
  try {
    // Simulate a newer build committing schema v3 while the older build waits
    // for its write lock, after the older build already existed.
    let newerCommitted = false
    const commitNewerSchema = () => {
      if (newerCommitted) return
      newerCommitted = true
      newer.exec('BEGIN IMMEDIATE')
      newer.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      newer
        .prepare(
          `INSERT INTO meta (key, value) VALUES ('schema_version', '3')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run()
      newer.exec('COMMIT')
    }

    const racing = withCommitDuringWriteLock(older, commitNewerSchema)

    assert.throws(
      () => migrate(racing, 1),
      /schema version 3 is newer than supported version 1/,
      'the stale-read race must not clobber a newer schema version',
    )
    assert.equal(schemaVersionOf(newer), '3', 'the older build must not write its version')
    assert.equal(schemaVersionOf(older), '3', 'the refused migration rolls back cleanly')
  } finally {
    newer.close()
    older.close()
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

test('the v10 columns survive and the invariant guards are intact', () => {
  // An earlier build of v12 dropped `visibility` and `relevance_calibration` because a
  // fabricated memory read as an owner decision. They are restored; removing them is a
  // decision for the retrieval change that would use them, not for a migration.
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    const columns = (
      db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    assert.equal(columns.includes('visibility'), true, 'visibility is present')
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((row) => row.name)
    // v14 removed it: the relevance floor is a coverage anchor OR a conservative\n    // constant cosine, so a per-signature calibrated table was unnecessary.\n    assert.equal(tables.includes('relevance_calibration'), false, 'no calibration table')

    // The invariants must still be there.
    for (const trigger of [
      'memories_lifecycle_guard_insert',
      'memories_lifecycle_guard_update',
      'memories_scope_guard_insert',
      'memories_scope_guard_update',
    ]) {
      const found = db
        .prepare("SELECT 1 AS found FROM sqlite_master WHERE type='trigger' AND name = ?")
        .get(trigger)
      assert.ok(found, `${trigger} survives`)
    }
  } finally {
    db.close()
  }
})
