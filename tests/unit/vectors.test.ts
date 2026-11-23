import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/store/db.ts'
import {
  clearMemoryVector,
  getMemory,
  saveMemory,
  setMemoryVector,
  type SaveMemoryInput,
} from '../../src/store/memories.ts'
import {
  createBruteForceIndex,
  decodeVector,
  encodeVector,
  type VectorFilter,
} from '../../src/retrieval/vectors.ts'

const createdDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-vectors-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

/** Signature used by most tests; its trailing segment carries the dimension. */
const SIGNATURE = 'openai-compatible|test-embedding|8'

const QUERY = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0])
const AXIS_X = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0])
const MIXED = Float32Array.from([0.6, 0.8, 0, 0, 0, 0, 0, 0])
const AXIS_Y = Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0])

function vec(values: number[]): Float32Array {
  return Float32Array.from(values)
}

function makeMemory(db: DatabaseSync, overrides: Partial<SaveMemoryInput> = {}): string {
  return saveMemory(db, {
    scope: 'global',
    kind: 'fact',
    l0: 'note',
    l1: 'note body',
    ...overrides,
  })
}

function setUpdatedAt(db: DatabaseSync, id: string, updatedAt: number): void {
  db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(updatedAt, id)
}

test('search ranks the nearest stored vector first with bounded cosine scores', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const alpha = makeMemory(db, { l0: 'alpha', l1: 'alpha note' })
    const beta = makeMemory(db, { l0: 'beta', l1: 'beta note' })
    const gamma = makeMemory(db, { l0: 'gamma', l1: 'gamma note' })
    index.upsert(db, alpha, AXIS_X)
    index.upsert(db, beta, MIXED)
    index.upsert(db, gamma, AXIS_Y)

    const result = index.search(db, QUERY)

    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [alpha, beta, gamma],
    )
    assert.ok(Math.abs(result.hits[0].score - 1) < 1e-5, 'an identical direction scores 1')
    assert.ok(Math.abs(result.hits[1].score - 0.6) < 1e-5, 'cosine is the angle, not the distance')
    assert.ok(Math.abs(result.hits[2].score) < 1e-5, 'orthogonal vectors score 0')
    for (const hit of result.hits) {
      assert.ok(hit.score >= -1 && hit.score <= 1, `cosine must stay within [-1, 1], got ${hit.score}`)
    }
    assert.equal(result.scanned, 3)
    assert.equal(result.skippedSignature, 0)
    assert.equal(result.skippedInvalid, 0)
  } finally {
    db.close()
  }
})

test('search and count apply the scope, project, tier and status filters', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const global = makeMemory(db, { scope: 'global' })
    const user = makeMemory(db, { scope: 'user', kind: 'decision' })
    const repo = makeMemory(db, { scope: 'project', projectKey: 'E:/repo' })
    const other = makeMemory(db, { scope: 'project', projectKey: 'E:/other' })
    const archived = makeMemory(db, { scope: 'project', projectKey: 'E:/repo' })
    const unvectorized = makeMemory(db, { scope: 'global' })
    for (const id of [global, user, repo, other, archived]) index.upsert(db, id, AXIS_X)
    db.prepare("UPDATE memories SET tier = 1, pool = 'active', cold_since = NULL WHERE id = ?").run(repo)
    db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(archived)

    const ids = (filter?: VectorFilter, limit?: number): string[] =>
      index.search(db, QUERY, filter, limit).hits.map((hit) => hit.id)

    assert.deepEqual(ids().sort(), [global, user, repo, other].sort(), 'archived rows are excluded by default')
    assert.deepEqual(ids({ scopes: ['global'] }), [global])
    assert.deepEqual(ids({ projectKey: 'E:/repo' }), [repo], 'the archived repo row stays filtered out')
    assert.deepEqual(ids({ tiers: [1] }), [repo])
    assert.deepEqual(ids({ status: 'archived' }), [archived])
    assert.deepEqual(ids({ status: 'all' }).sort(), [global, user, repo, other, archived].sort())
    assert.deepEqual(ids({ scopes: ['project'], tiers: [2] }), [other])
    assert.deepEqual(ids({ kind: 'decision' }), [user])
    assert.deepEqual(ids({ kind: 'fact' }).sort(), [global, repo, other].sort())
    assert.deepEqual(
      ids({ kind: ['fact', 'decision'] }).sort(),
      [global, user, repo, other].sort(),
      'a kind list matches every listed kind',
    )
    assert.equal(ids(undefined, 2).length, 2, 'limit caps the returned hits')

    assert.equal(index.count(db), 4)
    assert.equal(index.count(db, { scopes: ['global'] }), 1)
    assert.equal(index.count(db, { projectKey: 'E:/repo' }), 1)
    assert.equal(index.count(db, { tiers: [1] }), 1)
    assert.equal(index.count(db, { status: 'archived' }), 1)
    assert.equal(index.count(db, { kind: 'decision' }), 1)
    assert.equal(index.count(db, { status: 'all' }), 5, 'count ignores rows without a vector')

    const all = index.search(db, QUERY, { status: 'all' })
    assert.equal(all.scanned, 5, 'rows without a vector are never read as candidates')
    assert.equal(all.hits.length, index.count(db, { status: 'all' }))
    assert.equal(getMemory(db, unvectorized)?.vector, null)
  } finally {
    db.close()
  }
})

test('search skips rows whose embedding signature differs and counts them', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const current = makeMemory(db)
    const stale = makeMemory(db)
    index.upsert(db, current, AXIS_X)
    index.upsert(db, stale, AXIS_Y, 'openai-compatible|older-embedding|8')

    assert.equal(
      getMemory(db, current)?.embeddingSignature,
      SIGNATURE,
      'upsert defaults to the index signature',
    )
    assert.equal(getMemory(db, stale)?.embeddingSignature, 'openai-compatible|older-embedding|8')

    const result = index.search(db, QUERY)
    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [current],
      'a vector from another model must never be compared with the query',
    )
    assert.equal(result.scanned, 2)
    assert.equal(result.skippedSignature, 1)
    assert.equal(result.skippedInvalid, 0)
    assert.equal(index.count(db), 1)
  } finally {
    db.close()
  }
})

test('search rejects a query whose dimensions or values do not fit the index', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    assert.throws(() => index.search(db, vec([1, 0, 0, 0])), /expects 8/)
    assert.throws(() => index.search(db, new Float32Array(0)), /empty/)

    const notFinite = new Float32Array(8)
    notFinite[3] = Number.NaN
    assert.throws(() => index.search(db, notFinite), /finite/)

    const infinite = new Float32Array(8)
    infinite[0] = Number.POSITIVE_INFINITY
    assert.throws(() => index.search(db, infinite), /finite/)
  } finally {
    db.close()
  }
})

test('search stops after maxScan candidates ordered by updated_at descending', () => {
  const db = openDb(makeTempDir())
  try {
    const alpha = makeMemory(db, { l0: 'alpha' })
    const beta = makeMemory(db, { l0: 'beta' })
    const gamma = makeMemory(db, { l0: 'gamma' })
    const capped = createBruteForceIndex({ signature: SIGNATURE, maxScan: 2 })
    capped.upsert(db, alpha, AXIS_X)
    capped.upsert(db, beta, MIXED)
    capped.upsert(db, gamma, AXIS_Y)
    setUpdatedAt(db, alpha, 1_000)
    setUpdatedAt(db, beta, 2_000)
    setUpdatedAt(db, gamma, 3_000)

    const truncated = capped.search(db, QUERY)
    assert.equal(truncated.scanned, 2, 'only maxScan candidates may be read')
    assert.deepEqual(
      truncated.hits.map((hit) => hit.id),
      [beta, gamma],
      'the newest two rows are scanned, so the best overall row is never considered',
    )

    const full = createBruteForceIndex({ signature: SIGNATURE }).search(db, QUERY)
    assert.deepEqual(
      full.hits.map((hit) => hit.id),
      [alpha, beta, gamma],
      'without the cap the nearest row is found',
    )
    assert.equal(full.scanned, 3)
  } finally {
    db.close()
  }
})

test('search pages past the candidate page boundary without duplicates or lost rows', () => {
  const db = openDb(makeTempDir())
  try {
    const rowCount = 1005
    const ids: string[] = []
    const capped = createBruteForceIndex({ signature: SIGNATURE, maxScan: 1002 })
    db.exec('BEGIN')
    try {
      for (let row = 0; row < rowCount; row += 1) {
        const id = makeMemory(db, { l0: `row ${row}`, l1: `row ${row} body` })
        ids.push(id)
        // Rows 3 and 4 are the oldest candidates still inside the cap; rows
        // 0..2 are just outside it. Both groups match the query best, so a
        // wrong offset (or a missing second page) changes the expected hits.
        capped.upsert(db, id, row <= 4 ? AXIS_X : AXIS_Y)
        setUpdatedAt(db, id, 10_000 + row)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    const limit = 20
    const result = capped.search(db, QUERY, undefined, limit)

    assert.equal(result.scanned, 1002, 'one full page of 1000 plus a second page of 2')
    assert.ok(result.scanned <= capped.maxScan, 'the candidate cap is never exceeded')
    assert.equal(result.hits.length, limit)
    assert.equal(result.skippedSignature, 0)
    assert.equal(result.skippedInvalid, 0)

    const hitIds = result.hits.map((hit) => hit.id)
    assert.equal(new Set(hitIds).size, hitIds.length, 'no candidate may be read twice')

    // The two rows on the second page score 1 and must lead the ranking; every
    // other row inside the cap scores 0 and is ordered by id ascending.
    assert.deepEqual(hitIds.slice(0, 2), [ids[3], ids[4]].sort())
    for (const hit of result.hits.slice(0, 2)) assert.equal(hit.score, 1)
    for (const hit of result.hits.slice(2)) assert.equal(hit.score, 0)
    assert.deepEqual(
      result.hits.slice(2).map((hit) => hit.id),
      ids.slice(5).sort().slice(0, limit - 2),
      'ties are broken by id ascending',
    )
    for (const id of ids.slice(0, 3)) {
      assert.ok(!hitIds.includes(id), 'rows older than the cap are never candidates')
    }

    // With a cap above the row count the loop must end on the short page, not
    // on the cap: all 1005 rows are scanned and the three oldest become visible.
    const full = createBruteForceIndex({ signature: SIGNATURE, maxScan: 1500 }).search(
      db,
      QUERY,
      undefined,
      limit,
    )
    assert.equal(full.scanned, 1005, 'a short page is what ends the scan once candidates run out')
    assert.equal(full.hits.length, limit)
    assert.equal(new Set(full.hits.map((hit) => hit.id)).size, limit)
    assert.deepEqual(
      full.hits.slice(0, 5).map((hit) => hit.id),
      [ids[0], ids[1], ids[2], ids[3], ids[4]].sort(),
      'raising the cap reaches the rows the capped search could not see',
    )
    for (const hit of full.hits.slice(0, 5)) assert.equal(hit.score, 1)
    assert.deepEqual(
      full.hits.slice(5).map((hit) => hit.id),
      ids.slice(5).sort().slice(0, limit - 5),
    )
  } finally {
    db.close()
  }
})

test('a zero query vector scores every candidate 0 in id-ascending order', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const alpha = makeMemory(db, { l0: 'alpha' })
    const beta = makeMemory(db, { l0: 'beta' })
    const gamma = makeMemory(db, { l0: 'gamma' })
    index.upsert(db, alpha, AXIS_X)
    index.upsert(db, beta, MIXED)
    index.upsert(db, gamma, AXIS_Y)

    const result = index.search(db, new Float32Array(8))

    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [alpha, beta, gamma].sort(),
      'an undefined angle is a score of 0, so every tie breaks by id',
    )
    for (const hit of result.hits) assert.equal(hit.score, 0)
    assert.equal(result.scanned, 3)
    assert.equal(result.skippedSignature, 0)
    assert.equal(result.skippedInvalid, 0, 'a zero query is valid, not corrupt')
  } finally {
    db.close()
  }
})

test('a zero stored vector remains a hit scored 0 instead of being skipped', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const zero = makeMemory(db, { l0: 'zero' })
    const axis = makeMemory(db, { l0: 'axis' })
    index.upsert(db, zero, new Float32Array(8))
    index.upsert(db, axis, AXIS_X)
    assert.ok(
      getMemory(db, zero)?.vector instanceof Uint8Array,
      'the zero vector is stored, not rejected by upsert',
    )

    const result = index.search(db, QUERY)

    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [axis, zero],
      'a zero-norm row keeps its place in the result, scored 0',
    )
    assert.equal(result.hits[1].score, 0)
    assert.equal(result.scanned, 2)
    assert.equal(result.skippedInvalid, 0, 'a zero vector is valid data, not a corrupt blob')
    assert.equal(result.skippedSignature, 0)
    assert.equal(index.count(db), 2)
  } finally {
    db.close()
  }
})

test('remove clears the stored vector so searches and counts drop the row', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const kept = makeMemory(db)
    const dropped = makeMemory(db)
    index.upsert(db, kept, AXIS_X)
    index.upsert(db, dropped, AXIS_Y)
    assert.equal(index.count(db), 2)

    index.remove(db, dropped)

    assert.deepEqual(
      index.search(db, QUERY).hits.map((hit) => hit.id),
      [kept],
    )
    assert.equal(index.count(db), 1)
    const row = getMemory(db, dropped)
    assert.ok(row)
    assert.equal(row.vector, null, 'remove clears the vector bytes')
    assert.equal(row.embeddingSignature, null, 'remove clears the signature')
    assert.equal(row.l0, 'note', 'remove leaves the rest of the row intact')
    assert.doesNotThrow(() => index.remove(db, '00000000-0000-7000-8000-000000000000'))
  } finally {
    db.close()
  }
})

test('equal scores are ordered by id ascending', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const first = makeMemory(db)
    const second = makeMemory(db)
    index.upsert(db, first, AXIS_X)
    index.upsert(db, second, AXIS_X)

    const result = index.search(db, QUERY)
    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [first, second].sort(),
    )
    assert.equal(result.hits[0].score, result.hits[1].score)
  } finally {
    db.close()
  }
})

test('an empty store yields no hits', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    assert.deepEqual(index.search(db, QUERY), {
      hits: [],
      scanned: 0,
      skippedSignature: 0,
      skippedInvalid: 0,
    })
    assert.equal(index.count(db), 0)
  } finally {
    db.close()
  }
})

test('search skips stored vectors that are not finite or do not fit the query', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    const good = makeMemory(db)
    const notFinite = makeMemory(db)
    const truncated = makeMemory(db)
    const wrongDim = makeMemory(db)
    index.upsert(db, good, AXIS_X)

    const writeRaw = (id: string, bytes: Buffer): void => {
      db.prepare('UPDATE memories SET vector = ?, embedding_signature = ? WHERE id = ?').run(
        bytes,
        SIGNATURE,
        id,
      )
    }
    const notFiniteBytes = Buffer.alloc(8 * 4)
    notFiniteBytes.writeFloatLE(Number.NaN, 0)
    writeRaw(notFinite, notFiniteBytes)
    writeRaw(truncated, Buffer.from([1, 2, 3]))
    writeRaw(wrongDim, encodeVector([1, 0, 0, 0]))

    const result = index.search(db, QUERY)
    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [good],
      'a corrupt row must not break the whole search',
    )
    assert.equal(result.scanned, 4)
    assert.equal(result.skippedInvalid, 3)
    assert.equal(result.skippedSignature, 0)
    assert.equal(index.count(db), 4, 'count only asks whether a vector is stored')
  } finally {
    db.close()
  }
})

test('encodeVector writes little-endian float32 that decodeVector restores', () => {
  const buffer = encodeVector([0.25, -1.5, 0.1])
  assert.ok(Buffer.isBuffer(buffer))
  assert.equal(buffer.byteLength, 12)
  assert.equal(buffer.readFloatLE(0), 0.25)
  assert.equal(buffer.readFloatLE(4), -1.5)
  assert.equal(buffer.readFloatLE(8), Math.fround(0.1))

  const decoded = decodeVector(buffer)
  assert.ok(decoded instanceof Float32Array)
  assert.equal(decoded.length, 3)
  assert.equal(decoded[0], 0.25)
  assert.equal(decoded[1], -1.5)
  assert.equal(decoded[2], Math.fround(0.1))
  assert.deepEqual([...decodeVector(encodeVector(Float32Array.from([1, 2]), 2), 2)], [1, 2])
})

test('encodeVector and decodeVector reject invalid payloads and dimensions', () => {
  assert.throws(() => encodeVector([1, Number.NaN]), /finite/)
  assert.throws(() => encodeVector([1, Number.POSITIVE_INFINITY]), /finite/)
  assert.throws(() => encodeVector([1, Number.NEGATIVE_INFINITY]), /finite/)
  assert.throws(() => encodeVector([]), /empty/)
  assert.throws(() => encodeVector([1, 2], 3), /expects 3/)
  assert.throws(() => decodeVector(Buffer.from([1, 2, 3])), /multiple of 4/)
  assert.throws(() => decodeVector(Buffer.alloc(4), 2), /expects 2/)
  assert.throws(() => decodeVector(Buffer.alloc(0)), /empty/)
})

test('setMemoryVector reports whether it matched a row and clearMemoryVector resets it', () => {
  const db = openDb(makeTempDir())
  try {
    const id = makeMemory(db)
    const buffer = encodeVector(AXIS_X)
    assert.equal(setMemoryVector(db, id, buffer, SIGNATURE), true)
    assert.equal(getMemory(db, id)?.embeddingSignature, SIGNATURE)
    assert.ok(getMemory(db, id)?.vector instanceof Uint8Array)

    assert.equal(
      setMemoryVector(db, '00000000-0000-7000-8000-000000000000', buffer, SIGNATURE),
      false,
    )

    clearMemoryVector(db, id)
    assert.equal(getMemory(db, id)?.vector, null)
    assert.equal(getMemory(db, id)?.embeddingSignature, null)
  } finally {
    db.close()
  }
})

test('upsert throws when the memory row does not exist or the vector has the wrong size', () => {
  const db = openDb(makeTempDir())
  try {
    const index = createBruteForceIndex({ signature: SIGNATURE })
    assert.throws(() => index.upsert(db, '00000000-0000-7000-8000-000000000000', AXIS_X), /not found/i)

    const id = makeMemory(db)
    assert.equal(getMemory(db, id)?.vector, null, 'a rejected upsert stores nothing')
    assert.throws(() => index.upsert(db, id, vec([1, 0, 0, 0])), /expects 8/)
    assert.equal(getMemory(db, id)?.vector, null)
  } finally {
    db.close()
  }
})
