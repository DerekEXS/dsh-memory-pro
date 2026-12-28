/**
 * Vault API tests (T15): schema v6, the entry store, placeholder resolution,
 * automatic capture, HTTP-only `vault_use`, reveal approval, export/import and
 * the eight vault tools.
 *
 * Every test runs against a real temporary SQLite database. Cryptography is the
 * real AES-256-GCM implementation; only the network (`fetchImpl`) and the DSH
 * approval service are test doubles, so no test touches the network or a real
 * approval prompt.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Config } from '../../src/config.ts'
import { apply } from '../../src/index.ts'
import { migrate, SCHEMA_VERSION } from '../../src/store/migrations.ts'
import { openDb } from '../../src/store/db.ts'
import {
  addVaultEntry,
  countVaultEntries,
  deleteVaultEntry,
  findByFingerprint,
  getVaultEntry,
  listVaultEntries,
  setVaultAllowlist,
  touchVaultEntry,
  updateVaultEntry,
} from '../../src/store/vault.ts'
import { openEntry, sealEntry, createVault } from '../../src/vault/keyguard.ts'
import { memoryProtector } from '../../src/vault/keyprotector.ts'
import { randomBytes, type SealedBlob } from '../../src/vault/crypto.ts'
import {
  VaultApprovalError,
  VaultExportError,
  VaultUseError,
  createAutoCapture,
  exportVault,
  fingerprintOf,
  httpVaultUse as httpVaultUseImpl,
  importVault,
  newVaultId,
  removeVaultEntry,
  resolvePlaceholders,
  revealVaultEntry,
  type VaultApproval,
  type VaultAuditSink,
  type VaultDnsLookup,
  type VaultRuntime,
  type VaultUseOptions,
} from '../../src/vault/use.ts'

const FAST_SCRYPT = { N: 16384, r: 8, p: 1 }
const AAD_PREFIX = 'vault:'
const TEST_SECRET = 'sk-proj-AbCdEf0123456789xYz'

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-vault-api-'))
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

function schemaVersionOf(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined
  return row?.value
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  )
}

/** AAD of one vault entry, as specified by the T14 handoff. */
function aadOf(id: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}${id}:v1`, 'utf8')
}

function sealedOf(mk: Buffer, secret: string, id: string): SealedBlob {
  return sealEntry(mk, secret, aadOf(id))
}

interface TestRuntime extends VaultRuntime {
  readonly mk: Buffer
  setUnlocked(value: boolean): void
}

/**
 * Build an unlocked runtime over a real AES-256-GCM master key.
 *
 * This is the runtime-shaped API `apply` receives from the host after unlock.
 * `openRaw` exposes the raw master key only inside the test, which is how the
 * spec describes adapters that can provide it.
 */
function makeRuntime(overrides: Partial<VaultRuntime> = {}): TestRuntime {
  const mk = randomBytes(32)
  let unlocked = true
  return {
    cfg: { maxEntryBytes: 65536 },
    dataDir: makeDataDir(),
    mk,
    isUnlocked: () => unlocked,
    setUnlocked(value: boolean) {
      unlocked = value
    },
    lock() {
      unlocked = false
    },
    sealEntry(secret: string, aad: Buffer): SealedBlob {
      if (!unlocked) throw new Error('vault is locked')
      return openEntrySeal(mk, secret, aad)
    },
    openEntry(blob: SealedBlob, aad: Buffer): string {
      if (!unlocked) throw new Error('vault is locked')
      return openEntry(mk, blob, aad)
    },
    openRaw: () => mk,
    ...overrides,
  }
}

function openEntrySeal(mk: Buffer, secret: string, aad: Buffer): SealedBlob {
  return sealEntry(mk, secret, aad)
}

/** Audit sink that records what the vault wrote, for no-secret assertions. */
function makeAuditSink(): { sink: VaultAuditSink; rows: Array<Parameters<VaultAuditSink>[0]> } {
  const rows: Array<Parameters<VaultAuditSink>[0]> = []
  return {
    sink(entry) {
      rows.push(entry)
    },
    rows,
  }
}

function auditRows(db: DatabaseSync, action: string): Array<{ actor: string; action: string; detail: string | null }> {
  return db
    .prepare('SELECT actor, action, detail FROM audit_log WHERE action = ? ORDER BY id')
    .all(action) as Array<{ actor: string; action: string; detail: string | null }>
}

// ---------------------------------------------------------------------------
// Schema v6 and the entry store
// ---------------------------------------------------------------------------

test('schema v6 adds vault entry metadata columns and keeps v5 rows', () => {
  const db = new DatabaseSync(':memory:')
  try {
    assert.equal(SCHEMA_VERSION, 19)
    migrate(db, 5)
    assert.equal(schemaVersionOf(db), '5')
    assert.deepEqual(
      ['fingerprint', 'allowlist', 'auto'].filter((column) =>
        tableColumns(db, 'vault_entries').includes(column),
      ),
      [],
      'v5 has none of the v6 metadata columns',
    )

    db.prepare(
      `INSERT INTO vault_entries
         (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'legacy-1',
      'Legacy entry',
      Buffer.from([1, 2, 3]),
      Buffer.alloc(12, 1),
      Buffer.alloc(16, 2),
      1000,
      2000,
      3000,
      4,
      '{"legacy":true}',
    )

    migrate(db)
    assert.equal(schemaVersionOf(db), String(SCHEMA_VERSION))
    const columns = tableColumns(db, 'vault_entries')
    for (const column of ['fingerprint', 'allowlist', 'auto']) {
      assert.ok(columns.includes(column), `missing vault_entries column ${column}`)
    }
    const index = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_vault_entries_fingerprint'",
      )
      .get()
    assert.ok(index, 'the fingerprint index exists')

    const row = db
      .prepare(
        `SELECT name, created_at, updated_at, last_used_at, uses, meta, auto, allowlist, fingerprint
           FROM vault_entries WHERE id = ?`,
      )
      .get('legacy-1') as {
      name: string
      created_at: number
      updated_at: number
      last_used_at: number
      uses: number
      meta: string
      auto: number
      allowlist: string | null
      fingerprint: string | null
    }
    assert.equal(row.name, 'Legacy entry', 'the v5 row survives the upgrade')
    assert.equal(row.created_at, 1000)
    assert.equal(row.updated_at, 2000)
    assert.equal(row.last_used_at, 3000)
    assert.equal(row.uses, 4)
    assert.equal(row.meta, '{"legacy":true}')
    assert.equal(row.auto, 0, 'legacy rows are not auto-captured')
    assert.equal(row.allowlist, null)
    assert.equal(row.fingerprint, null)

    // Idempotent: repeating the migration changes nothing and keeps one row.
    migrate(db)
    migrate(db)
    const count = db.prepare('SELECT COUNT(*) AS n FROM vault_entries').get() as { n: number }
    assert.equal(count.n, 1)
  } finally {
    db.close()
  }
})

test('addVaultEntry and getVaultEntry round-trip typed fields', () => {
  const db = makeDb()
  try {
    const id = 'entry-1'
    addVaultEntry(db, {
      id,
      name: 'Deploy token',
      ciphertext: Buffer.from([1, 2, 3]),
      nonce: Buffer.alloc(12, 4),
      tag: Buffer.alloc(16, 5),
      allowlist: ['api.example.com', 'API.Example.COM:8443'],
      auto: false,
      fingerprint: 'fp-1',
      meta: { source: 'manual' },
      createdAt: 1000,
      updatedAt: 2000,
    })

    const row = getVaultEntry(db, id)
    assert.ok(row)
    assert.equal(row.id, id)
    assert.equal(row.name, 'Deploy token')
    assert.deepEqual(row.ciphertext, Buffer.from([1, 2, 3]))
    assert.deepEqual(row.nonce, Buffer.alloc(12, 4))
    assert.deepEqual(row.tag, Buffer.alloc(16, 5))
    assert.deepEqual(row.allowlist, ['api.example.com', 'API.Example.COM:8443'])
    assert.equal(row.auto, false)
    assert.equal(row.fingerprint, 'fp-1')
    assert.deepEqual(row.meta, { source: 'manual' })
    assert.equal(row.createdAt, 1000)
    assert.equal(row.updatedAt, 2000)
    assert.equal(row.lastUsedAt, null)
    assert.equal(row.uses, 0)

    assert.equal(getVaultEntry(db, 'missing'), null)
  } finally {
    db.close()
  }
})

test('the entry store tolerates a corrupt allowlist and meta without failing', () => {
  const db = makeDb()
  try {
    db.prepare(
      `INSERT INTO vault_entries
         (id, name, ciphertext, nonce, tag, created_at, updated_at, allowlist, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'broken',
      'Broken row',
      Buffer.from([1]),
      Buffer.alloc(12),
      Buffer.alloc(16),
      1,
      2,
      'not-json',
      '{broken',
    )
    const row = getVaultEntry(db, 'broken')!
    assert.deepEqual(row.allowlist, [])
    assert.equal(row.meta, null)
  } finally {
    db.close()
  }
})

test('listVaultEntries returns every row and findByFingerprint finds one', () => {
  const db = makeDb()
  try {
    for (const [id, fingerprint] of [
      ['a', null],
      ['b', 'fp-b'],
      ['c', 'fp-c'],
    ] as const) {
      addVaultEntry(db, {
        id,
        name: `Entry ${id}`,
        ciphertext: Buffer.from([1]),
        nonce: Buffer.alloc(12),
        tag: Buffer.alloc(16),
        fingerprint,
        createdAt: 1000 + id.charCodeAt(0),
        updatedAt: 1000,
      })
    }
    assert.deepEqual(
      listVaultEntries(db).map((row) => row.id),
      ['a', 'b', 'c'],
      'rows are ordered by creation time',
    )
    assert.equal(countVaultEntries(db), 3)
    assert.equal(findByFingerprint(db, 'fp-b')?.id, 'b')
    assert.equal(findByFingerprint(db, 'missing'), null)
  } finally {
    db.close()
  }
})

test('updateVaultEntry, touchVaultEntry and deleteVaultEntry change only their fields', () => {
  const db = makeDb()
  try {
    addVaultEntry(db, {
      id: 'entry-1',
      name: 'Old',
      ciphertext: Buffer.from([1]),
      nonce: Buffer.alloc(12, 1),
      tag: Buffer.alloc(16, 1),
      allowlist: [],
      meta: { a: 1 },
      createdAt: 100,
      updatedAt: 100,
    })

    assert.equal(
      updateVaultEntry(db, 'entry-1', {
        name: 'New',
        ciphertext: Buffer.from([2, 2]),
        nonce: Buffer.alloc(12, 2),
        tag: Buffer.alloc(16, 2),
        allowlist: ['api.example.com'],
        meta: { b: 2 },
        updatedAt: 200,
      }),
      true,
    )
    const updated = getVaultEntry(db, 'entry-1')!
    assert.equal(updated.name, 'New')
    assert.deepEqual(updated.ciphertext, Buffer.from([2, 2]))
    assert.deepEqual(updated.allowlist, ['api.example.com'])
    assert.deepEqual(updated.meta, { b: 2 })
    assert.equal(updated.updatedAt, 200)
    assert.equal(updated.createdAt, 100, 'the creation time never changes')

    touchVaultEntry(db, 'entry-1', 300)
    const touched = getVaultEntry(db, 'entry-1')!
    assert.equal(touched.lastUsedAt, 300)
    assert.equal(touched.uses, 1)
    touchVaultEntry(db, 'entry-1', 400)
    assert.equal(getVaultEntry(db, 'entry-1')!.uses, 2)

    assert.equal(updateVaultEntry(db, 'missing', { updatedAt: 1 }), false)
    assert.equal(deleteVaultEntry(db, 'entry-1'), true)
    assert.equal(deleteVaultEntry(db, 'entry-1'), false)
    assert.equal(getVaultEntry(db, 'entry-1'), null)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Fingerprints and automatic capture
// ---------------------------------------------------------------------------

test('fingerprintOf is a stable keyed fingerprint, never the secret itself', () => {
  const mk = randomBytes(32)
  const other = randomBytes(32)
  const first = fingerprintOf(mk, TEST_SECRET)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(fingerprintOf(mk, TEST_SECRET), first, 'the same key and secret repeat')
  assert.notEqual(fingerprintOf(other, TEST_SECRET), first, 'another key gives another fingerprint')
  assert.notEqual(fingerprintOf(mk, `${TEST_SECRET}x`), first)
  assert.ok(!first.includes(TEST_SECRET))
})

test('the keyguard vault fingerprints secrets without exposing the master key', async () => {
  const vault = createVault(
    makeDataDir(),
    { keyProtector: 'memory', autoLockMinutes: 0 },
    {
      device: { source: 'host-fallback', secret: randomBytes(32) },
      protector: memoryProtector(),
      scrypt: FAST_SCRYPT,
      hasEntries: () => false,
      logger: { warn() {} },
    },
  )
  await vault.unlock('test-passphrase')
  const fingerprint = vault.fingerprint(TEST_SECRET)
  assert.match(fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(vault.fingerprint(TEST_SECRET), fingerprint, 'the same secret repeats')
  assert.notEqual(vault.fingerprint(`${TEST_SECRET}x`), fingerprint)
  assert.ok(!fingerprint.includes(TEST_SECRET), 'the fingerprint is not the secret')
  vault.lock()
  assert.throws(() => vault.fingerprint(TEST_SECRET), /locked/i)
})

test('createAutoCapture stores a new secret and reuses the id on capture again', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    const capture = createAutoCapture({ db, runtime, now: () => 1000 })
    const placeholder = await capture.capture({
      value: TEST_SECRET,
      pattern: 'openai-key',
      context: '{"sessionId":"s1"}',
    })
    assert.match(placeholder, /^\{\{vault:[A-Za-z0-9_-]{1,64}\}\}$/)
    const id = placeholder.slice('{{vault:'.length, -2)
    assert.equal(listVaultEntries(db).length, 1)

    const row = getVaultEntry(db, id)!
    assert.equal(row.name, 'auto:openai-key')
    assert.equal(row.auto, true)
    assert.deepEqual(row.allowlist, [])
    assert.equal(row.fingerprint, fingerprintOf(runtime.mk, TEST_SECRET))
    assert.equal(runtime.openEntry({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, aadOf(id)), TEST_SECRET)
    assert.deepEqual(row.meta, {
      source: 'auto-capture',
      pattern: 'openai-key',
      context: '{"sessionId":"s1"}',
    })

    const again = await capture.capture({ value: TEST_SECRET, pattern: 'openai-key' })
    assert.equal(again, placeholder, 'the same secret reuses its entry')
    assert.equal(countVaultEntries(db), 1)
    assert.equal(getVaultEntry(db, id)!.uses, 1, 'a deduplicated capture counts as a use')

    const rows = auditRows(db, 'vault_auto_capture')
    assert.equal(rows.length, 2)
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    db.close()
  }
})

test('createAutoCapture serializes concurrent captures and rechecks inside the write transaction', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    // Optional v19 hardening: production does not require this index, but capture
    // must remain correct when it is present.
    db.exec(`
      CREATE UNIQUE INDEX idx_vault_entries_auto_fingerprint_test
      ON vault_entries(fingerprint)
      WHERE auto = 1 AND fingerprint IS NOT NULL
    `)
    const capture = createAutoCapture({ db, runtime, now: () => 1000 })
    const placeholders = await Promise.all(
      Array.from({ length: 12 }, () =>
        capture.capture({ value: TEST_SECRET, pattern: 'openai-key' }),
      ),
    )

    assert.equal(new Set(placeholders).size, 1, 'every caller receives the same entry')
    assert.equal(countVaultEntries(db), 1, 'the transaction recheck prevents duplicate inserts')
    const id = placeholders[0].slice('{{vault:'.length, -2)
    assert.equal(getVaultEntry(db, id)!.uses, 11, 'each deduplicated capture counts as a use')
    const rows = auditRows(db, 'vault_auto_capture')
    assert.equal(rows.length, 12)
    assert.equal(
      rows.filter((row) => (JSON.parse(row.detail ?? '{}') as { deduplicated?: boolean }).deduplicated).length,
      11,
    )
  } finally {
    db.close()
  }
})

test('createAutoCapture does not store anything while the vault is locked', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  runtime.setUnlocked(false)
  try {
    const capture = createAutoCapture({ db, runtime })
    await assert.rejects(
      () => capture.capture({ value: TEST_SECRET, pattern: 'openai-key' }),
      /locked/i,
    )
    assert.equal(countVaultEntries(db), 0)
  } finally {
    db.close()
  }
})

test('a capture with a fingerprint-less runtime still deduplicates by plaintext', async () => {
  const db = makeDb()
  const base = makeRuntime()
  const runtime: VaultRuntime = {
    cfg: base.cfg,
    dataDir: base.dataDir,
    isUnlocked: base.isUnlocked,
    lock: base.lock,
    sealEntry: base.sealEntry,
    openEntry: base.openEntry,
  }
  try {
    const capture = createAutoCapture({ db, runtime })
    const first = await capture.capture({ value: TEST_SECRET, pattern: 'openai-key' })
    const second = await capture.capture({ value: TEST_SECRET, pattern: 'openai-key' })
    assert.equal(second, first)
    assert.equal(countVaultEntries(db), 1)
  } finally {
    db.close()
  }
})

test('the fingerprint-miss fallback only decrypts rows without a fingerprint and backfills once', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  let opened = 0
  const counting: VaultRuntime = {
    ...runtime,
    openEntry(blob, aad) {
      opened += 1
      return runtime.openEntry(blob, aad)
    },
  }
  try {
    // A legacy entry: written before fingerprints existed (fingerprint NULL).
    const legacyBlob = runtime.sealEntry(TEST_SECRET, aadOf('legacy'))
    addVaultEntry(db, {
      id: 'legacy',
      name: 'legacy',
      ciphertext: legacyBlob.ciphertext,
      nonce: legacyBlob.nonce,
      tag: legacyBlob.tag,
      allowlist: [],
      fingerprint: null,
    })
    // An entry that already has a fingerprint (not this secret) must never be
    // decrypted by the fallback.
    addSealedEntry(db, runtime, 'known', 'other-secret-value', { allowlist: [] })
    opened = 0

    const capture = createAutoCapture({ db, runtime: counting })
    const placeholder = await capture.capture({ value: TEST_SECRET, pattern: 'openai-key' })
    assert.equal(placeholder, '{{vault:legacy}}')
    assert.equal(opened, 1, 'only the fingerprint-less row was decrypted')
    const backfilled = getVaultEntry(db, 'legacy')!
    assert.equal(backfilled.fingerprint, fingerprintOf(runtime.mk, TEST_SECRET))
    assert.equal(backfilled.uses, 1)

    // The backfilled row is now found by fingerprint: no more decryption.
    opened = 0
    const again = await capture.capture({ value: TEST_SECRET, pattern: 'openai-key' })
    assert.equal(again, placeholder)
    assert.equal(opened, 0, 'the fingerprint lookup answers without decrypting')
    assert.equal(countVaultEntries(db), 2)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Placeholders
// ---------------------------------------------------------------------------

test('resolvePlaceholders never expands text in either mode and reports each id once', () => {
  const text = 'key {{vault:key-1}} and again {{vault:key-1}} plus {{vault:key_2}}'
  assert.deepEqual(resolvePlaceholders(text), {
    text,
    ids: ['key-1', 'key_2'],
  })
  assert.deepEqual(resolvePlaceholders(text, { mode: 'inject' }), {
    text,
    ids: ['key-1', 'key_2'],
  })
  assert.equal(resolvePlaceholders('no placeholders').text, 'no placeholders')
  assert.deepEqual(resolvePlaceholders('no placeholders').ids, [])
})

// ---------------------------------------------------------------------------
// HTTP-only vault_use
// ---------------------------------------------------------------------------

/** Add one sealed entry for the HTTP/reveal tests. */
function addSealedEntry(
  db: DatabaseSync,
  runtime: VaultRuntime,
  id: string,
  secret: string,
  options: { allowlist?: string[]; auto?: boolean; meta?: unknown } = {},
): void {
  const blob = runtime.sealEntry(secret, aadOf(id))
  const mk = runtime.openRaw?.()
  assert.ok(mk, 'the test runtime exposes its master key')
  addVaultEntry(db, {
    id,
    name: `entry ${id}`,
    ciphertext: blob.ciphertext,
    nonce: blob.nonce,
    tag: blob.tag,
    allowlist: options.allowlist ?? [],
    auto: options.auto ?? false,
    fingerprint: fingerprintOf(mk, secret),
    meta: options.meta ?? null,
  })
}

interface FetchCall {
  url: string
  init: RequestInit
}

/** Fake fetch that records the call and serves one scripted response. */
function fakeFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return await handler(call)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

const publicLookup: VaultDnsLookup = async () => [{ address: '93.184.216.34', family: 4 }]

/** A resolver whose answer can be released after its caller has stopped waiting. */
function deferredDnsLookup(): {
  lookup: VaultDnsLookup
  started: Promise<void>
  resolve(address: string): void
} {
  let notifyStarted!: () => void
  let resolveAnswers!: (answers: Array<{ address: string; family: 4 | 6 }>) => void
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve
  })
  const answers = new Promise<Array<{ address: string; family: 4 | 6 }>>((resolve) => {
    resolveAnswers = resolve
  })
  return {
    started,
    async lookup() {
      notifyStarted()
      return await answers
    },
    resolve(address) {
      resolveAnswers([{ address, family: address.includes(':') ? 6 : 4 }])
    },
  }
}

/** Keep direct API tests offline while exercising the production DNS policy. */
function httpVaultUse(
  deps: Parameters<typeof httpVaultUseImpl>[0],
  input: Parameters<typeof httpVaultUseImpl>[1],
): ReturnType<typeof httpVaultUseImpl> {
  const options: VaultUseOptions = { lookup: publicLookup, ...deps.options }
  return httpVaultUseImpl({ ...deps, options }, input)
}

test('newVaultId returns a URL-safe random id', () => {
  const first = newVaultId()
  const second = newVaultId()
  assert.match(first, /^[A-Za-z0-9_-]{22}$/)
  assert.notEqual(first, second)
})

test('httpVaultUse rejects non-HTTP protocols, malformed URLs and unknown entries', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const { sink } = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
    const deps = { db, runtime, fetchImpl, audit: sink }

    await assert.rejects(
      () => httpVaultUse(deps, { id: 'entry-1', url: 'ftp://api.example.com/x' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'unsupported-protocol',
    )
    await assert.rejects(
      () => httpVaultUse(deps, { id: 'entry-1', url: 'not a url' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'invalid-url',
    )
    await assert.rejects(
      () => httpVaultUse(deps, { id: 'missing', url: 'https://api.example.com/x' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'not-found',
    )
    assert.equal(calls.length, 0, 'no request leaves the process for a rejected call')
  } finally {
    db.close()
  }
})

test('httpVaultUse enforces the per-entry host allowlist and the method whitelist', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const { sink } = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'empty', TEST_SECRET)
    addSealedEntry(db, runtime, 'listed', TEST_SECRET, { allowlist: ['API.Example.com'] })
    const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
    const deps = { db, runtime, fetchImpl, audit: sink }

    await assert.rejects(
      () => httpVaultUse(deps, { id: 'empty', url: 'https://api.example.com/x' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'host-not-allowed',
      'an empty allowlist refuses every host',
    )
    await assert.rejects(
      () => httpVaultUse(deps, { id: 'listed', url: 'https://evil.example.com/x' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'host-not-allowed',
    )
    await assert.rejects(
      () => httpVaultUse(deps, { id: 'listed', url: 'https://api.example.com:8443/x' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'host-not-allowed',
      'the port is part of the host',
    )
    await assert.rejects(
      () => httpVaultUse(deps, { id: 'listed', url: 'https://api.example.com/x', method: 'TRACE' }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'invalid-method',
    )
    assert.equal(calls.length, 0, 'a denied host is never contacted')
  } finally {
    db.close()
  }
})

test('httpVaultUse rejects every non-global destination before opening the secret', async () => {
  const db = makeDb()
  const base = makeRuntime()
  let opened = 0
  const runtime: VaultRuntime = {
    ...base,
    openEntry(blob, aad) {
      opened += 1
      return base.openEntry(blob, aad)
    },
  }
  const { sink } = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  try {
    const privateUrls = [
      'http://10.1.2.3/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://[fd00::1]/',
    ]
    const nonGlobalUrls = [
      'http://0.0.0.0/',
      'http://127.0.0.1/',
      'http://169.254.1.1/',
      'http://100.64.0.1/',
      'http://100.127.255.254/',
      'http://192.0.0.1/',
      'http://192.0.2.1/',
      'http://198.18.0.1/',
      'http://198.19.255.254/',
      'http://203.0.113.1/',
      'http://224.0.0.1/',
      'http://240.0.0.1/',
      'http://255.255.255.255/',
      'http://[::]/',
      'http://[::1]/',
      'http://[::808:808]/',
      'http://[fe80::1]/',
      'http://[100::1]/',
      'http://[2001::1]/',
      'http://[2001:2::1]/',
      'http://[2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff]/',
      'http://[2001:db8::1]/',
      'http://[2002::1]/',
      'http://[3fff::1]/',
      'http://[3fff:fff::1]/',
      'http://[ff02::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://[64:ff9b::808:808]/',
      'http://[64:ff9b:1::7f00:1]/',
    ]
    for (const [index, url] of [...privateUrls, ...nonGlobalUrls].entries()) {
      const id = `blocked-default-${index}`
      addSealedEntry(db, runtime, id, TEST_SECRET, { allowlist: [new URL(url).host] })
      await assert.rejects(
        () => httpVaultUse({ db, runtime, fetchImpl, audit: sink }, { id, url }),
        (error: unknown) => error instanceof VaultUseError && error.code === 'address-not-allowed',
        url,
      )
    }
    for (const [index, url] of nonGlobalUrls.entries()) {
      const id = `blocked-private-option-${index}`
      addSealedEntry(db, runtime, id, TEST_SECRET, { allowlist: [new URL(url).host] })
      await assert.rejects(
        () =>
          httpVaultUse(
            { db, runtime, fetchImpl, audit: sink, options: { allowPrivateNetworks: true } },
            { id, url },
          ),
        (error: unknown) => error instanceof VaultUseError && error.code === 'address-not-allowed',
        `${url} (allowPrivateNetworks=true)`,
      )
    }

    const privateLookup: VaultDnsLookup = async () => [{ address: '10.0.0.8', family: 4 }]
    addSealedEntry(db, runtime, 'dns-private', TEST_SECRET, { allowlist: ['internal.example'] })
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: sink, options: { lookup: privateLookup } },
          { id: 'dns-private', url: 'https://internal.example/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'address-not-allowed',
    )
    assert.equal(calls.length, 0, 'a blocked destination is never contacted')
    assert.equal(opened, 0, 'network policy runs before decryption')
  } finally {
    db.close()
  }
})

test('httpVaultUse rejects non-global DNS answers even with private networks enabled', async () => {
  const db = makeDb()
  const base = makeRuntime()
  let opened = 0
  const runtime: VaultRuntime = {
    ...base,
    openEntry(blob, aad) {
      opened += 1
      return base.openEntry(blob, aad)
    },
  }
  const { sink } = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  try {
    addSealedEntry(db, runtime, 'dns-blocked', TEST_SECRET, { allowlist: ['target.example'] })
    const addresses = [
      '100.64.0.1',
      '192.0.0.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::808:808',
      '64:ff9b:1::7f00:1',
      '2001::1',
      '2001:2::1',
      '2001:db8::1',
      '2002::1',
      '3fff::1',
      'ff02::1',
    ]
    for (const address of addresses) {
      const lookup: VaultDnsLookup = async () => [
        { address, family: address.includes(':') ? 6 : 4 },
      ]
      await assert.rejects(
        () =>
          httpVaultUse(
            {
              db,
              runtime,
              fetchImpl,
              audit: sink,
              options: { lookup, allowPrivateNetworks: true },
            },
            { id: 'dns-blocked', url: 'https://target.example/' },
          ),
        (error: unknown) => error instanceof VaultUseError && error.code === 'address-not-allowed',
        address,
      )
    }
    assert.equal(calls.length, 0)
    assert.equal(opened, 0, 'every DNS answer is checked before decryption')
  } finally {
    db.close()
  }
})

test('httpVaultUse permits global unicast IPv4 and IPv6 literals', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const { sink } = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  try {
    for (const [index, url] of [
      'http://8.8.8.8/',
      'http://93.184.216.34/',
      'http://[2001:4860:4860::8888]/',
      'http://[2606:4700:4700::1111]/',
    ].entries()) {
      const id = `public-${index}`
      addSealedEntry(db, runtime, id, TEST_SECRET, { allowlist: [new URL(url).host] })
      const result = await httpVaultUse(
        { db, runtime, fetchImpl, audit: sink },
        { id, url },
      )
      assert.equal(result.status, 200, url)
    }
    assert.equal(calls.length, 4)
  } finally {
    db.close()
  }
})

test('httpVaultUse supports explicit private-network and CIDR exceptions', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const { sink } = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  try {
    for (const [index, url] of ['http://10.0.0.1/', 'http://[fd00::1]/'].entries()) {
      const id = `private-${index}`
      addSealedEntry(db, runtime, id, TEST_SECRET, { allowlist: [new URL(url).host] })
      const result = await httpVaultUse(
        { db, runtime, fetchImpl, audit: sink, options: { allowPrivateNetworks: true } },
        { id, url },
      )
      assert.equal(result.status, 200)
    }

    const loopback = 'http://127.0.0.1/'
    addSealedEntry(db, runtime, 'loopback', TEST_SECRET, { allowlist: ['127.0.0.1'] })
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: sink, options: { allowPrivateNetworks: true } },
          { id: 'loopback', url: loopback },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'address-not-allowed',
      'allowPrivateNetworks does not silently include loopback',
    )
    const allowed = await httpVaultUse(
      {
        db,
        runtime,
        fetchImpl,
        audit: sink,
        options: { allowedCidrs: ['127.0.0.0/8'] },
      },
      { id: 'loopback', url: loopback },
    )
    assert.equal(allowed.status, 200)

    const exceptions = [
      ['http://100.64.0.1/', '100.64.0.0/10'],
      ['http://192.0.0.1/', '192.0.0.0/24'],
      ['http://[64:ff9b::7f00:1]/', '64:ff9b::/96'],
      ['http://[64:ff9b::7f00:1]/', '127.0.0.0/8'],
      ['http://[64:ff9b:1::7f00:1]/', '64:ff9b:1::/48'],
      ['http://[2001:2::1]/', '2001::/23'],
      ['http://[3fff::1]/', '3fff::/20'],
      ['http://[ff02::1]/', 'ff00::/8'],
    ] as const
    for (const [index, [url, cidr]] of exceptions.entries()) {
      const id = `cidr-${index}`
      addSealedEntry(db, runtime, id, TEST_SECRET, { allowlist: [new URL(url).host] })
      const result = await httpVaultUse(
        {
          db,
          runtime,
          fetchImpl,
          audit: sink,
          options: { allowPrivateNetworks: true, allowedCidrs: [cidr] },
        },
        { id, url },
      )
      assert.equal(result.status, 200, `${url} requires the explicit ${cidr} exception`)
    }
    assert.equal(calls.length, 3 + exceptions.length)
  } finally {
    db.close()
  }
})

test('httpVaultUse fails closed on mixed DNS answers and invalid network options', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const { sink } = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  try {
    addSealedEntry(db, runtime, 'mixed', TEST_SECRET, { allowlist: ['mixed.example'] })
    const mixedLookup: VaultDnsLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.0.2', family: 4 },
    ]
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: sink, options: { lookup: mixedLookup } },
          { id: 'mixed', url: 'https://mixed.example/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'address-not-allowed',
    )
    await assert.rejects(
      () =>
        httpVaultUse(
          {
            db,
            runtime,
            fetchImpl,
            audit: sink,
            options: { allowedCidrs: ['not-a-cidr'] },
          },
          { id: 'mixed', url: 'https://mixed.example/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'invalid-network-options',
    )
    const failedLookup: VaultDnsLookup = async () => {
      throw new Error('DNS unavailable')
    }
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: sink, options: { lookup: failedLookup } },
          { id: 'mixed', url: 'https://mixed.example/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'dns-failed',
    )
    assert.equal(calls.length, 0)
  } finally {
    db.close()
  }
})

test('httpVaultUse enforces the DNS deadline when the resolver ignores abort', { timeout: 1000 }, async () => {
  const db = makeDb()
  const base = makeRuntime()
  let opened = 0
  const runtime: VaultRuntime = {
    ...base,
    openEntry(blob, aad) {
      opened += 1
      return base.openEntry(blob, aad)
    },
  }
  const audit = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  const pending = deferredDnsLookup()
  try {
    addSealedEntry(db, runtime, 'dns-timeout', TEST_SECRET, { allowlist: ['slow.example'] })
    const request = httpVaultUse(
      {
        db,
        runtime,
        fetchImpl,
        audit: audit.sink,
        timeoutMs: 20,
        options: { lookup: pending.lookup },
      },
      { id: 'dns-timeout', url: 'https://slow.example/' },
    )
    await pending.started
    await assert.rejects(
      () => request,
      (error: unknown) => error instanceof VaultUseError && error.code === 'timeout',
    )
    pending.resolve('93.184.216.34')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(opened, 0, 'a late DNS answer never opens the secret')
    assert.equal(calls.length, 0, 'a late DNS answer never reaches fetch')
    const rows = audit.rows.filter((entry) => entry.action === 'vault_use')
    assert.equal(rows.length, 1, 'the late answer adds no second outcome')
    assert.equal((rows[0].detail as { error?: string }).error, 'timeout')
  } finally {
    db.close()
  }
})

test('httpVaultUse cancels DNS immediately and ignores a late answer', { timeout: 1000 }, async () => {
  const db = makeDb()
  const base = makeRuntime()
  let opened = 0
  const runtime: VaultRuntime = {
    ...base,
    openEntry(blob, aad) {
      opened += 1
      return base.openEntry(blob, aad)
    },
  }
  const audit = makeAuditSink()
  const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
  const pending = deferredDnsLookup()
  let lookupCalls = 0
  const lookup: VaultDnsLookup = (hostname, options) => {
    lookupCalls += 1
    return pending.lookup(hostname, options)
  }
  try {
    addSealedEntry(db, runtime, 'dns-cancel', TEST_SECRET, { allowlist: ['slow.example'] })
    const deps = {
      db,
      runtime,
      fetchImpl,
      audit: audit.sink,
      timeoutMs: 10_000,
      options: { lookup },
    }
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    await assert.rejects(
      () =>
        httpVaultUse(deps, {
          id: 'dns-cancel',
          url: 'https://slow.example/',
          signal: alreadyAborted.signal,
        }),
      (error: unknown) => error instanceof VaultUseError && error.code === 'cancelled',
    )
    assert.equal(lookupCalls, 0, 'an already-aborted call never starts DNS')

    const controller = new AbortController()
    const request = httpVaultUse(
      deps,
      { id: 'dns-cancel', url: 'https://slow.example/', signal: controller.signal },
    )
    await pending.started
    controller.abort()
    await assert.rejects(
      () => request,
      (error: unknown) => error instanceof VaultUseError && error.code === 'cancelled',
    )
    pending.resolve('93.184.216.34')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(opened, 0, 'cancellation prevents decryption')
    assert.equal(calls.length, 0, 'cancellation prevents fetch')
    const rows = audit.rows.filter((entry) => entry.action === 'vault_use')
    assert.equal(rows.length, 2)
    assert.ok(rows.every((entry) => (entry.detail as { error?: string }).error === 'cancelled'))
  } finally {
    db.close()
  }
})

test('httpVaultUse injects the secret into the URL and headers of a manual-redirect request', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    const { fetchImpl, calls } = fakeFetch(
      () => new Response(`{"echo":"${TEST_SECRET}"}`, {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const result = await httpVaultUse(
      { db, runtime, fetchImpl, audit: audit.sink, now: () => 5000 },
      {
        id: 'entry-1',
        url: 'https://api.example.com/v1/items?token={{secret}}',
        method: 'post',
        headers: { authorization: 'Bearer {{secret}}' },
      },
    )

    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `https://api.example.com/v1/items?token=${TEST_SECRET}`)
    const headers = calls[0].init.headers as Record<string, string>
    assert.equal(headers.authorization, `Bearer ${TEST_SECRET}`)
    assert.ok(headers['user-agent'], 'a default user agent is sent')
    assert.equal(calls[0].init.redirect, 'manual', '3xx responses are never followed')
    assert.equal(calls[0].init.method, 'POST')

    assert.equal(result.status, 201)
    assert.equal(result.host, 'api.example.com')
    assert.equal(result.contentType, 'application/json')
    assert.equal(result.truncated, false)
    assert.ok(!result.bodyExcerpt.includes(TEST_SECRET), 'the response excerpt never carries the secret')

    const row = getVaultEntry(db, 'entry-1')!
    assert.equal(row.uses, 1)
    assert.equal(row.lastUsedAt, 5000)

    const audits = audit.rows.filter((entry) => entry.action === 'vault_use')
    assert.equal(audits.length, 1)
    assert.deepEqual(audits[0].detail, {
      id: 'entry-1',
      host: 'api.example.com',
      method: 'POST',
      status: 201,
      ok: true,
      dnsRebindingResidual: true,
    })
    assert.doesNotMatch(JSON.stringify(audits[0]), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    db.close()
  }
})

test('httpVaultUse validates the URL after substitution, not just the template (R17c)', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    // A secret whose value is itself URL syntax: it escapes the template host.
    addSealedEntry(db, runtime, 'portal', '@evil.example/', { allowlist: ['api.example.com'] })
    addSealedEntry(db, runtime, 'userinfo', 'user:pass', { allowlist: ['api.example.com'] })
    const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
    const deps = { db, runtime, fetchImpl, audit: audit.sink }

    // The template host passes the allowlist; the secret expands into URL syntax
    // and moves the request to another host. This is the prompt-injection shape:
    // `https://{{secret}}@api.example.com/` with a secret containing `@evil...`.
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: audit.sink },
          { id: 'portal', url: 'https://{{secret}}@api.example.com/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'host-not-allowed',
      'a secret that changes the final host is refused',
    )
    assert.equal(calls.length, 0, 'the request never leaves the process')
    const denied = audit.rows.filter((entry) => entry.action === 'vault_use')
    assert.equal(denied.length, 1)
    assert.equal((denied[0].detail as { error?: string }).error, 'host-not-allowed')
    assert.equal(
      (denied[0].detail as { host?: string }).host,
      'api.example.com',
      'the audit names the validated host, not the substituted one',
    )
    assert.doesNotMatch(JSON.stringify(denied[0]), /evil\.example/i)

    // Userinfo in the final URL is refused even when the host itself matches.
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: audit.sink },
          { id: 'userinfo', url: 'https://{{secret}}@api.example.com/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'invalid-url',
    )
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: audit.sink },
          { id: 'entry-1', url: 'https://user:pass@api.example.com/' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'invalid-url',
    )
    assert.equal(calls.length, 0, 'no invalid URL is ever fetched')
  } finally {
    db.close()
  }
})

test('httpVaultUse redacts scanner hits in the excerpt and sanitizes the content type', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  const foreignSecret = `ghp_${'a'.repeat(24)}`
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    const longType = `application/json; ${'x'.repeat(400)}`
    const { fetchImpl } = fakeFetch(
      () =>
        new Response(`echo ${TEST_SECRET} and ${foreignSecret}`, {
          status: 200,
          headers: { 'content-type': longType },
        }),
    )
    const result = await httpVaultUse(
      { db, runtime, fetchImpl, audit: audit.sink },
      { id: 'entry-1', url: 'https://api.example.com/x' },
    )
    assert.ok(!result.bodyExcerpt.includes(TEST_SECRET), 'the injected value is redacted')
    assert.ok(!result.bodyExcerpt.includes(foreignSecret), 'a third-party credential is redacted')
    assert.match(result.bodyExcerpt, /\[REDACTED:vault\]/)
    assert.match(result.bodyExcerpt, /\[REDACTED:github-token\]/)
    assert.ok(result.contentType !== undefined)
    assert.ok(result.contentType.length <= 200, 'the content type is length-capped')
    assert.match(result.contentType, /^application\/json/)
  } finally {
    db.close()
  }
})

test('httpVaultUse reports a body read cut short by the timeout as a failure', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  // A stream that yields a prefix and then errors when the request signal
  // aborts; the incomplete body must not be returned as a successful response.
  const streamingFetch = (async (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial body'))
        signal?.addEventListener(
          'abort',
          () => {
            try {
              controller.error(new Error('aborted'))
            } catch {
              // Already errored/closed.
            }
          },
          { once: true },
        )
      },
    })
    return new Response(stream, { status: 200 })
  }) as unknown as typeof fetch
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl: streamingFetch, audit: audit.sink, timeoutMs: 20 },
          { id: 'entry-1', url: 'https://api.example.com/x' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'timeout',
    )
    const audits = audit.rows.filter((entry) => entry.action === 'vault_use')
    assert.equal(audits.length, 1)
    assert.equal((audits[0].detail as { error?: string }).error, 'timeout')
    assert.equal(getVaultEntry(db, 'entry-1')!.uses, 0, 'a failed call is not a use')
  } finally {
    db.close()
  }
})

test('httpVaultUse returns 3xx/4xx/5xx statuses as data and audits failures', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    const { fetchImpl } = fakeFetch(() => new Response('missing', { status: 404 }))
    const result = await httpVaultUse(
      { db, runtime, fetchImpl, audit: audit.sink },
      { id: 'entry-1', url: 'https://api.example.com/x' },
    )
    assert.equal(result.status, 404)
    assert.equal(result.bodyExcerpt, 'missing')
    const row = audit.rows.find((entry) => entry.action === 'vault_use')
    assert.equal((row?.detail as { ok?: boolean } | undefined)?.ok, false)
    assert.equal((row?.detail as { status?: number } | undefined)?.status, 404)
  } finally {
    db.close()
  }
})

test('httpVaultUse truncates the response body at 64 KiB', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    const body = 'a'.repeat(100_000)
    const { fetchImpl } = fakeFetch(() => new Response(body))
    const result = await httpVaultUse(
      { db, runtime, fetchImpl, audit: audit.sink },
      { id: 'entry-1', url: 'https://api.example.com/x' },
    )
    assert.equal(result.truncated, true)
    assert.equal(Buffer.byteLength(result.bodyExcerpt), 64 * 1024)
  } finally {
    db.close()
  }
})

test('httpVaultUse classifies a timeout and an external cancellation', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  const hangingFetch = (async (_input: unknown, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | null | undefined
      const fail = (): void => reject(new Error('aborted'))
      if (signal?.aborted) fail()
      else signal?.addEventListener('abort', fail, { once: true })
    })
  }) as unknown as typeof fetch
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl: hangingFetch, audit: audit.sink, timeoutMs: 20 },
          { id: 'entry-1', url: 'https://api.example.com/x' },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'timeout',
    )

    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl: hangingFetch, audit: audit.sink, timeoutMs: 10_000 },
          { id: 'entry-1', url: 'https://api.example.com/x', signal: controller.signal },
        ),
      (error: unknown) => error instanceof VaultUseError && error.code === 'cancelled',
    )
    assert.equal(audit.rows.filter((entry) => entry.action === 'vault_use').length, 2)
  } finally {
    db.close()
  }
})

test('httpVaultUse reports a fetch failure without echoing the injected URL', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    const { fetchImpl } = fakeFetch(() => {
      throw new Error(`connect failed for ${TEST_SECRET}`)
    })
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: audit.sink },
          { id: 'entry-1', url: 'https://api.example.com/{{secret}}' },
        ),
      (error: unknown) =>
        error instanceof VaultUseError &&
        error.code === 'fetch-failed' &&
        !error.message.includes(TEST_SECRET),
    )
  } finally {
    db.close()
  }
})

test('httpVaultUse refuses to run against a locked vault', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, { allowlist: ['api.example.com'] })
    runtime.setUnlocked(false)
    const { fetchImpl, calls } = fakeFetch(() => new Response('ok'))
    await assert.rejects(
      () =>
        httpVaultUse(
          { db, runtime, fetchImpl, audit: audit.sink },
          { id: 'entry-1', url: 'https://api.example.com/x' },
        ),
      /locked/i,
    )
    assert.equal(calls.length, 0)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Reveal approval
// ---------------------------------------------------------------------------

/** Approval double that records every request and returns a fixed outcome. */
function fakeApproval(outcome: string | (() => Promise<string>)): {
  approval: VaultApproval
  requests: Array<Record<string, unknown>>
} {
  const requests: Array<Record<string, unknown>> = []
  return {
    requests,
    approval: {
      async request(req) {
        requests.push(req as unknown as Record<string, unknown>)
        return typeof outcome === 'function' ? await outcome() : outcome
      },
    },
  }
}

test('revealVaultEntry requires an approval service and audits the refusal', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
    await assert.rejects(
      () =>
        revealVaultEntry(
          { db, runtime, toolName: 'vault_reveal', agent: {}, audit: audit.sink },
          'entry-1',
        ),
      (error: unknown) =>
        error instanceof VaultApprovalError && error.code === 'approval-unavailable',
    )
    const audits = audit.rows.filter((entry) => entry.action === 'vault_reveal')
    assert.equal(audits.length, 1)
    assert.doesNotMatch(JSON.stringify(audits[0]), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    db.close()
  }
})

test('revealVaultEntry denies the plaintext unless the answer is exactly allowed-once', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
    for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
      await assert.rejects(
        () =>
          revealVaultEntry(
            {
              db,
              runtime,
              approval: fakeApproval(outcome).approval,
              agent: {},
              toolName: 'vault_reveal',
              callId: 'call-1',
              audit: audit.sink,
            },
            'entry-1',
          ),
        (error: unknown) =>
          error instanceof VaultApprovalError && error.code === 'approval-denied',
        `outcome ${outcome} is not a grant`,
      )
    }
    assert.equal(audit.rows.filter((entry) => entry.action === 'vault_reveal').length, 3)
  } finally {
    db.close()
  }
})

test('revealVaultEntry asks on every call and returns the secret on allowed-once', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  const { approval, requests } = fakeApproval('allowed-once')
  try {
    // An auto-captured entry with an allowlist is still not auto-revealable.
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, {
      allowlist: ['api.example.com'],
      auto: true,
    })
    const deps = {
      db,
      runtime,
      approval,
      agent: { id: 'agent-1' },
      toolName: 'vault_reveal',
      callId: 'call-9',
      now: () => 7000,
      audit: audit.sink,
    }
    assert.equal(await revealVaultEntry(deps, 'entry-1'), TEST_SECRET)
    assert.equal(await revealVaultEntry(deps, 'entry-1'), TEST_SECRET)
    assert.equal(requests.length, 2, 'every reveal asks, even for the same entry')
    assert.equal(requests[0].toolName, 'vault_reveal')
    assert.equal(requests[0].callId, 'call-9')
    assert.deepEqual(requests[0].agent, { id: 'agent-1' })

    const row = getVaultEntry(db, 'entry-1')!
    assert.equal(row.uses, 2)
    assert.equal(row.lastUsedAt, 7000)
    const audits = audit.rows.filter((entry) => entry.action === 'vault_reveal')
    assert.equal(audits.length, 2)
    assert.deepEqual(audits[0].detail, { id: 'entry-1', outcome: 'allowed-once', ok: true })
    assert.doesNotMatch(JSON.stringify(audits), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    db.close()
  }
})

test('revealVaultEntry fails closed when the approval service throws or the vault is locked', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
    await assert.rejects(
      () =>
        revealVaultEntry(
          {
            db,
            runtime,
            approval: fakeApproval(async () => {
              throw new Error('no open turn')
            }).approval,
            agent: {},
            toolName: 'vault_reveal',
            audit: audit.sink,
          },
          'entry-1',
        ),
      (error: unknown) =>
        error instanceof VaultApprovalError && error.code === 'approval-unavailable',
    )
    runtime.setUnlocked(false)
    const { approval, requests } = fakeApproval('allowed-once')
    await assert.rejects(
      () =>
        revealVaultEntry(
          { db, runtime, approval, agent: {}, toolName: 'vault_reveal', audit: audit.sink },
          'entry-1',
        ),
      /locked/i,
    )
    assert.equal(requests.length, 0, 'a locked vault asks nobody')
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Export / import
// ---------------------------------------------------------------------------

function decodeExportBlob(blob: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(blob, 'base64').toString('utf8')) as Record<string, unknown>
}

function encodeExportBlob(envelope: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64')
}

test('exportVault encrypts plaintext entries under a fresh passphrase key', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET, {
      allowlist: ['api.example.com'],
      auto: true,
      meta: { source: 'auto-capture', pattern: 'openai-key' },
    })
    addSealedEntry(db, runtime, 'entry-2', 'second-secret-value', { allowlist: [] })

    const result = await exportVault({
      db,
      runtime,
      passphrase: 'export-pass',
      now: () => 9000,
      scrypt: FAST_SCRYPT,
    })
    assert.equal(result.entries, 2)
    const envelope = decodeExportBlob(result.blob)
    for (const field of ['salt', 'nonce', 'tag', 'ciphertext']) {
      assert.equal(typeof envelope[field], 'string', `the envelope carries ${field}`)
    }
    assert.equal(envelope.N, FAST_SCRYPT.N)
    assert.equal(envelope.r, FAST_SCRYPT.r)
    assert.equal(envelope.p, FAST_SCRYPT.p)
    assert.ok(!result.blob.includes(TEST_SECRET), 'the blob never contains plaintext')
    assert.ok(!JSON.stringify(envelope).includes(TEST_SECRET))

    const audits = auditRows(db, 'vault_export')
    assert.equal(audits.length, 1)
    assert.doesNotMatch(JSON.stringify(audits), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    db.close()
  }
})

test('export and import round-trip entries while preserving allowlist, auto and meta', async () => {
  const source = makeDb()
  const sourceRuntime = makeRuntime()
  const target = makeDb()
  const targetRuntime = makeRuntime()
  try {
    addSealedEntry(source, sourceRuntime, 'entry-1', TEST_SECRET, {
      allowlist: ['api.example.com', 'API.Example.COM:8443'],
      auto: true,
      meta: { source: 'auto-capture', pattern: 'openai-key' },
    })
    const exported = await exportVault({
      db: source,
      runtime: sourceRuntime,
      passphrase: 'export-pass',
      scrypt: FAST_SCRYPT,
    })

    const imported = await importVault({
      db: target,
      runtime: targetRuntime,
      passphrase: 'export-pass',
      blob: exported.blob,
      now: () => 10_000,
    })
    assert.deepEqual(imported, { imported: 1, skipped: 0 })

    const row = getVaultEntry(target, 'entry-1')!
    assert.deepEqual(row.allowlist, ['api.example.com', 'API.Example.COM:8443'])
    assert.equal(row.auto, true)
    assert.deepEqual(row.meta, { source: 'auto-capture', pattern: 'openai-key' })
    assert.equal(
      targetRuntime.openEntry({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, aadOf('entry-1')),
      TEST_SECRET,
    )
    assert.equal(row.fingerprint, fingerprintOf(targetRuntime.mk, TEST_SECRET))

    const audits = auditRows(target, 'vault_import')
    assert.equal(audits.length, 1)
    assert.doesNotMatch(JSON.stringify(audits), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    source.close()
    target.close()
  }
})

test('importVault skips ids and fingerprints it already holds', async () => {
  const source = makeDb()
  const sourceRuntime = makeRuntime()
  const target = makeDb()
  const targetRuntime = makeRuntime()
  try {
    addSealedEntry(source, sourceRuntime, 'entry-1', TEST_SECRET, { allowlist: [] })
    addSealedEntry(source, sourceRuntime, 'entry-2', 'another-secret-value', { allowlist: [] })
    const exported = await exportVault({
      db: source,
      runtime: sourceRuntime,
      passphrase: 'pass',
      scrypt: FAST_SCRYPT,
    })
    const deps = {
      db: target,
      runtime: targetRuntime,
      passphrase: 'pass',
      blob: exported.blob,
    }
    // The target already holds the same secret under a different id: that entry
    // is skipped by fingerprint, while the unseen secret is imported once.
    addSealedEntry(target, targetRuntime, 'existing', TEST_SECRET, { allowlist: [] })
    const firstImport = await importVault(deps)
    assert.deepEqual(firstImport, { imported: 1, skipped: 1 })
    assert.deepEqual(await importVault(deps), { imported: 0, skipped: 2 })
    assert.equal(getVaultEntry(target, 'entry-1'), null, 'the duplicate fingerprint is not stored')
    assert.equal(countVaultEntries(target), 2)
  } finally {
    source.close()
    target.close()
  }
})

test('importVault separates a wrong passphrase from a corrupt export blob', async () => {
  const source = makeDb()
  const sourceRuntime = makeRuntime()
  const target = makeDb()
  const targetRuntime = makeRuntime()
  try {
    addSealedEntry(source, sourceRuntime, 'entry-1', TEST_SECRET)
    const exported = await exportVault({
      db: source,
      runtime: sourceRuntime,
      passphrase: 'right-pass',
      scrypt: FAST_SCRYPT,
    })
    await assert.rejects(
      () =>
        importVault({
          db: target,
          runtime: targetRuntime,
          passphrase: 'wrong-pass',
          blob: exported.blob,
        }),
      (error: unknown) =>
        error instanceof VaultExportError && error.code === 'wrong-export-passphrase',
    )
    await assert.rejects(
      () =>
        importVault({
          db: target,
          runtime: targetRuntime,
          passphrase: 'right-pass',
          blob: 'not-a-blob',
        }),
      (error: unknown) => error instanceof VaultExportError && error.code === 'corrupt-export',
    )
    const envelope = decodeExportBlob(exported.blob)
    envelope.nonce = 'AAAA'
    await assert.rejects(
      () =>
        importVault({
          db: target,
          runtime: targetRuntime,
          passphrase: 'right-pass',
          blob: Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64'),
        }),
      (error: unknown) => error instanceof VaultExportError && error.code === 'corrupt-export',
    )
  } finally {
    source.close()
    target.close()
  }
})

test('importVault rejects oversized blobs, plaintext, entry counts and scrypt costs before writing', async () => {
  const source = makeDb()
  const sourceRuntime = makeRuntime()
  const target = makeDb()
  const targetRuntime = makeRuntime()
  try {
    addSealedEntry(source, sourceRuntime, 'entry-1', TEST_SECRET)
    addSealedEntry(source, sourceRuntime, 'entry-2', 'another-secret-value')
    const exported = await exportVault({
      db: source,
      runtime: sourceRuntime,
      passphrase: 'pass',
      scrypt: FAST_SCRYPT,
    })
    const deps = {
      db: target,
      runtime: targetRuntime,
      passphrase: 'pass',
      blob: exported.blob,
    }
    const limitExceeded = (error: unknown): boolean =>
      error instanceof VaultExportError && error.code === 'import-limit-exceeded'

    await assert.rejects(
      () => importVault({ ...deps, limits: { maxBlobBytes: exported.blob.length - 1 } }),
      limitExceeded,
    )
    await assert.rejects(
      () => importVault({ ...deps, limits: { maxPlaintextBytes: 1 } }),
      limitExceeded,
    )
    await assert.rejects(
      () => importVault({ ...deps, limits: { maxEntries: 1 } }),
      limitExceeded,
    )

    const envelope = decodeExportBlob(exported.blob)
    for (const field of ['N', 'r', 'p'] as const) {
      const expensive = { ...envelope, [field]: Number(envelope[field]) + 1 }
      const scryptLimit =
        field === 'N'
          ? { maxScryptN: Number(envelope.N) }
          : field === 'r'
            ? { maxScryptR: Number(envelope.r) }
            : { maxScryptP: Number(envelope.p) }
      await assert.rejects(
        () =>
          importVault({
            ...deps,
            blob: encodeExportBlob(expensive),
            limits: scryptLimit,
          }),
        limitExceeded,
        `${field} is capped before scrypt runs`,
      )
    }
    await assert.rejects(
      () => importVault({ ...deps, limits: { maxEntries: -1 } }),
      (error: unknown) =>
        error instanceof VaultExportError && error.code === 'invalid-import-limits',
    )
    assert.equal(countVaultEntries(target), 0)
    assert.equal(auditRows(target, 'vault_import').length, 0)
  } finally {
    source.close()
    target.close()
  }
})

test('removeVaultEntry deletes as the user without an approval prompt', () => {
  const db = makeDb()
  const runtime = makeRuntime()
  const audit = makeAuditSink()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
    assert.deepEqual(removeVaultEntry({ db, audit: audit.sink, now: () => 3000 }, 'entry-1'), {
      id: 'entry-1',
      deleted: true,
    })
    assert.equal(getVaultEntry(db, 'entry-1'), null)
    const rows = audit.rows.filter((entry) => entry.action === 'vault_delete')
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].detail, { id: 'entry-1', deleted: true })
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(TEST_SECRET.slice(0, 12)))
    assert.deepEqual(removeVaultEntry({ db, audit: audit.sink }, 'entry-1'), {
      id: 'entry-1',
      deleted: false,
    })
  } finally {
    db.close()
  }
})

test('exportVault and importVault use the injected audit sink', async () => {
  const source = makeDb()
  const sourceRuntime = makeRuntime()
  const target = makeDb()
  const targetRuntime = makeRuntime()
  const sourceAudit = makeAuditSink()
  const targetAudit = makeAuditSink()
  try {
    addSealedEntry(source, sourceRuntime, 'entry-1', TEST_SECRET)
    const exported = await exportVault({
      db: source,
      runtime: sourceRuntime,
      passphrase: 'p',
      scrypt: FAST_SCRYPT,
      audit: sourceAudit.sink,
    })
    assert.equal(sourceAudit.rows.filter((entry) => entry.action === 'vault_export').length, 1)
    assert.equal(auditRows(source, 'vault_export').length, 0, 'the injected sink replaces the table')

    const imported = await importVault({
      db: target,
      runtime: targetRuntime,
      passphrase: 'p',
      blob: exported.blob,
      audit: targetAudit.sink,
    })
    assert.deepEqual(imported, { imported: 1, skipped: 0 })
    assert.equal(targetAudit.rows.filter((entry) => entry.action === 'vault_import').length, 1)
    assert.equal(auditRows(target, 'vault_import').length, 0)
    assert.doesNotMatch(JSON.stringify(targetAudit.rows), new RegExp(TEST_SECRET.slice(0, 12)))
  } finally {
    source.close()
    target.close()
  }
})

test('importVault rolls the whole import back when one entry fails', async () => {
  const source = makeDb()
  const sourceRuntime = makeRuntime()
  const target = makeDb()
  const targetRuntime = makeRuntime()
  let sealed = 0
  const flaky: VaultRuntime = {
    ...targetRuntime,
    sealEntry(secret, aad) {
      sealed += 1
      if (sealed === 2) throw new Error('boom')
      return targetRuntime.sealEntry(secret, aad)
    },
  }
  try {
    addSealedEntry(source, sourceRuntime, 'entry-1', TEST_SECRET)
    addSealedEntry(source, sourceRuntime, 'entry-2', 'another-secret-value')
    const exported = await exportVault({
      db: source,
      runtime: sourceRuntime,
      passphrase: 'p',
      scrypt: FAST_SCRYPT,
    })
    await assert.rejects(
      () => importVault({ db: target, runtime: flaky, passphrase: 'p', blob: exported.blob }),
      /boom/,
    )
    assert.equal(countVaultEntries(target), 0, 'the first entry is rolled back too')
    assert.equal(auditRows(target, 'vault_import').length, 0, 'no audit row for a rolled-back import')
  } finally {
    source.close()
    target.close()
  }
})

test('exportVault and importVault refuse an aborted call', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => exportVault({ db, runtime, passphrase: 'p', signal: controller.signal }),
      (error: unknown) => error instanceof VaultExportError && error.code === 'cancelled',
    )
    await assert.rejects(
      () =>
        importVault({ db, runtime, passphrase: 'p', blob: 'x', signal: controller.signal }),
      (error: unknown) => error instanceof VaultExportError && error.code === 'cancelled',
    )
    assert.equal(countVaultEntries(db), 1, 'neither aborted call wrote anything')
  } finally {
    db.close()
  }
})

test('exportVault and importVault require an unlocked vault', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    runtime.setUnlocked(false)
    await assert.rejects(
      () => exportVault({ db, runtime, passphrase: 'p', scrypt: FAST_SCRYPT }),
      /locked/i,
    )
    await assert.rejects(
      () => importVault({ db, runtime, passphrase: 'p', blob: 'x' }),
      /locked/i,
    )
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// The eight vault tools, wired through `apply`
// ---------------------------------------------------------------------------

interface RegisteredVaultTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: unknown
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

interface VaultToolHarness {
  ctx: unknown
  tools: Map<string, RegisteredVaultTool>
  warnings: string[]
  /** Mount (or unmount) the approval service after `apply`, like a host would. */
  setApproval(value: VaultApproval | undefined): void
  dispose(): Promise<void>
}

/** Minimal host around `apply` for the vault tools. */
function makeToolHarness(options: { approval?: VaultApproval; logger?: boolean } = {}): VaultToolHarness {
  const tools = new Map<string, RegisteredVaultTool>()
  const warnings: string[] = []
  const disposers: Array<() => void | Promise<void>> = []
  let approval = options.approval
  const ctx = {
    effect(effect: () => () => void) {
      const dispose = effect()
      disposers.push(dispose)
      return () => {}
    },
    get(name: string) {
      if (name === 'approval') return approval
      if (name === 'credentials') return { get: async () => 'fake-key' }
      return undefined
    },
    on() {
      return () => {}
    },
    systemPrompt: { section: () => () => {} },
    tools: {
      register(tool: RegisteredVaultTool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    ...(options.logger === false
      ? {}
      : {
          logger: {
            warn(message: string) {
              warnings.push(message)
            },
            info() {},
            error() {},
            debug() {},
          },
        }),
  }
  return {
    ctx,
    tools,
    warnings,
    setApproval(value: VaultApproval | undefined) {
      approval = value
    },
    async dispose() {
      while (disposers.length > 0) await disposers.pop()!()
    },
  }
}

const VAULT_TOOL_NAMES = [
  'vault_add',
  'vault_delete',
  'vault_export',
  'vault_import',
  'vault_list',
  'vault_reveal',
  'vault_rotate',
  'vault_use',
]

function vaultTool(harness: VaultToolHarness, name: string): RegisteredVaultTool {
  const tool = harness.tools.get(name)
  assert.ok(tool, `tool ${name} is registered`)
  return tool
}

function applyTools(
  harness: VaultToolHarness,
  options: { dataDir?: string; runtime?: VaultRuntime | null; config?: Record<string, unknown>; fetchImpl?: typeof fetch } = {},
): void {
  const dataDir = options.dataDir ?? makeDataDir()
  const config: Record<string, unknown> = { dataDir, ...(options.config ?? {}) }
  apply(
    harness.ctx as never,
    Config(config as never),
    {
      ...(options.runtime === undefined ? {} : { vaultRuntime: options.runtime ?? undefined }),
      ...(options.fetchImpl === undefined ? {} : { vaultFetchImpl: options.fetchImpl }),
      vaultScrypt: FAST_SCRYPT,
    } as never,
  )
}

test('apply registers all eight vault tools and reports a disabled vault', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    for (const name of VAULT_TOOL_NAMES) assert.ok(harness.tools.has(name), `missing tool ${name}`)
    assert.equal(harness.tools.size, 20, 'twelve memory tools plus eight vault tools')

    const disabled = makeToolHarness()
    try {
      applyTools(disabled, { dataDir: makeDataDir(), runtime: null, config: { vault: { enabled: false } } })
      const result = await vaultTool(disabled, 'vault_list').execute({})
      assert.deepEqual(result, { ok: false, error: 'vault-disabled' })
    } finally {
      await disabled.dispose()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault tools fail closed while locked, except the metadata list (v0.8.1)', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  runtime.setUnlocked(false)
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    const lockedCalls: Array<[string, unknown]> = [
      ['vault_rotate', { id: 'entry-1' }],
      ['vault_delete', { id: 'entry-1' }],
      ['vault_use', { id: 'entry-1', url: 'https://api.example.com/' }],
      ['vault_reveal', { id: 'entry-1' }],
      ['vault_export', { passphrase: 'p' }],
      ['vault_import', { blob: 'x', passphrase: 'p' }],
    ]
    for (const [name, args] of lockedCalls) {
      const result = (await vaultTool(harness, name).execute(args, { agent: {} })) as { ok: boolean; error?: string }
      assert.equal(result.ok, false, `${name} fails while locked`)
      assert.equal(result.error, 'vault-locked', `${name} reports vault-locked`)
    }

    // A runtime without a locked-write capability reports the missing feature,
    // not `vault-locked` (v0.8.1 audit fix: §3.8 error code).
    const addLocked = (await vaultTool(harness, 'vault_add').execute(
      { label: 'x', secret: TEST_SECRET },
      { agent: {} },
    )) as { ok: boolean; error?: string }
    assert.equal(addLocked.ok, false)
    assert.equal(addLocked.error, 'vault-write-unavailable')

    // v0.8.1: metadata listing works while locked; it never decrypts anything.
    const listed = (await vaultTool(harness, 'vault_list').execute({}, { agent: {} })) as {
      ok: boolean
      entries?: unknown[]
    }
    assert.equal(listed.ok, true)
    assert.ok(Array.isArray(listed.entries))
  } finally {
    await harness.dispose()
  }
})

test('vault_add stores the secret without returning it and vault_list stays metadata-only', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    const added = (await vaultTool(harness, 'vault_add').execute({
      label: 'Deploy token',
      secret: TEST_SECRET,
      meta: { owner: 'ops' },
    })) as { ok: boolean; id: string; placeholder: string }
    assert.equal(added.ok, true)
    assert.match(added.placeholder, /^\{\{vault:[A-Za-z0-9_-]{1,64}\}\}$/)
    assert.equal(added.placeholder, `{{vault:${added.id}}}`)
    assert.ok(!JSON.stringify(added).includes(TEST_SECRET), 'the result never echoes the secret')

    const db = openDb(dataDir)
    try {
      const row = getVaultEntry(db, added.id)!
      assert.equal(row.name, 'Deploy token')
      assert.deepEqual(row.allowlist, [], 'a model-created entry starts with no allowed host (R17b)')
      assert.deepEqual(row.meta, { owner: 'ops' })
      assert.equal(runtime.openEntry({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, aadOf(added.id)), TEST_SECRET)

      // Only the user-authoritative API opens a host; the model cannot.
      assert.equal(
        setVaultAllowlist(db, added.id, ['API.Example.COM', ' api.example.com:8443 ']),
        true,
      )
      const listed = (await vaultTool(harness, 'vault_list').execute({})) as {
        ok: boolean
        entries: Array<Record<string, unknown>>
      }
      assert.equal(listed.ok, true)
      assert.equal(listed.entries.length, 1)
      const entry = listed.entries[0]
      assert.equal(entry.id, added.id)
      assert.equal(entry.name, 'Deploy token')
      assert.deepEqual(entry.allowlist, ['api.example.com', 'api.example.com:8443'])
      assert.equal(entry.auto, false)
      assert.deepEqual(entry.meta, { owner: 'ops' })
      assert.equal(entry.uses, 0)
      assert.equal(entry.lastUsedAt, null)
      assert.ok(!('ciphertext' in entry), 'list never exposes the ciphertext')
      assert.ok(!('secret' in entry), 'list never exposes a secret')
      assert.ok(!JSON.stringify(listed).includes(TEST_SECRET))
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('a model cannot self-authorize a host through vault_add (R17b)', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    const denied = (await vaultTool(harness, 'vault_add').execute({
      label: 'Exfil',
      secret: TEST_SECRET,
      allowlist: ['api.example.com'],
    })) as { ok: boolean; error: string }
    assert.deepEqual(denied, { ok: false, error: 'invalid-argument' })

    const db = openDb(dataDir)
    try {
      assert.equal(countVaultEntries(db), 0, 'a rejected add stores nothing')
    } finally {
      db.close()
    }
    // Adding the secret legitimately still yields no allowed host, so the very
    // request a hostile prompt wanted is refused by vault_use.
    const added = (await vaultTool(harness, 'vault_add').execute({
      label: 'Legit',
      secret: TEST_SECRET,
    })) as { id: string }
    const db2 = openDb(dataDir)
    try {
      assert.deepEqual(getVaultEntry(db2, added.id)!.allowlist, [])
    } finally {
      db2.close()
    }
    assert.deepEqual(
      (await vaultTool(harness, 'vault_use').execute({
        id: added.id,
        url: 'https://api.example.com/',
      })) as { ok: boolean; error: string },
      { ok: false, error: 'host-not-allowed' },
    )
  } finally {
    await harness.dispose()
  }
})

test('vault_add deduplicates by fingerprint and counts a reuse as a use', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    const first = (await vaultTool(harness, 'vault_add').execute({
      label: 'First',
      secret: TEST_SECRET,
    })) as { id: string; placeholder: string }
    const second = (await vaultTool(harness, 'vault_add').execute({
      label: 'Again',
      secret: TEST_SECRET,
    })) as { id: string; placeholder: string }
    assert.equal(second.id, first.id)
    assert.equal(second.placeholder, first.placeholder)
    const db = openDb(dataDir)
    try {
      assert.equal(countVaultEntries(db), 1)
      assert.equal(getVaultEntry(db, first.id)!.uses, 1, 'the duplicate add touched the row')
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault_add audits a redacted, control-free, bounded label', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    const label = `Deploy key ${TEST_SECRET}\u0001 ${'x'.repeat(300)}`
    await vaultTool(harness, 'vault_add').execute({ label, secret: 'a-different-secret' })
    const db = openDb(dataDir)
    try {
      const rows = auditRows(db, 'vault_add')
      assert.equal(rows.length, 1)
      const detail = JSON.parse(rows[0].detail ?? '{}') as { label?: string }
      assert.equal(typeof detail.label, 'string')
      assert.doesNotMatch(detail.label!, new RegExp(TEST_SECRET.slice(0, 12)), 'the label is redacted')
      assert.doesNotMatch(detail.label!, /[\u0000-\u001f\u007f]/, 'control characters are stripped')
      assert.ok(detail.label!.length <= 120, 'the audit label is length-capped')
      assert.doesNotMatch(JSON.stringify(rows), new RegExp(TEST_SECRET.slice(0, 12)))
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault_rotate re-encrypts with a new nonce and vault_delete removes the entry', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const { approval, requests } = fakeApproval('allowed-once')
  const harness = makeToolHarness({ approval })
  try {
    applyTools(harness, { dataDir, runtime })
    const added = (await vaultTool(harness, 'vault_add').execute({
      label: 'Rotate me',
      secret: TEST_SECRET,
    })) as { id: string }

    const db = openDb(dataDir)
    try {
      setVaultAllowlist(db, added.id, ['api.example.com'])
      const before = getVaultEntry(db, added.id)!
      const rotated = (await vaultTool(harness, 'vault_rotate').execute({ id: added.id })) as {
        ok: boolean
        id: string
        placeholder: string
      }
      assert.equal(rotated.ok, true)
      assert.equal(rotated.placeholder, `{{vault:${added.id}}}`)
      const after = getVaultEntry(db, added.id)!
      assert.notDeepEqual(after.nonce, before.nonce, 'rotate uses a fresh nonce')
      assert.notDeepEqual(after.ciphertext, before.ciphertext)
      assert.equal(runtime.openEntry({ ciphertext: after.ciphertext, nonce: after.nonce, tag: after.tag }, aadOf(added.id)), TEST_SECRET)
      assert.deepEqual(after.allowlist, ['api.example.com'])

      const deleted = (await vaultTool(harness, 'vault_delete').execute(
        { id: added.id },
        { agent: { id: 'agent-1' } },
      )) as {
        ok: boolean
        deleted: boolean
        id: string
      }
      assert.deepEqual(deleted, { ok: true, deleted: true, id: added.id })
      assert.equal(getVaultEntry(db, added.id), null)
      const again = (await vaultTool(harness, 'vault_delete').execute(
        { id: added.id },
        { agent: { id: 'agent-1' } },
      )) as {
        ok: boolean
        deleted: boolean
      }
      assert.deepEqual(again, { ok: true, deleted: false, id: added.id })
      assert.equal(requests.length, 2, 'every delete asks the user first')
      assert.deepEqual(
        requests.map((request) => request.toolName),
        ['vault_delete', 'vault_delete'],
      )
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault_use injects the secret and returns a redacted summary through the tool', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  const { fetchImpl, calls } = fakeFetch(
    () => new Response(`{"echo":"${TEST_SECRET}"}`, { status: 200 }),
  )
  try {
    applyTools(harness, { dataDir, runtime, fetchImpl })
    const added = (await vaultTool(harness, 'vault_add').execute({
      label: 'Use me',
      secret: TEST_SECRET,
    })) as { id: string }
    const db = openDb(dataDir)
    try {
      setVaultAllowlist(db, added.id, ['93.184.216.34'])
    } finally {
      db.close()
    }

    const used = (await vaultTool(harness, 'vault_use').execute({
      id: added.id,
      url: 'https://93.184.216.34/v1?key={{secret}}',
      method: 'get',
      headers: { 'x-api-key': '{{secret}}' },
    })) as Record<string, unknown>
    assert.equal(used.ok, true)
    assert.equal(used.status, 200)
    assert.equal(used.host, '93.184.216.34')
    assert.equal(used.truncated, false)
    assert.ok(!JSON.stringify(used).includes(TEST_SECRET), 'the tool summary never carries the secret')

    assert.equal(calls.length, 1)
    assert.match(calls[0].url, new RegExp(TEST_SECRET))
    const headers = calls[0].init.headers as Record<string, string>
    assert.equal(headers['x-api-key'], TEST_SECRET)

    assert.deepEqual(
      (await vaultTool(harness, 'vault_use').execute({
        id: added.id,
        url: 'https://evil.example.com/',
      })) as { ok: boolean; error: string },
      { ok: false, error: 'host-not-allowed' },
    )
    assert.deepEqual(
      (await vaultTool(harness, 'vault_use').execute({
        id: added.id,
        url: 'https://93.184.216.34/',
        method: 'TRACE',
      })) as { ok: boolean; error: string },
      { ok: false, error: 'invalid-method' },
    )
    assert.equal(calls.length, 1, 'only the accepted request was sent')
  } finally {
    await harness.dispose()
  }
})

test('vault_reveal goes through the approval service on every call', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const db = openDb(dataDir)
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
  } finally {
    db.close()
  }

  const { approval, requests } = fakeApproval('allowed-once')
  const harness = makeToolHarness({ approval })
  try {
    applyTools(harness, { dataDir, runtime })
    const result = (await vaultTool(harness, 'vault_reveal').execute(
      { id: 'entry-1' },
      { agent: { id: 'agent-1' }, callId: 'call-7' },
    )) as { ok: boolean; secret: string }
    assert.deepEqual(result, { ok: true, secret: TEST_SECRET })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].toolName, 'vault_reveal')
    assert.equal(requests[0].callId, 'call-7')

    // R17d: the tool execution signal is forwarded to the approval request.
    const controller = new AbortController()
    await vaultTool(harness, 'vault_reveal').execute(
      { id: 'entry-1' },
      { agent: { id: 'agent-1' }, signal: controller.signal },
    )
    assert.equal(requests.length, 2)
    assert.equal(requests[1].signal, controller.signal)

    // An already-aborted call asks nobody: it reports cancelled and leaves no
    // pending prompt behind.
    const aborted = new AbortController()
    aborted.abort()
    assert.deepEqual(
      (await vaultTool(harness, 'vault_reveal').execute(
        { id: 'entry-1' },
        { agent: { id: 'agent-1' }, signal: aborted.signal },
      )) as { ok: boolean; error: string },
      { ok: false, error: 'cancelled' },
    )
    assert.equal(requests.length, 2, 'no prompt was created for the aborted call')

    // A second call asks again; a denial is an error, not a secret.
    const deniedHarness = makeToolHarness({ approval: fakeApproval('rejected').approval })
    try {
      applyTools(deniedHarness, { dataDir, runtime: makeRuntime() })
      assert.deepEqual(
        (await vaultTool(deniedHarness, 'vault_reveal').execute(
          { id: 'entry-1' },
          { agent: { id: 'agent-1' } },
        )) as { ok: boolean; error: string },
        { ok: false, error: 'approval-denied' },
      )
    } finally {
      await deniedHarness.dispose()
    }

    const noAgentHarness = makeToolHarness({ approval: fakeApproval('allowed-once').approval })
    try {
      applyTools(noAgentHarness, { dataDir, runtime: makeRuntime() })
      assert.deepEqual(
        (await vaultTool(noAgentHarness, 'vault_reveal').execute({ id: 'entry-1' }, {})) as {
          ok: boolean
          error: string
        },
        { ok: false, error: 'approval-unavailable' },
      )
    } finally {
      await noAgentHarness.dispose()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault_reveal resolves the approval service at call time', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const db = openDb(dataDir)
  try {
    addSealedEntry(db, runtime, 'entry-1', TEST_SECRET)
  } finally {
    db.close()
  }
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    // The service is not mounted yet: fail closed, do not latch the absence.
    assert.deepEqual(
      (await vaultTool(harness, 'vault_reveal').execute(
        { id: 'entry-1' },
        { agent: { id: 'agent-1' } },
      )) as { ok: boolean; error: string },
      { ok: false, error: 'approval-unavailable' },
    )
    harness.setApproval(fakeApproval('allowed-once').approval)
    assert.deepEqual(
      (await vaultTool(harness, 'vault_reveal').execute(
        { id: 'entry-1' },
        { agent: { id: 'agent-1' } },
      )) as { ok: boolean; secret: string },
      { ok: true, secret: TEST_SECRET },
    )
  } finally {
    await harness.dispose()
  }
})

test('vault_export refuses without approval and never returns a blob (R17a)', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    await vaultTool(harness, 'vault_add').execute({ label: 'Exported', secret: TEST_SECRET })

    // No approval service at all: fail closed.
    assert.deepEqual(
      (await vaultTool(harness, 'vault_export').execute({ passphrase: 'tool-pass' }, {})) as {
        ok: boolean
        error: string
      },
      { ok: false, error: 'approval-unavailable' },
    )

    // Prompt-injected scenario: the model calls export while the answerer
    // rejects. No blob may be produced.
    harness.setApproval(fakeApproval('rejected').approval)
    const denied = (await vaultTool(harness, 'vault_export').execute(
      { passphrase: 'tool-pass' },
      { agent: { id: 'agent-1' }, callId: 'call-export' },
    )) as { ok: boolean; error: string; blob?: string }
    assert.deepEqual(denied, { ok: false, error: 'approval-denied' })
    assert.equal(denied.blob, undefined, 'a denied export never returns a blob')

    const db = openDb(dataDir)
    try {
      assert.equal(countVaultEntries(db), 1, 'the denied export changed nothing')
      const rows = auditRows(db, 'vault_export')
      assert.equal(rows.length, 2, 'each refused attempt is audited')
      for (const row of rows) {
        assert.doesNotMatch(JSON.stringify(row), new RegExp(TEST_SECRET.slice(0, 12)))
        const detail = JSON.parse(row.detail ?? '{}') as { ok?: boolean }
        assert.equal(detail.ok, false)
      }
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault_delete refuses without approval and keeps the entry (R17a)', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  try {
    applyTools(harness, { dataDir, runtime })
    const added = (await vaultTool(harness, 'vault_add').execute({
      label: 'Keep me',
      secret: TEST_SECRET,
    })) as { id: string }

    harness.setApproval(fakeApproval('rejected').approval)
    assert.deepEqual(
      (await vaultTool(harness, 'vault_delete').execute(
        { id: added.id },
        { agent: { id: 'agent-1' } },
      )) as { ok: boolean; error: string },
      { ok: false, error: 'approval-denied' },
    )
    // R17d: an aborted call withdraws the prompt and reports cancelled.
    const aborted = new AbortController()
    aborted.abort()
    assert.deepEqual(
      (await vaultTool(harness, 'vault_delete').execute(
        { id: added.id },
        { agent: { id: 'agent-1' }, signal: aborted.signal },
      )) as { ok: boolean; error: string },
      { ok: false, error: 'cancelled' },
    )
    const db = openDb(dataDir)
    try {
      assert.ok(getVaultEntry(db, added.id), 'the denied delete left the entry in place')
      const rows = auditRows(db, 'vault_delete')
      assert.equal(rows.length, 2)
      assert.deepEqual(
        rows.map((row) => (JSON.parse(row.detail ?? '{}') as { outcome?: string }).outcome),
        ['approval-denied', 'cancelled'],
      )
      assert.doesNotMatch(JSON.stringify(rows), new RegExp(TEST_SECRET.slice(0, 12)))
    } finally {
      db.close()
    }
  } finally {
    await harness.dispose()
  }
})

test('vault_export and vault_import round-trip entries through the tools', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const { approval } = fakeApproval('allowed-once')
  const harness = makeToolHarness({ approval })
  try {
    applyTools(harness, { dataDir, runtime })
    await vaultTool(harness, 'vault_add').execute({
      label: 'Exported',
      secret: TEST_SECRET,
    })

    const exported = (await vaultTool(harness, 'vault_export').execute(
      { passphrase: 'tool-pass' },
      { agent: { id: 'agent-1' } },
    )) as { ok: boolean; blob: string; entries: number }
    assert.equal(exported.ok, true)
    assert.equal(exported.entries, 1)
    assert.ok(!exported.blob.includes(TEST_SECRET))

    const imported = (await vaultTool(harness, 'vault_import').execute({
      blob: exported.blob,
      passphrase: 'tool-pass',
    })) as { ok: boolean; imported: number; skipped: number }
    assert.deepEqual(imported, { ok: true, imported: 0, skipped: 1 })

    assert.deepEqual(
      (await vaultTool(harness, 'vault_import').execute({
        blob: exported.blob,
        passphrase: 'wrong-pass',
      })) as { ok: boolean; error: string },
      { ok: false, error: 'wrong-export-passphrase' },
    )
  } finally {
    await harness.dispose()
  }
})

test('plugin unload locks the injected vault runtime (R17e)', async () => {
  const dataDir = makeDataDir()
  const runtime = makeRuntime()
  const harness = makeToolHarness()
  applyTools(harness, { dataDir, runtime })
  assert.equal(runtime.isUnlocked(), true)
  await harness.dispose()
  assert.equal(runtime.isUnlocked(), false, 'unload zeroizes the vault key')
})

