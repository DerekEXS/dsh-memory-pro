/**
 * `memory_reindex` tests (R18e): restore the vector side of retrieval after an
 * import, where every row starts with `vector = NULL`.
 *
 * The embedder is a scripted in-memory double (no network, no credential); the
 * database is a real temporary SQLite store and the tool is exercised through
 * its registered definition, exactly as the host would call it.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createMemoryTools } from '../../src/tools.ts'
import { migrate } from '../../src/store/migrations.ts'
import { getMemory, saveMemory, setMemoryVector } from '../../src/store/memories.ts'
import { encodeVector } from '../../src/retrieval/vectors.ts'
import type { Embedder } from '../../src/model/embedding.ts'

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-reindex-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  migrate(db)
  return db
}

/** Signature the scripted embedder reports and therefore the active one. */
const ACTIVE_SIGNATURE = 'test|fake-embedding|3'

/** A fake embedder that records the texts it was asked to embed. */
interface FakeEmbedder extends Embedder {
  readonly texts: string[]
  fail: boolean
  calls: number
}

function makeEmbedder(options: { fail?: boolean } = {}): FakeEmbedder {
  const embedder: FakeEmbedder = {
    signature: ACTIVE_SIGNATURE,
    texts: [],
    fail: options.fail ?? false,
    calls: 0,
    async embed(texts: string[]): Promise<{ vectors: number[][]; model: string; dim: number }> {
      embedder.calls += 1
      if (embedder.fail) throw new Error('provider unavailable')
      embedder.texts.push(...texts)
      return { vectors: texts.map((_, index) => [1, index / 10, 0.5]), model: 'fake-embedding', dim: 3 }
    },
    async embedOne(text: string): Promise<number[]> {
      const result = await embedder.embed([text])
      return result.vectors[0]
    },
  }
  return embedder
}

function toolOf(db: DatabaseSync, dataDir: string, embedder: Embedder | null): ToolDefinition {
  const tools = createMemoryTools(db, {
    dataDir,
    embedder: () => embedder,
  })
  const tool = tools.find((entry) => entry.name === 'memory_reindex')
  assert.ok(tool, 'memory_reindex is registered')
  return tool
}

/** Seed three active memories and one archived memory; vector one of them. */
function seed(db: DatabaseSync): {
  missingA: string
  missingB: string
  vectorized: string
  archived: string
} {
  const missingA = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'Alpha', l1: 'first body' })
  const missingB = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'Beta', l1: 'second body' })
  const vectorized = saveMemory(db, { scope: 'global', kind: 'decision', l0: 'Gamma', l1: 'third' })
  const archived = saveMemory(db, { scope: 'global', kind: 'event', l0: 'Delta', l1: 'fourth' })
  db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(archived)
  setMemoryVector(db, vectorized, encodeVector([0, 1, 0]), ACTIVE_SIGNATURE)
  return { missingA, missingB, vectorized, archived }
}

function vectorSignature(db: DatabaseSync, id: string): string | null {
  const row = db
    .prepare('SELECT vector, embedding_signature FROM memories WHERE id = ?')
    .get(id) as { vector: Uint8Array | null; embedding_signature: string | null }
  return row.vector === null ? null : row.embedding_signature
}

test('memory_reindex embeds active memories without a vector and reports counts', async () => {
  const db = makeDb()
  try {
    const ids = seed(db)
    const embedder = makeEmbedder()
    const reindex = toolOf(db, makeDataDir(), embedder)

    const result = (await reindex.execute({}, {} as never)) as Record<string, unknown>
    assert.deepEqual(
      { ok: result.ok, embedded: result.embedded, skipped: result.skipped, degraded: result.degraded },
      { ok: true, embedded: 2, skipped: 1, degraded: false },
    )
    assert.equal(embedder.texts.length, 2, 'one embedding input per missing memory')
    assert.ok(embedder.texts.includes('Alpha\nfirst body'))
    assert.ok(embedder.texts.includes('Beta\nsecond body'))
    assert.equal(vectorSignature(db, ids.missingA), embedder.signature)
    assert.equal(vectorSignature(db, ids.missingB), embedder.signature)
    assert.equal(
      vectorSignature(db, ids.vectorized),
      embedder.signature,
      'a vector for the active signature is left alone',
    )
    assert.equal(vectorSignature(db, ids.archived), null, 'archived memories are never re-embedded')

    // A second run has nothing left to embed.
    const again = (await reindex.execute({}, {} as never)) as Record<string, unknown>
    assert.deepEqual(
      { embedded: again.embedded, skipped: again.skipped, degraded: again.degraded },
      { embedded: 0, skipped: 3, degraded: false },
    )
  } finally {
    db.close()
  }
})

test('memory_reindex caps one run at the requested limit', async () => {
  const db = makeDb()
  try {
    seed(db)
    const embedder = makeEmbedder()
    const reindex = toolOf(db, makeDataDir(), embedder)
    const result = (await reindex.execute({ limit: 1 }, {} as never)) as Record<string, unknown>
    assert.equal(result.embedded, 1)
    assert.equal(embedder.texts.length, 1)
    const schema = reindex.parameters as {
      properties?: { limit?: { default?: number } }
    }
    assert.equal(schema.properties?.limit?.default, 100)
  } finally {
    db.close()
  }
})

test('memory_reindex re-embeds vectors produced by a different embedding model or dimension', async () => {
  const db = makeDb()
  try {
    const ids = seed(db)
    // Simulate an embedding model/dimension change: one row still carries a
    // vector and a signature from the previous provider.
    setMemoryVector(db, ids.missingA, encodeVector([0.5, 0.5, 0.5]), 'old-provider|old-model|1536')
    const embedder = makeEmbedder()
    const reindex = toolOf(db, makeDataDir(), embedder)

    const result = (await reindex.execute({}, {} as never)) as Record<string, unknown>
    assert.deepEqual(
      { embedded: result.embedded, skipped: result.skipped, degraded: result.degraded },
      { embedded: 2, skipped: 1, degraded: false },
    )
    assert.equal(vectorSignature(db, ids.missingA), ACTIVE_SIGNATURE, 'the stale vector is replaced')
    assert.equal(vectorSignature(db, ids.missingB), ACTIVE_SIGNATURE)
    assert.equal(vectorSignature(db, ids.vectorized), ACTIVE_SIGNATURE)
    assert.ok(embedder.texts.includes('Alpha\nfirst body'), 'the stale row is re-embedded from its text')
  } finally {
    db.close()
  }
})

test('memory_reindex degrades without an embedder instead of failing', async () => {
  const db = makeDb()
  try {
    seed(db)
    const reindex = toolOf(db, makeDataDir(), null)
    const result = (await reindex.execute({}, {} as never)) as Record<string, unknown>
    assert.deepEqual(
      { ok: result.ok, embedded: result.embedded, degraded: result.degraded },
      { ok: true, embedded: 0, degraded: true },
    )
    assert.equal(result.reason, 'no-embedding-provider')
  } finally {
    db.close()
  }
})

test('memory_reindex degrades when the provider call fails and writes no partial vector', async () => {
  const db = makeDb()
  try {
    const ids = seed(db)
    const embedder = makeEmbedder({ fail: true })
    const reindex = toolOf(db, makeDataDir(), embedder)
    const result = (await reindex.execute({}, {} as never)) as Record<string, unknown>
    assert.equal(result.ok, true)
    assert.equal(result.embedded, 0)
    assert.equal(result.degraded, true)
    assert.equal(result.reason, 'embedding-failed')
    assert.equal(vectorSignature(db, ids.missingA), null)
    assert.equal(getMemory(db, ids.missingA)?.embeddingSignature, null)
  } finally {
    db.close()
  }
})

test('memory_reindex never embeds project_index pointers', async () => {
  const db = makeDb()
  try {
    const pointer = saveMemory(db, {
      scope: 'project',
      kind: 'project_index',
      projectKey: '/work/repo',
      l0: 'README.md — Guide',
      l1: 'Title: Guide',
    })
    const fact = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'Alpha', l1: 'body' })
    const embedder = makeEmbedder()
    const reindex = toolOf(db, makeDataDir(), embedder)

    const result = (await reindex.execute({}, {} as never)) as Record<string, unknown>
    assert.equal(result.embedded, 1)
    assert.equal(embedder.texts.length, 1)
    assert.equal(
      vectorSignature(db, pointer),
      null,
      'a project pointer stays out of the vector space so extraction cannot merge over it',
    )
    assert.equal(vectorSignature(db, fact), ACTIVE_SIGNATURE)
  } finally {
    db.close()
  }
})

test('memory_reindex rejects a non-integer or out-of-range limit', async () => {
  const db = makeDb()
  try {
    seed(db)
    const reindex = toolOf(db, makeDataDir(), makeEmbedder())
    for (const limit of [0, -1, 1.5, 'ten', 10_000]) {
      await assert.rejects(
        async () => reindex.execute({ limit }, {} as never),
        (error: unknown) => error instanceof Error,
        `limit ${String(limit)} must be rejected`,
      )
    }
  } finally {
    db.close()
  }
})
