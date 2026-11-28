import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/store/db.ts'
import { ftsDriftDetected, rebuildFts, searchFts, type SearchFtsOptions } from '../../src/store/fts.ts'
import { buildSearchText, getMemory, saveMemory } from '../../src/store/memories.ts'
import { cjkBigram } from '../../src/util/token.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-fts-'))
  createdDirs.push(dir)
  return dir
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

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

test('cjkBigram turns a continuous CJK run into overlapping bigrams', () => {
  assert.equal(cjkBigram('我喜欢中文'), '我喜 喜欢 欢中 中文')
  assert.equal(cjkBigram('我喜欢用中文写代码'), '我喜 喜欢 欢用 用中 中文 文写 写代 代码')

  const tokens = cjkBigram('我喜欢用中文写代码').split(' ')
  assert.ok(tokens.includes('喜欢'), 'a two-character word must survive as a token')
  assert.ok(tokens.includes('中文'))
})

test('cjkBigram keeps lone CJK characters and separates on punctuation', () => {
  assert.equal(cjkBigram('我'), '我')
  assert.equal(cjkBigram('中文'), '中文')
  assert.equal(cjkBigram('我，喜欢 中文！'), '我 喜欢 中文')
  assert.equal(cjkBigram(''), '')
  assert.equal(cjkBigram('   '), '')
})

test('cjkBigram keeps Latin and digit runs whole and lowercased', () => {
  assert.equal(cjkBigram('React TODO v2'), 'react todo v2')
  assert.equal(cjkBigram('hello,world!  FTS5'), 'hello world fts5')
  assert.equal(cjkBigram('用React写todo'), '用 react 写 todo')
})

test('buildSearchText indexes Chinese with bigrams and keeps Latin words', () => {
  assert.equal(
    buildSearchText({ l0: '中文', l1: 'React todo', tags: ['代码'] }),
    '中文\nreact todo\n代码',
  )
})

test('semantic evidence is searchable but project_index bodies are not', () => {
  const db = openDb(makeTempDir())
  try {
    const semantic = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'Short summary',
      l1: 'Overview without the evidence term',
      l2: 'evidenceonly needle',
    })
    const pointer = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'src/a.ts',
      l1: 'Title: module',
      l2: 'pointeronly needle',
      indexBody: true,
    })

    assert.deepEqual(searchFts(db, 'evidenceonly').map((hit) => hit.id), [semantic])
    assert.deepEqual(searchFts(db, 'pointeronly'), [])
    assert.equal(getMemory(db, pointer)?.l2, 'pointeronly needle')
    assert.equal(getMemory(db, pointer)?.searchText, '')
    assert.equal(ftsDocCount(db), 1)
    assert.equal(ftsDriftDetected(db), false)
  } finally {
    db.close()
  }
})

test('ftsDriftDetected treats missing, orphan and pointer postings as drift', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'drift marker', l1: 'd' })
    assert.equal(ftsDriftDetected(db), false)
    const row = db.prepare('SELECT rowid, search_text FROM memories WHERE id = ?').get(id) as {
      rowid: number
      search_text: string
    }
    db.prepare(
      "INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES('delete', ?, ?)",
    ).run(row.rowid, row.search_text)
    assert.equal(ftsDriftDetected(db), true, 'a missing semantic posting is drift')

    rebuildFts(db)
    assert.equal(ftsDriftDetected(db), false)
    db.prepare('INSERT INTO memories_fts(rowid, search_text) VALUES (?, ?)').run(
      row.rowid + 1_000_000,
      'orphan marker',
    )
    assert.equal(ftsDriftDetected(db), true, 'an orphan posting is drift')

    rebuildFts(db)
    const pointer = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'src/b.ts',
      l1: 'Title: pointer',
      l2: 'pointeronly marker',
    })
    const pointerRow = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(pointer) as { rowid: number }
    db.prepare('INSERT INTO memories_fts(rowid, search_text) VALUES (?, ?)').run(
      pointerRow.rowid,
      'pointeronly marker',
    )
    assert.equal(ftsDriftDetected(db), true, 'a project_index posting is drift')
    rebuildFts(db)
    assert.equal(ftsDriftDetected(db), false)
    assert.deepEqual(searchFts(db, 'pointeronly'), [])
  } finally {
    db.close()
  }
})

test('searchFts finds Chinese memories through bigram tokens', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'preference',
      l0: '我喜欢用中文写代码',
      l1: '用户习惯：写代码时使用中文注释。',
    })

    const hits = searchFts(db, '中文')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, id)
    assert.ok(Number.isFinite(hits[0].score) && hits[0].score > 0, 'BM25 is negated, so a hit scores positive')

    assert.deepEqual(
      searchFts(db, '喜欢').map((hit) => hit.id),
      [id],
    )
    assert.deepEqual(
      searchFts(db, '写代码').map((hit) => hit.id),
      [id],
      'a multi-character Chinese query is split into bigrams like the stored text',
    )
  } finally {
    db.close()
  }
})

test('searchFts matches English as whole words', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, {
      scope: 'global',
      kind: 'fact',
      l0: 'React todo app',
      l1: 'Build a todo list with React and TypeScript.',
    })

    assert.deepEqual(
      searchFts(db, 'react todo').map((hit) => hit.id),
      [id],
    )
    assert.deepEqual(
      searchFts(db, 'REACT').map((hit) => hit.id),
      [id],
    )
    assert.deepEqual(searchFts(db, 'reac'), [], 'English tokens are matched whole, not as prefixes')
  } finally {
    db.close()
  }
})

test('searchFts returns [] for empty, unmatched and FTS-special queries', () => {
  const db = openDb(makeTempDir())
  try {
    saveMemory(db, { scope: 'global', kind: 'fact', l0: 'React todo app', l1: 'A short note.' })

    assert.deepEqual(searchFts(db, ''), [])
    assert.deepEqual(searchFts(db, '   '), [])
    assert.deepEqual(searchFts(db, '!!!'), [])
    assert.deepEqual(searchFts(db, '"'), [], 'punctuation-only input has no tokens')
    assert.deepEqual(searchFts(db, 'nonexistenttoken'), [])
    assert.deepEqual(searchFts(db, '量子引力'), [])

    assert.doesNotThrow(() => searchFts(db, 'react* AND ("中文" OR -todo)'))
    assert.ok(Array.isArray(searchFts(db, 'react* AND ("中文" OR -todo)')))
  } finally {
    db.close()
  }
})

test('searchFts filters by scope, projectKey, tier and limit', () => {
  const db = openDb(makeTempDir())
  try {
    const globalId = saveMemory(db, {
      scope: 'global',
      kind: 'fact',
      l0: 'shared marker alpha',
      l1: 'Global note.',
    })
    const userId = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'shared marker beta',
      l1: 'User note.',
    })
    const repoId = saveMemory(db, {
      scope: 'project',
      kind: 'fact',
      l0: 'shared marker gamma',
      l1: 'Repo note.',
      projectKey: 'E:/repo',
    })
    const otherId = saveMemory(db, {
      scope: 'project',
      kind: 'fact',
      l0: 'shared marker delta',
      l1: 'Other note.',
      projectKey: 'E:/other',
    })
    db.prepare("UPDATE memories SET tier = 1, pool = 'active', cold_since = NULL WHERE id = ?").run(globalId)

    const ids = (hits: Array<{ id: string }>): string[] => hits.map((hit) => hit.id).sort()

    assert.deepEqual(ids(searchFts(db, 'shared marker')), [globalId, userId, repoId, otherId].sort())
    assert.deepEqual(ids(searchFts(db, 'shared marker', { scopes: ['project'] })), [repoId, otherId].sort())
    assert.deepEqual(ids(searchFts(db, 'shared marker', { projectKey: 'E:/repo' })), [repoId])
    assert.deepEqual(ids(searchFts(db, 'shared marker', { tiers: [1] })), [globalId])
    assert.deepEqual(
      ids(searchFts(db, 'shared marker', { scopes: ['project', 'user'], tiers: [2] })),
      [userId, repoId, otherId].sort(),
    )
    assert.equal(searchFts(db, 'shared marker', { limit: 2 }).length, 2)
  } finally {
    db.close()
  }
})

test('searchFts filters by one kind or a list of kinds in SQL', () => {
  const db = openDb(makeTempDir())
  try {
    const fact = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'shared marker', l1: 'a' })
    const decision = saveMemory(db, {
      scope: 'global',
      kind: 'decision',
      l0: 'shared marker',
      l1: 'b',
    })
    const preference = saveMemory(db, {
      scope: 'global',
      kind: 'preference',
      l0: 'shared marker',
      l1: 'c',
    })

    const ids = (kind: string | string[]): string[] =>
      searchFts(db, 'shared marker', { kind })
        .map((hit) => hit.id)
        .sort()

    assert.deepEqual(ids('decision'), [decision])
    assert.deepEqual(ids(['fact', 'preference']), [fact, preference].sort())
    assert.deepEqual(ids([]), [fact, decision, preference].sort(), 'an empty list means every kind')
    assert.deepEqual(ids('project_index'), [])
  } finally {
    db.close()
  }
})

test('searchFts breaks equal BM25 scores by id ascending', () => {
  const db = openDb(makeTempDir())
  try {
    const text = 'tie break marker text'
    const first = saveMemory(db, { scope: 'global', kind: 'fact', l0: text, l1: text })
    const second = saveMemory(db, { scope: 'global', kind: 'fact', l0: text, l1: text })

    // Give the row inserted first the larger id so insertion (rowid) order would
    // produce the opposite result: only an id tie-break can order these rows.
    db.prepare('UPDATE memories SET id = ? WHERE id = ?').run('zzzz-tie-break', first)
    db.prepare('UPDATE memories SET id = ? WHERE id = ?').run('aaaa-tie-break', second)

    const hits = searchFts(db, 'tie break marker')
    assert.deepEqual(hits.map((hit) => hit.id), ['aaaa-tie-break', 'zzzz-tie-break'])
    assert.ok(
      Math.abs(hits[0].score - hits[1].score) < 1e-12,
      'identical text must produce identical BM25 scores, so the tie is real',
    )
    assert.deepEqual(
      searchFts(db, 'tie break marker').map((hit) => hit.id),
      ['aaaa-tie-break', 'zzzz-tie-break'],
      'repeated searches must return the same order',
    )
  } finally {
    db.close()
  }
})

test('searchFts filters by status: active by default, archived on request, all', () => {
  const db = openDb(makeTempDir())
  try {
    const activeId = saveMemory(db, {
      scope: 'global',
      kind: 'fact',
      l0: 'status marker',
      l1: 'Active note.',
    })
    const archivedId = saveMemory(db, {
      scope: 'global',
      kind: 'fact',
      l0: 'status marker',
      l1: 'Archived global note.',
    })
    const archivedUserId = saveMemory(db, {
      scope: 'user',
      kind: 'fact',
      l0: 'status marker',
      l1: 'Archived user note.',
    })
    db.prepare("UPDATE memories SET status = 'archived' WHERE id IN (?, ?)").run(
      archivedId,
      archivedUserId,
    )

    const ids = (options?: SearchFtsOptions): string[] =>
      searchFts(db, 'status marker', options)
        .map((hit) => hit.id)
        .sort()

    assert.deepEqual(ids(), [activeId], 'archived rows are excluded by default')
    assert.deepEqual(ids({ status: 'active' }), [activeId])
    assert.deepEqual(ids({ status: 'archived' }), [archivedId, archivedUserId].sort())
    assert.deepEqual(ids({ status: 'all' }), [activeId, archivedId, archivedUserId].sort())
    assert.deepEqual(
      ids({ status: 'all', scopes: ['global'] }),
      [activeId, archivedId].sort(),
      'the status filter composes with the scope filter',
    )
    assert.equal(
      searchFts(db, 'status marker', { status: 'all', limit: 1 }).length,
      1,
      'the limit applies after the status filter',
    )
  } finally {
    db.close()
  }
})

test('rebuildFts recomputes search_text and rebuilds the index for legacy rows', () => {
  const db = openDb(makeTempDir())
  try {
    const l0 = '我喜欢用中文写代码'
    const l1 = '用户习惯：写代码时使用中文注释。'
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0, l1 })

    // Simulate a row written before bigram tokenization existed: the FTS index
    // (kept in sync by the update trigger) now holds one long CJK token.
    db.prepare('UPDATE memories SET search_text = ? WHERE id = ?').run('我喜欢用中文写代码', id)
    assert.deepEqual(searchFts(db, '中文'), [], 'legacy plain CJK text cannot answer bigram queries')

    rebuildFts(db)

    const restored = getMemory(db, id)
    assert.ok(restored)
    assert.equal(restored.searchText, buildSearchText({ l0, l1, tags: [] }))
    assert.deepEqual(
      searchFts(db, '中文').map((hit) => hit.id),
      [id],
    )

    rebuildFts(db)
    assert.deepEqual(
      searchFts(db, '中文').map((hit) => hit.id),
      [id],
      'rebuilding twice must not duplicate FTS rows',
    )
  } finally {
    db.close()
  }
})

test('changing a semantic row into a project pointer removes its old posting', () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemory(db, { scope: 'project', kind: 'fact', projectKey: 'e:/repo', l0: 'transitionneedle', l1: 'before' })
    assert.deepEqual(searchFts(db, 'transitionneedle').map((hit) => hit.id), [id])
    db.prepare("UPDATE memories SET kind = 'project_index', search_text = '' WHERE id = ?").run(id)
    assert.deepEqual(searchFts(db, 'transitionneedle'), [])
  } finally {
    db.close()
  }
})

test('rebuildFts clears pointer search_text and indexes semantic l2 evidence', () => {
  const db = openDb(makeTempDir())
  try {
    const semantic = saveMemory(db, {
      scope: 'global',
      kind: 'lesson',
      l0: 'Rebuild summary',
      l1: 'Overview',
      l2: 'rebuildevidence needle',
    })
    const pointer = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: 'e:/repo',
      l0: 'src/c.ts',
      l1: 'Title: pointer',
      l2: 'pointer body retained',
    })
    db.prepare("UPDATE memories SET search_text = 'stale semantic text' WHERE id = ?").run(semantic)
    db.prepare("UPDATE memories SET search_text = 'pointeronlystale text' WHERE id = ?").run(pointer)
    const pointerRow = db.prepare('SELECT rowid FROM memories WHERE id = ?').get(pointer) as { rowid: number }
    db.prepare('INSERT INTO memories_fts(rowid, search_text) VALUES (?, ?)').run(
      pointerRow.rowid,
      'pointeronlystale text',
    )

    rebuildFts(db)

    assert.equal(getMemory(db, pointer)?.l2, 'pointer body retained')
    assert.equal(getMemory(db, pointer)?.searchText, '')
    assert.match(getMemory(db, semantic)?.searchText ?? '', /rebuildevidence needle/)
    assert.deepEqual(searchFts(db, 'rebuildevidence').map((hit) => hit.id), [semantic])
    assert.deepEqual(searchFts(db, 'pointeronlystale'), [])
    assert.equal(ftsDocCount(db), 1)
    assert.equal(ftsDriftDetected(db), false)
  } finally {
    db.close()
  }
})

test('rebuildFts repairs an index whose postings were lost', () => {
  const db = openDb(makeTempDir())
  try {
    const l0 = '我喜欢用中文写代码'
    const l1 = '用户习惯：写代码时使用中文注释。'
    const id = saveMemory(db, { scope: 'user', kind: 'fact', l0, l1 })

    // Simulate index drift: drop every posting while the content table keeps its
    // rows. Recomputing search_text then makes the update trigger issue a delete
    // for a posting the index no longer has.
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('delete-all')")
    assert.deepEqual(searchFts(db, '中文'), [], 'the postings are gone')

    rebuildFts(db)

    assert.deepEqual(
      searchFts(db, '中文').map((hit) => hit.id),
      [id],
      'rebuild must restore searchable postings from the content table',
    )
    assert.doesNotThrow(
      () => db.exec("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')"),
      'the repaired index must agree with the content table',
    )

    rebuildFts(db)
    assert.deepEqual(
      searchFts(db, '中文').map((hit) => hit.id),
      [id],
      'a second rebuild on a healthy index must stay a no-op',
    )
    assert.doesNotThrow(() => db.exec("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')"))
  } finally {
    db.close()
  }
})

test('rebuildFts succeeds on an empty database', () => {
  const db = openDb(makeTempDir())
  try {
    assert.doesNotThrow(() => rebuildFts(db))
  } finally {
    db.close()
  }
})
