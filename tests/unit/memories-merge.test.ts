import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/store/db.ts'
import {
  addMemoryLink,
  applyMerge,
  archiveMemory,
  getMemory,
  refreshMemoryVector,
  saveMemory,
  saveMemoryWithVector,
} from '../../src/store/memories.ts'
import { encodeVector } from '../../src/retrieval/vectors.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-merge-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** Run one test body with a fresh database. */
function withDb(run: (db: DatabaseSync) => void): void {
  const db = openDb(makeTempDir())
  try {
    run(db)
  } finally {
    db.close()
  }
}

/** Seed one ordinary memory and return its id. */
function seed(db: DatabaseSync): string {
  return saveMemory(db, {
    scope: 'user',
    kind: 'preference',
    l0: 'Uses npm',
    l1: 'The user uses npm for package management.',
    tags: ['npm'],
    importance: 0.5,
    confidence: 0.6,
    provenance: { sessionId: 's1', messageIds: ['a', 'b'] },
  })
}

test('saveMemoryWithVector stores the text, vector and signature together', () => {
  withDb((db) => {
    const id = saveMemoryWithVector(
      db,
      {
        scope: 'user',
        kind: 'fact',
        l0: 'Prefers pnpm',
        l1: 'The user prefers pnpm for package management.',
        tags: ['pnpm'],
      },
      encodeVector([0.5, 0.25]),
      'fake|embed|2',
    )

    const row = getMemory(db, id)
    assert.ok(row)
    assert.equal(row.l0, 'Prefers pnpm')
    assert.equal(row.embeddingSignature, 'fake|embed|2')
    assert.ok(row.vector instanceof Uint8Array)
    assert.equal(row.vector?.byteLength, 8)
    assert.match(row.searchText, /prefers pnpm/i)
  })
})

test('applyMerge clears the stale vector and refreshMemoryVector embeds the final summary', async () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemoryWithVector(
      db,
      { scope: 'user', kind: 'fact', l0: 'Old summary', l1: 'Old overview' },
      encodeVector([1, 0]),
      'fake|embed|2',
    )
    applyMerge(db, id, {
      l0: 'Final summary',
      l1: 'Final overview',
      tags: ['final'],
      importance: 0.8,
      updatedAt: 10,
    })
    const merged = getMemory(db, id)
    assert.ok(merged)
    assert.equal(merged.vector, null)
    assert.equal(merged.embeddingSignature, null)

    let embeddedText = ''
    const stored = await refreshMemoryVector(
      db,
      id,
      async (text) => {
        embeddedText = text
        return encodeVector([0, 1])
      },
      'fake|embed|2',
    )
    assert.equal(stored, true)
    assert.equal(embeddedText, 'Final summary\nFinal overview')
    const refreshed = getMemory(db, id)
    assert.equal(refreshed?.embeddingSignature, 'fake|embed|2')
    assert.deepEqual(Array.from(refreshed?.vector ?? []), Array.from(encodeVector([0, 1])))
  } finally {
    db.close()
  }
})

test('refreshMemoryVector clears the vector when final-summary embedding fails', async () => {
  const db = openDb(makeTempDir())
  try {
    const id = saveMemoryWithVector(
      db,
      { scope: 'user', kind: 'fact', l0: 'Old summary', l1: 'Old overview' },
      encodeVector([1, 0]),
      'fake|embed|2',
    )
    applyMerge(db, id, {
      l0: 'Final summary',
      l1: 'Final overview',
      tags: [],
      importance: 0.5,
      updatedAt: 10,
    })
    const stored = await refreshMemoryVector(
      db,
      id,
      async () => {
        throw new Error('embedding unavailable')
      },
      'fake|embed|2',
    )
    assert.equal(stored, false)
    const row = getMemory(db, id)
    assert.equal(row?.vector, null)
    assert.equal(row?.embeddingSignature, null)
  } finally {
    db.close()
  }
})

test('applyMerge rewrites the text, rebuilds search text and unions provenance', () => {
  withDb((db) => {
    const id = seed(db)
    const merged = applyMerge(db, id, {
      l0: 'Prefers pnpm',
      l1: 'The user prefers pnpm for package management.',
      tags: ['npm', 'pnpm'],
      importance: 0.9,
      provenanceAppend: {
        sessionId: 's2',
        messageIds: ['b', 'c'],
        grounding: 'we use pnpm here',
      },
      updatedAt: 1_234_567_890,
    })

    assert.equal(merged, true)
    const row = getMemory(db, id)
    assert.ok(row)
    assert.equal(row.l0, 'Prefers pnpm')
    assert.equal(row.l1, 'The user prefers pnpm for package management.')
    assert.deepEqual(row.tags, ['npm', 'pnpm'])
    assert.equal(row.importance, 0.9)
    assert.equal(row.updatedAt, 1_234_567_890)
    assert.match(row.searchText, /prefers pnpm/i)
    assert.doesNotMatch(row.searchText, /uses npm/i)
    const provenance = row.provenance as Record<string, unknown>
    assert.equal(provenance.sessionId, 's1')
    assert.deepEqual(provenance.messageIds, ['a', 'b', 'c'])
    assert.equal(provenance.grounding, 'we use pnpm here')
    assert.equal(provenance.summaryRevision, 1)
    assert.equal(provenance.summaryModel, 'merge')
    assert.equal((provenance.evidenceHistory as Array<{ grounding: string }>)[0]?.grounding, 'we use pnpm here')
  })
})

test('applyMerge keeps the stored full text unless the merge supplies one', () => {
  withDb((db) => {
    const id = saveMemory(db, {
      scope: 'user',
      kind: 'preference',
      l0: 'Uses npm',
      l1: 'The user uses npm for package management.',
      l2: 'Old full text about npm.',
    })
    const base = {
      l0: 'Prefers pnpm',
      l1: 'The user prefers pnpm for package management.',
      tags: ['pnpm'],
      importance: 0.7,
    }

    applyMerge(db, id, { ...base, updatedAt: 1 })
    assert.equal(getMemory(db, id)?.l2, 'Old full text about npm.', 'absent l2 keeps the stored one')

    applyMerge(db, id, { ...base, l2: 'New full text about pnpm.', updatedAt: 2 })
    assert.equal(getMemory(db, id)?.l2, 'New full text about pnpm.', 'a supplied l2 replaces it')
    assert.match(getMemory(db, id)?.searchText ?? '', /new full text about pnpm/i)
  })
})

test('applyMerge keeps the stored session and grounding of earlier evidence', () => {
  withDb((db) => {
    const id = seed(db)
    applyMerge(db, id, {
      l0: 'Prefers pnpm',
      l1: 'The user prefers pnpm for package management.',
      tags: ['pnpm'],
      importance: 0.7,
      provenanceAppend: { sessionId: 's2', messageIds: ['c'], grounding: 'first grounding' },
      updatedAt: 1,
    })
    applyMerge(db, id, {
      l0: 'Prefers pnpm',
      l1: 'The user prefers pnpm for package management.',
      tags: ['pnpm'],
      importance: 0.8,
      provenanceAppend: { sessionId: 's3', messageIds: ['d'], grounding: 'later grounding' },
      updatedAt: 2,
    })

    const row = getMemory(db, id)
    const provenance = row?.provenance as Record<string, unknown>
    assert.equal(provenance.sessionId, 's1')
    assert.deepEqual(provenance.messageIds, ['a', 'b', 'c', 'd'])
    assert.equal(provenance.grounding, 'first grounding')
    assert.equal(provenance.summaryRevision, 2)
    assert.equal((provenance.evidenceHistory as Array<{ grounding: string }>).length, 2)
  })
})

test('applyMerge reports an unknown id and rejects empty text', () => {
  withDb((db) => {
    assert.equal(
      applyMerge(db, 'missing', {
        l0: 'x',
        l1: 'y',
        tags: [],
        importance: 0.5,
        updatedAt: 1,
      }),
      false,
    )

    const id = seed(db)
    assert.throws(
      () =>
        applyMerge(db, id, {
          l0: '   ',
          l1: 'y',
          tags: [],
          importance: 0.5,
          updatedAt: 1,
        }),
      /l0/,
    )
  })
})

test('archiveMemory flips the status once', () => {
  withDb((db) => {
    const id = seed(db)

    assert.equal(archiveMemory(db, id, 42), true)
    const row = getMemory(db, id)
    assert.equal(row?.status, 'archived')
    assert.equal(row?.updatedAt, 42)
    assert.equal(archiveMemory(db, id, 43), false, 'an archived memory is not archived twice')
    assert.equal(archiveMemory(db, 'missing', 43), false)
  })
})

test('addMemoryLink stores one typed edge', () => {
  withDb((db) => {
    const from = seed(db)
    const to = seed(db)

    addMemoryLink(db, from, to, 'supersede', 1234)

    const row = db
      .prepare('SELECT from_id, to_id, rel, created_at FROM memory_links')
      .get() as Record<string, unknown> | undefined
    assert.deepEqual({ ...row }, { from_id: from, to_id: to, rel: 'supersede', created_at: 1234 })
    assert.throws(() => addMemoryLink(db, '', to, 'supersede', 1), /from/)
  })
})
