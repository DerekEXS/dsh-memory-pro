/**
 * Import/export tests (Task 18): the JSON document, its optional passphrase
 * envelope, the merge/replace strategies, vault metadata and the two tools.
 *
 * Every test runs against a real temporary SQLite database and real
 * AES-256-GCM/scrypt cryptography. The vault runtime is a scripted in-memory
 * double (no key file, no protector, no OS call), the clock is injected and no
 * test touches the network.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { Config, type PluginConfig } from '../../src/config.ts'
import { createDecisionEvidenceIds, createEvidenceId } from '../../src/model/evidence.ts'
import {
  ExportError,
  MAX_IMPORT_BYTES,
  exportJson,
  importJson,
  openExportDocument,
  validateExportDocument,
  type ExportDocument,
} from '../../src/export.ts'
import { createMemoryRemote, type VaultSession } from '../../src/remote.ts'
import { createMemoryTools } from '../../src/tools.ts'
import type { ActorKind } from '../../src/access-policy.ts'
import { openDb } from '../../src/store/db.ts'
import { searchFts } from '../../src/store/fts.ts'
import { recordHit } from '../../src/store/hits.ts'
import { migrate } from '../../src/store/migrations.ts'
import { addMemoryLink, getMemory, saveMemory } from '../../src/store/memories.ts'
import { pinMemory } from '../../src/tiers.ts'
import { addVaultEntry, countVaultEntries, getVaultEntry, listVaultEntries } from '../../src/store/vault.ts'
import { fingerprintOf, randomBytes, type SealedBlob } from '../../src/vault/crypto.ts'
import { openEntry as openSealed, sealEntry } from '../../src/vault/keyguard.ts'
import { vaultEntryAad, type VaultRuntime } from '../../src/vault/use.ts'

/** Cheap-but-real scrypt cost for tests; the envelope records what it used. */
const FAST_SCRYPT = { N: 1024, r: 8, p: 1 }

/** A secret that must never appear in an export that did not opt into it. */
const CANARY_SECRET = 'sk-live-EXPORT-CANARY-9f8e7d6c5b4a'

const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-export-'))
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

/** One temporary file database inside a fresh data directory. */
function makeFileDb(): { dir: string; db: DatabaseSync } {
  const dir = makeDataDir()
  return { dir, db: openDb(dir) }
}

/** An unlocked runtime over a real AES-256-GCM master key. */
interface TestRuntime extends VaultRuntime {
  readonly mk: Buffer
  setUnlocked(value: boolean): void
  fingerprint(secret: string): string
}

function makeRuntime(options: { unlocked?: boolean } = {}): TestRuntime {
  const mk = randomBytes(32)
  let unlocked = options.unlocked ?? true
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
      return sealEntry(mk, secret, aad)
    },
    openEntry(blob: SealedBlob, aad: Buffer): string {
      if (!unlocked) throw new Error('vault is locked')
      return openSealed(mk, blob, aad)
    },
    fingerprint(secret: string): string {
      return fingerprintOf(mk, secret)
    },
  }
}

/** Store one real sealed vault entry and return its id. */
function seedVault(db: DatabaseSync, runtime: TestRuntime, id: string, secret = CANARY_SECRET): void {
  const blob = runtime.sealEntry(secret, vaultEntryAad(id))
  addVaultEntry(db, {
    id,
    name: 'openai key',
    ciphertext: blob.ciphertext,
    nonce: blob.nonce,
    tag: blob.tag,
    allowlist: ['api.example.com'],
    auto: true,
    fingerprint: runtime.fingerprint(secret),
    meta: { source: 'test' },
    createdAt: 100,
    updatedAt: 200,
  })
}

/** Every string leaf of a JSON value. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, out)
  else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value as Record<string, unknown>)) stringsIn(item, out)
  }
  return out
}

/** Seed three memories and one link; returns the ids in seed order. */
function seed(db: DatabaseSync): { globalId: string; projectId: string; archivedId: string } {
  const globalId = saveMemory(db, {
    scope: 'global',
    kind: 'fact',
    l0: 'Alpha global fact',
    l1: 'A global fact for the export round trip',
    l2: 'Alpha detail body that only l2 holds',
    tags: ['alpha', 'export'],
    importance: 0.8,
    confidence: 0.7,
    provenance: { sessionId: 'session-alpha', messageIds: ['m1', 'm2'] },
  })
  const projectId = saveMemory(db, {
    scope: 'project',
    kind: 'decision',
    l0: 'Beta project decision',
    l1: 'A project decision with a project key',
    projectKey: '/work/beta',
    tags: ['beta'],
    importance: 0.4,
  })
  const archivedId = saveMemory(db, {
    scope: 'user',
    kind: 'preference',
    l0: 'Gamma archived preference',
    l1: 'An archived preference keeps its status',
    tags: ['gamma'],
  })
  db.prepare("UPDATE memories SET status = 'archived', tier = 3, category = 'style' WHERE id = ?").run(
    archivedId,
  )
  addMemoryLink(db, globalId, projectId, 'supersede', 1234)
  return { globalId, projectId, archivedId }
}

function count(db: DatabaseSync, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }).total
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

/** Register the tools over one database and index them by name. */
function toolOf(
  db: DatabaseSync,
  dataDir: string,
  options: {
    vault?: { runtime: VaultRuntime }
    approval?: { request(req: unknown): Promise<string> }
    actor?: ActorKind
  } = {},
): Map<string, ToolDefinition> {
  const tools = createMemoryTools(db, {
    dataDir,
    ...options,
  })
  return new Map(tools.map((tool) => [tool.name, tool]))
}

/** Approval double for the data tools; records every request. */
function approvalStub(outcome: 'allowed-once' | 'rejected' | 'cancelled' = 'allowed-once') {
  const requests: unknown[] = []
  return {
    requests,
    approval: {
      async request(req: unknown): Promise<string> {
        requests.push(req)
        return outcome
      },
    },
  }
}

/** The exported path's file name, for a legal relative `memory_import` call. */
function exportFileName(path: unknown): string {
  assert.equal(typeof path, 'string')
  return basename(path as string)
}

/** Copy one exported document into a data directory's `exports` folder. */
function placeInExports(sourcePath: unknown, targetDir: string, name?: string): string {
  const directory = join(targetDir, 'exports')
  mkdirSync(directory, { recursive: true })
  const fileName = name ?? exportFileName(sourcePath)
  copyFileSync(String(sourcePath), join(directory, fileName))
  return fileName
}

// ---------------------------------------------------------------------------
// Document round trip
// ---------------------------------------------------------------------------

test('export then merge-import preserves memories, tags, provenance and links, and FTS still finds them', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = seed(source)
    const exported = await exportJson(source, { now: 1_000 })
    assert.equal(exported.encrypted, false)
    assert.equal(exported.memories, 3)
    assert.equal(exported.links, 1)
    assert.equal(exported.vaultEntries, 0)
    assert.equal(exported.bytes, Buffer.byteLength(exported.text, 'utf8'))

    const imported = await importJson(target, exported.text, { strategy: 'merge', now: 2_000 })
    assert.deepEqual(
      { imported: imported.imported, updated: imported.updated, skipped: imported.skipped, links: imported.links },
      { imported: 3, updated: 0, skipped: 0, links: 1 },
    )

    const alpha = getMemory(target, ids.globalId)
    assert.ok(alpha)
    assert.equal(alpha.l0, 'Alpha global fact')
    assert.equal(alpha.l2, 'Alpha detail body that only l2 holds')
    assert.deepEqual(alpha.tags, ['alpha', 'export'])
    assert.deepEqual(alpha.provenance, { sessionId: 'session-alpha', messageIds: ['m1', 'm2'] })
    assert.equal(alpha.importance, 0.8)
    assert.equal(alpha.confidence, 0.7)

    const project = getMemory(target, ids.projectId)
    assert.equal(project?.projectKey, '/work/beta')
    assert.equal(project?.kind, 'decision')

    const archived = getMemory(target, ids.archivedId)
    assert.equal(archived?.status, 'archived')
    assert.equal(archived?.tier, 3)
    assert.equal(archived?.category, 'style')

    const links = target.prepare('SELECT from_id, to_id, rel, created_at FROM memory_links').all()
    assert.deepEqual(
      links.map((row) => ({ ...row })),
      [{ from_id: ids.globalId, to_id: ids.projectId, rel: 'supersede', created_at: 1234 }],
    )

    // The import bypasses no trigger, but it must leave the FTS index usable.
    const hits = searchFts(target, 'Alpha global', { status: 'all' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, ids.globalId)
  } finally {
    source.close()
    target.close()
  }
})

test('merge import into an empty database inserts semantic evidence and excludes project pointers from FTS', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const semanticId = saveMemory(source, {
      scope: 'user',
      kind: 'fact',
      l0: 'Backup summary',
      l1: 'Backup overview',
      l2: 'backupevidence needle',
    })
    const pointerId = saveMemory(source, {
      scope: 'project',
      kind: 'project_index',
      projectKey: '/work/backup',
      l0: 'src/a.ts',
      l1: 'Title: module',
      l2: 'pointer body kept in backup',
    })
    const exported = await exportJson(source, { now: 1 })
    const imported = await importJson(target, exported.text, { strategy: 'merge', now: 2 })

    assert.equal(imported.imported, 2)
    assert.equal(getMemory(target, pointerId)?.l2, 'pointer body kept in backup')
    assert.equal(getMemory(target, pointerId)?.searchText, '')
    assert.deepEqual(searchFts(target, 'pointer body'), [])
    assert.deepEqual(searchFts(target, 'backupevidence').map((hit) => hit.id), [semanticId])
    assert.equal(ftsDocCount(target), 1)
  } finally {
    source.close()
    target.close()
  }
})

test('merge import updates an existing row when only visibility differs', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const id = saveMemory(source, {
      scope: 'user',
      kind: 'preference',
      l0: 'Visibility only',
      l1: 'The text and timestamps stay unchanged.',
      visibility: 'shared',
    })
    const exported = await exportJson(source, { now: 1 })
    await importJson(target, exported.text, { strategy: 'merge', now: 2 })
    target.prepare("UPDATE memories SET visibility = 'project' WHERE id = ?").run(id)

    const changed = await importJson(target, exported.text, { strategy: 'merge', now: 3 })
    assert.deepEqual(
      { imported: changed.imported, updated: changed.updated, skipped: changed.skipped },
      { imported: 0, updated: 1, skipped: 0 },
    )
    assert.equal(getMemory(target, id)?.visibility, 'shared')
    assert.equal(getMemory(target, id)?.provenance, null, 'a visibility-only update must not invent empty provenance')

    const again = await importJson(target, exported.text, { strategy: 'merge', now: 4 })
    assert.deepEqual(
      { imported: again.imported, updated: again.updated, skipped: again.skipped },
      { imported: 0, updated: 0, skipped: 1 },
    )
  } finally {
    source.close()
    target.close()
  }
})

test('an export that would exceed the import cap is reduced to a still-importable document', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    for (let index = 0; index < 4; index += 1) {
      saveMemory(source, {
        scope: 'global',
        kind: 'fact',
        l0: `large memory ${index}`,
        l1: `overview ${index} `.repeat(900),
        l2: `body ${index} `.repeat(20_000),
      })
    }
    const exported = await exportJson(source, { maxBytes: 60_000 })
    assert.ok(exported.bytes <= 60_000, `the document respects the cap: ${exported.bytes}`)
    assert.equal(exported.encrypted, false)
    assert.ok(
      exported.warnings.some((warning) => /full text|size limit/i.test(warning)),
      `the reduction is reported: ${exported.warnings.join(' | ')}`,
    )
    const imported = await importJson(target, exported.text, { strategy: 'merge', maxBytes: 60_000 })
    assert.equal(imported.imported, 4, 'the reduced document is still importable')
    const row = getMemory(target, source.prepare('SELECT id FROM memories LIMIT 1').get()!.id as string)
    assert.ok(row)
    assert.equal(row.l2, null, 'the full text was the first thing dropped')
    assert.match(row.l0, /large memory/)

    // A cap that cannot fit even the reduced document fails instead of writing
    // an un-restorable file.
    await assert.rejects(
      exportJson(source, { maxBytes: 200 }),
      (error: unknown) => error instanceof ExportError && error.code === 'export-too-large',
    )

    // The same cap applies to the sealed document (the envelope adds 4/3).
    const sealed = await exportJson(
      source,
      { passphrase: 'cap-pass', maxBytes: 120_000 },
      { scrypt: FAST_SCRYPT },
    )
    assert.equal(sealed.encrypted, true)
    assert.ok(sealed.bytes <= 120_000)
    const opened = validateExportDocument(openExportDocument(sealed.text, 'cap-pass'))
    assert.equal(opened.memories.length, 4)
  } finally {
    source.close()
    target.close()
  }
})

test('importJson keeps the FTS index current without a full rebuild', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = seed(source)
    const exported = await exportJson(source, { now: 1 })
    const repairs: boolean[] = []
    const imported = await importJson(
      target,
      exported.text,
      { strategy: 'merge', now: 2 },
      { repairFts: () => void repairs.push(true) },
    )
    assert.equal(imported.imported, 3)
    assert.deepEqual(repairs, [], 'a consistent index is never rebuilt on import')
    // The statements wrote search_text, so the store triggers indexed every row.
    const hits = searchFts(target, 'Alpha global', { status: 'all' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, ids.globalId)
  } finally {
    source.close()
    target.close()
  }
})

test('importJson repairs an FTS index that lost a posting', async () => {
  const db = makeDb()
  try {
    const ids = seed(db)
    const exported = await exportJson(db, { now: 1 })
    const row = db
      .prepare('SELECT rowid, search_text FROM memories WHERE id = ?')
      .get(ids.globalId) as { rowid: number; search_text: string }
    db.prepare(
      "INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES('delete', ?, ?)",
    ).run(row.rowid, row.search_text)
    assert.equal(searchFts(db, 'Alpha global', { status: 'all' }).length, 0, 'the posting is gone')

    const imported = await importJson(db, exported.text, { strategy: 'merge', now: 2 })
    assert.equal(imported.skipped, 3)
    assert.equal(
      searchFts(db, 'Alpha global', { status: 'all' })[0]?.id,
      ids.globalId,
      'the drift probe repaired the index',
    )
  } finally {
    db.close()
  }
})

test('the exported document never carries vectors, hit counters or audit data', async () => {
  const db = makeDb()
  try {
    const ids = seed(db)
    recordHit(db, ids.globalId, 'tool', { now: 5000 })
    const exported = await exportJson(db)
    const document = JSON.parse(exported.text) as ExportDocument
    const strings = stringsIn(document)
    assert.equal(strings.some((value) => value.includes('vector')), false)
    assert.equal(exported.text.includes('embedding_signature'), false)
    assert.equal(exported.text.includes('search_text'), false)
    assert.equal(exported.text.includes('memory_hits'), false)
    assert.equal(exported.text.includes('audit_log'), false)
    const row = document.memories.find((memory) => memory.id === ids.globalId)
    assert.ok(row)
    assert.equal('vector' in row, false)
    assert.equal('embeddingSignature' in row, false)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Vault metadata and secrets
// ---------------------------------------------------------------------------

test('default export writes vault metadata only: no ciphertext, nonce, tag, fingerprint or secret', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    seed(db)
    seedVault(db, runtime, 'vault-export-1')
    const stored = getVaultEntry(db, 'vault-export-1')
    assert.ok(stored)

    const exported = await exportJson(db, { now: 10 })
    assert.equal(exported.vaultEntries, 1)
    const document = JSON.parse(exported.text) as ExportDocument
    assert.equal(document.vault?.count, 1)
    assert.equal(document.vault?.entries.length, 1)
    assert.equal('secretsCipher' in (document.vault ?? {}), false)
    assert.equal(document.vault?.entries[0].id, 'vault-export-1')
    assert.deepEqual(document.vault?.entries[0].allowlist, ['api.example.com'])
    assert.equal(document.vault?.entries[0].auto, true)

    // Deep scan: only the metadata fields may appear, never the blob or secret.
    const forbidden = [
      CANARY_SECRET,
      stored.ciphertext.toString('base64'),
      stored.nonce.toString('base64'),
      stored.tag.toString('base64'),
      stored.ciphertext.toString('hex'),
      stored.fingerprint ?? 'no-fingerprint',
    ]
    for (const value of stringsIn(document)) {
      for (const needle of forbidden) {
        assert.equal(value.includes(needle), false, `exported string leaked ${needle.slice(0, 12)}...`)
      }
    }
    for (const key of ['ciphertext', 'nonce', 'tag', 'fingerprint', 'secret']) {
      assert.equal(exported.text.includes(`"${key}"`), false, `exported document has a ${key} field`)
    }
  } finally {
    db.close()
  }
})

test('includeVault without a passphrase, or with a locked vault, fails closed', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    seedVault(db, runtime, 'vault-locked-1')
    await assert.rejects(
      exportJson(db, { includeVault: true }, { vault: runtime, scrypt: FAST_SCRYPT }),
      (error: unknown) => error instanceof ExportError && error.code === 'vault-passphrase-required',
    )
    await assert.rejects(
      exportJson(db, { includeVault: true, passphrase: 'secret-pass' }, { scrypt: FAST_SCRYPT }),
      (error: unknown) => error instanceof ExportError && error.code === 'vault-locked',
    )
    const locked = makeRuntime({ unlocked: false })
    await assert.rejects(
      exportJson(db, { includeVault: true, passphrase: 'secret-pass' }, { vault: locked, scrypt: FAST_SCRYPT }),
      (error: unknown) => error instanceof ExportError && error.code === 'vault-locked',
    )
  } finally {
    db.close()
  }
})

test('includeVault encrypts the secrets into vault.secretsCipher and a new vault can restore them', async () => {
  const source = makeDb()
  const target = makeDb()
  const sourceRuntime = makeRuntime()
  const targetRuntime = makeRuntime()
  try {
    seed(source)
    seedVault(source, sourceRuntime, 'vault-move-1')

    const exported = await exportJson(
      source,
      { includeVault: true, passphrase: 'move-this-vault', now: 77 },
      { vault: sourceRuntime, scrypt: FAST_SCRYPT },
    )
    assert.equal(exported.encrypted, true, 'the passphrase seals the whole document too')
    assert.equal(exported.vaultEntries, 1)
    assert.equal(exported.text.includes(CANARY_SECRET), false)
    const document = openExportDocument(exported.text, 'move-this-vault') as ExportDocument
    assert.equal(typeof document.vault?.secretsCipher, 'string')
    assert.equal(document.memories.length, 3, 'the memory rows are inside the sealed document too')

    const imported = await importJson(
      target,
      exported.text,
      { strategy: 'merge', passphrase: 'move-this-vault', now: 88 },
      { vault: targetRuntime },
    )
    assert.equal(imported.vaultImported, 1)
    assert.equal(imported.imported, 3)
    assert.equal(countVaultEntries(target), 1)
    const row = getVaultEntry(target, 'vault-move-1')
    assert.ok(row)
    assert.deepEqual(row.allowlist, ['api.example.com'])
    assert.equal(row.auto, true)
    assert.equal(targetRuntime.openEntry({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, vaultEntryAad(row.id)), CANARY_SECRET)
  } finally {
    source.close()
    target.close()
  }
})

test('vault secrets import after the memory transaction: a vault failure is a partial result with a warning', async () => {
  const source = makeDb()
  const target = makeDb()
  const sourceRuntime = makeRuntime()
  const targetRuntime = makeRuntime()
  try {
    seed(source)
    seedVault(source, sourceRuntime, 'vault-guard-1')
    const exported = await exportJson(
      source,
      { includeVault: true, passphrase: 'right-pass', now: 1 },
      { vault: sourceRuntime, scrypt: FAST_SCRYPT },
    )

    // Locked vault: memories commit, the vault section is reported instead of thrown.
    const withoutRuntime = await importJson(
      target,
      exported.text,
      { strategy: 'merge', passphrase: 'right-pass' },
    )
    assert.equal(withoutRuntime.imported, 3)
    assert.equal(withoutRuntime.vaultImported, 0)
    assert.equal(withoutRuntime.warnings.length, 1, 'the vault failure is explained, not silent')
    assert.match(withoutRuntime.warnings[0], /vault/i)
    assert.equal(count(target, 'memories'), 3)
    assert.equal(countVaultEntries(target), 0, 'a failed vault import writes no entry')

    // A wrong passphrase now fails at the document envelope before anything is
    // written: the same passphrase protects the memory text and the secrets
    // blob, so there is no "right document, wrong secrets" split any more.
    await assert.rejects(
      importJson(
        target,
        exported.text,
        { strategy: 'merge', passphrase: 'wrong-pass' },
        { vault: targetRuntime },
      ),
      (error: unknown) => error instanceof ExportError && error.code === 'wrong-passphrase',
    )
    assert.equal(countVaultEntries(target), 0)
    assert.equal(count(target, 'memories'), 3, 'the refused envelope imported nothing')

    // A locked runtime behaves like no runtime: partial, warned.
    const locked = makeRuntime({ unlocked: false })
    const lockedResult = await importJson(
      target,
      exported.text,
      { strategy: 'merge', passphrase: 'right-pass' },
      { vault: locked },
    )
    assert.equal(lockedResult.updated, 0)
    assert.equal(lockedResult.vaultImported, 0)
    assert.equal(lockedResult.warnings.length, 1)

    // Re-running with the right passphrase then restores the vault entries.
    const imported = await importJson(
      target,
      exported.text,
      { strategy: 'merge', passphrase: 'right-pass' },
      { vault: targetRuntime },
    )
    assert.equal(imported.vaultImported, 1)
    assert.deepEqual(imported.warnings, [])
  } finally {
    source.close()
    target.close()
  }
})

// ---------------------------------------------------------------------------
// Whole-document passphrase encryption
// ---------------------------------------------------------------------------

test('a passphrase wraps the whole document and import rejects a missing or wrong passphrase', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = seed(source)
    const exported = await exportJson(
      source,
      { passphrase: 'correct horse battery staple', now: 5 },
      { scrypt: FAST_SCRYPT },
    )
    assert.equal(exported.encrypted, true)
    const envelope = JSON.parse(exported.text) as Record<string, unknown>
    assert.equal(envelope.encrypted, true)
    assert.equal(envelope.version, 1)
    assert.equal(typeof envelope.kdf, 'object')
    const kdf = envelope.kdf as Record<string, unknown>
    assert.equal(kdf.N, FAST_SCRYPT.N)
    assert.equal(kdf.r, FAST_SCRYPT.r)
    assert.equal(kdf.p, FAST_SCRYPT.p)
    assert.equal(typeof kdf.salt, 'string')
    assert.equal(typeof envelope.nonce, 'string')
    assert.equal(typeof envelope.tag, 'string')
    assert.equal(typeof envelope.ciphertext, 'string')
    assert.equal(exported.text.includes('Alpha global fact'), false)
    assert.equal(exported.text.includes(ids.globalId), false)

    await assert.rejects(
      importJson(target, exported.text, { strategy: 'merge' }),
      (error: unknown) => error instanceof ExportError && error.code === 'wrong-passphrase',
    )
    await assert.rejects(
      importJson(target, exported.text, { strategy: 'merge', passphrase: 'wrong' }),
      (error: unknown) => error instanceof ExportError && error.code === 'wrong-passphrase',
    )
    assert.equal(count(target, 'memories'), 0)

    const imported = await importJson(target, exported.text, {
      strategy: 'merge',
      passphrase: 'correct horse battery staple',
      now: 9,
    })
    assert.equal(imported.imported, 3)
    assert.equal(getMemory(target, ids.globalId)?.l0, 'Alpha global fact')
  } finally {
    source.close()
    target.close()
  }
})

test('encrypted import rejects excessive scrypt cost before decryption', async () => {
  const target = makeDb()
  try {
    const envelope = JSON.stringify({
      version: 1,
      encrypted: true,
      kdf: { N: 2, r: 1, p: 999, salt: Buffer.alloc(16, 1).toString('base64') },
      nonce: Buffer.alloc(12, 2).toString('base64'),
      tag: Buffer.alloc(16, 3).toString('base64'),
      ciphertext: Buffer.from('not decryptable').toString('base64'),
    })
    await assert.rejects(
      importJson(target, envelope, { strategy: 'merge', passphrase: 'x' }),
      (error: unknown) => error instanceof ExportError && error.code === 'corrupt-payload',
    )
    assert.equal(count(target, 'memories'), 0)
  } finally {
    target.close()
  }
})

// ---------------------------------------------------------------------------
// Import strategies
// ---------------------------------------------------------------------------

test('replace clears memories, links and hits but keeps the local vault', async () => {
  const source = makeDb()
  const target = makeDb()
  const runtime = makeRuntime()
  try {
    const sourceIds = seed(source)
    seedVault(target, runtime, 'vault-keep-1')
    const oldId = saveMemory(target, {
      scope: 'global',
      kind: 'fact',
      l0: 'Old local memory that replace must drop',
      l1: 'old',
    })
    addMemoryLink(target, oldId, oldId, 'related', 1)
    recordHit(target, oldId, 'tool', { now: 2 })
    assert.equal(count(target, 'memory_hits'), 1)

    const exported = await exportJson(source, { now: 3 })
    const imported = await importJson(target, exported.text, { strategy: 'replace', now: 4 })
    assert.deepEqual(
      { imported: imported.imported, updated: imported.updated, skipped: imported.skipped, links: imported.links },
      { imported: 3, updated: 0, skipped: 0, links: 1 },
    )
    assert.equal(count(target, 'memories'), 3)
    assert.equal(getMemory(target, oldId), undefined)
    assert.equal(count(target, 'memory_hits'), 0)
    assert.equal(count(target, 'memory_links'), 1)
    assert.equal(getMemory(target, sourceIds.globalId)?.l0, 'Alpha global fact')
    assert.equal(countVaultEntries(target), 1, 'replace never clears vault entries')
  } finally {
    source.close()
    target.close()
  }
})

test('merge updates an existing id from the file, inserts new ids and skips a no-op re-import', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = seed(source)
    const first = await exportJson(source, { now: 10 })
    await importJson(target, first.text, { strategy: 'merge', now: 10 })

    // The file wins over a locally edited row, while updatedAt keeps the max.
    target.prepare("UPDATE memories SET l0 = 'local edit', updated_at = 1 WHERE id = ?").run(ids.globalId)
    const second = await exportJson(source, { now: 20 })
    const merged = await importJson(target, second.text, { strategy: 'merge', now: 30 })
    assert.deepEqual(
      { imported: merged.imported, updated: merged.updated, skipped: merged.skipped },
      { imported: 0, updated: 1, skipped: 2 },
    )
    const alpha = getMemory(target, ids.globalId)
    assert.equal(alpha?.l0, 'Alpha global fact')
    // The file's timestamp wins only when it is newer; the local edit had 1.
    assert.equal(alpha?.updatedAt, getMemory(source, ids.globalId)?.updatedAt)

    // A new memory in the file is inserted.
    const newId = saveMemory(source, {
      scope: 'global',
      kind: 'lesson',
      l0: 'Delta new lesson',
      l1: 'added after the first export',
    })
    const third = await exportJson(source, { now: 40 })
    const inserted = await importJson(target, third.text, { strategy: 'merge', now: 50 })
    assert.equal(inserted.imported, 1)
    assert.equal(inserted.updated, 0)
    assert.equal(inserted.skipped, 3)
    assert.equal(getMemory(target, newId)?.l0, 'Delta new lesson')

    // Re-importing the same document changes nothing and reports the skip.
    const again = await importJson(target, third.text, { strategy: 'merge', now: 60 })
    assert.deepEqual(
      { imported: again.imported, updated: again.updated, skipped: again.skipped },
      { imported: 0, updated: 0, skipped: 4 },
    )
  } finally {
    source.close()
    target.close()
  }
})

// ---------------------------------------------------------------------------
// Pin fidelity
// ---------------------------------------------------------------------------

/** One day in epoch milliseconds, for pin expiries. */
const DAY_MS = 24 * 60 * 60 * 1000

/** Rewrite the `memories` array of an exported document, keeping the rest. */
function editMemories(
  text: string,
  edit: (memories: Array<Record<string, unknown>>) => void,
): string {
  const document = JSON.parse(text) as { memories: Array<Record<string, unknown>> }
  edit(document.memories)
  return JSON.stringify(document)
}

test('pins keep their role, lifetime mode and expiry across an export and import round trip', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const permanentId = saveMemory(source, {
      scope: 'global',
      kind: 'decision',
      l0: 'Permanent pin',
      l1: 'A pin that never decays',
    })
    const decayingId = saveMemory(source, {
      scope: 'global',
      kind: 'fact',
      l0: 'Decaying pin',
      l1: 'A pin that decays when idle',
    })
    const pinnedAt = 10_000
    assert.equal(pinMemory(source, permanentId, pinnedAt, { mode: 'permanent', untilDays: 30 }), true)
    assert.equal(pinMemory(source, decayingId, pinnedAt), true)

    const exported = await exportJson(source, { now: 20_000 })
    const document = JSON.parse(exported.text) as ExportDocument
    const permanent = document.memories.find((memory) => memory.id === permanentId)
    assert.deepEqual(
      {
        role: permanent?.role,
        pinMode: permanent?.pinMode,
        coreUntil: permanent?.coreUntil,
        pinned: permanent?.pinned,
      },
      { role: 'core', pinMode: 'permanent', coreUntil: pinnedAt + 30 * DAY_MS, pinned: true },
    )
    const decaying = document.memories.find((memory) => memory.id === decayingId)
    assert.deepEqual(
      {
        role: decaying?.role,
        pinMode: decaying?.pinMode,
        coreUntil: decaying?.coreUntil,
        pinned: decaying?.pinned,
      },
      { role: 'core', pinMode: 'decaying', coreUntil: null, pinned: true },
    )

    const imported = await importJson(target, exported.text, { strategy: 'merge', now: 30_000 })
    assert.equal(imported.imported, 2)
    assert.deepEqual(imported.warnings, [])
    assert.deepEqual(
      {
        role: getMemory(target, permanentId)?.role,
        pinMode: getMemory(target, permanentId)?.pinMode,
        coreUntil: getMemory(target, permanentId)?.coreUntil,
        pinned: getMemory(target, permanentId)?.pinned,
      },
      { role: 'core', pinMode: 'permanent', coreUntil: pinnedAt + 30 * DAY_MS, pinned: true },
    )
    assert.deepEqual(
      {
        role: getMemory(target, decayingId)?.role,
        pinMode: getMemory(target, decayingId)?.pinMode,
        coreUntil: getMemory(target, decayingId)?.coreUntil,
        pinned: getMemory(target, decayingId)?.pinned,
      },
      { role: 'core', pinMode: 'decaying', coreUntil: null, pinned: true },
    )
  } finally {
    source.close()
    target.close()
  }
})

test('a legacy document without role, pin mode or expiry still imports, and its pin degrades to decaying', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const id = saveMemory(source, {
      scope: 'global',
      kind: 'decision',
      l0: 'Legacy pinned decision',
      l1: 'Written before the pin columns existed',
    })
    assert.equal(pinMemory(source, id, 10_000, { mode: 'permanent', untilDays: 5 }), true)

    const exported = await exportJson(source, { now: 20_000 })
    const legacy = editMemories(exported.text, (memories) => {
      for (const memory of memories) {
        delete memory.role
        delete memory.pinMode
        delete memory.coreUntil
      }
    })
    const imported = await importJson(target, legacy, { strategy: 'merge', now: 30_000 })
    assert.equal(imported.imported, 1)
    assert.deepEqual(imported.warnings, [], 'a legacy document imports without warnings')

    const row = getMemory(target, id)
    assert.equal(row?.pinned, true)
    assert.equal(row?.pinMode, 'decaying', 'a pin without a mode lands as decaying, like the v9 migration')
    assert.equal(row?.coreUntil, null)
    // scope/kind derivation of the store: a global fact is broad.
    assert.equal(row?.role, 'broad')
  } finally {
    source.close()
    target.close()
  }
})

test('a core document row without a pin is imported as broad and reported', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const id = saveMemory(source, {
      scope: 'global',
      kind: 'decision',
      l0: 'Unpinned core',
      l1: 'A document row that claims core without a pin',
    })
    const exported = await exportJson(source, { now: 1_000 })
    const document = editMemories(exported.text, (memories) => {
      assert.equal(memories.length, 1)
      memories[0].role = 'core'
      memories[0].pinned = false
      memories[0].pinMode = null
      memories[0].coreUntil = 50_000
    })

    const imported = await importJson(target, document, { strategy: 'merge', now: 2_000 })
    assert.equal(imported.imported, 1)
    assert.deepEqual(imported.warnings, [`memory ${id}: core without a pin imported as broad`])

    const row = getMemory(target, id)
    assert.equal(row?.role, 'broad')
    assert.equal(row?.pinned, false)
    assert.equal(row?.pinMode, null)
  } finally {
    source.close()
    target.close()
  }
})

test('an invalid role, pin mode or expiry is rejected as an invalid document', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    saveMemory(source, { scope: 'global', kind: 'fact', l0: 'Guarded row', l1: 'Validated strictly' })
    const exported = await exportJson(source, { now: 1_000 })
    const cases: Array<Record<string, unknown>> = [
      { role: 'admin' },
      { role: null },
      { pinMode: 'weekly' },
      { pinMode: true },
      { coreUntil: 1.5 },
      { coreUntil: '2030-01-01' },
    ]
    for (const patch of cases) {
      const document = editMemories(exported.text, (memories) => {
        Object.assign(memories[0], patch)
      })
      await assert.rejects(
        importJson(target, document, { strategy: 'merge' }),
        (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
        `rejects ${JSON.stringify(patch)}`,
      )
    }
    assert.equal(count(target, 'memories'), 0, 'a rejected document writes nothing')
  } finally {
    source.close()
    target.close()
  }
})

// ---------------------------------------------------------------------------
// Strict validation
// ---------------------------------------------------------------------------

test('validateExportDocument rejects malformed documents and unsupported versions', () => {
  assert.throws(
    () => validateExportDocument(null),
    (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
  )
  assert.throws(
    () => validateExportDocument({ version: 2, plugin: 'dsh-memory-pro' }),
    (error: unknown) => error instanceof ExportError && error.code === 'unsupported-version',
  )
  assert.throws(
    () => validateExportDocument({ version: 1, plugin: 'someone-else' }),
    (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
  )
  const base = {
    version: 1,
    plugin: 'dsh-memory-pro',
    exportedAt: 1,
    memories: [],
    links: [],
  }
  assert.doesNotThrow(() => validateExportDocument(base))
  assert.throws(
    () => validateExportDocument({ ...base, memories: [{ id: 'x', scope: 'nowhere' }] }),
    (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
  )
  assert.throws(
    () =>
      validateExportDocument({
        ...base,
        memories: [
          { id: 'same', scope: 'global', kind: 'fact', tier: 2, status: 'active', l0: 'a', l1: 'b', tags: [] },
          { id: 'same', scope: 'global', kind: 'fact', tier: 2, status: 'active', l0: 'a', l1: 'b', tags: [] },
        ],
      }),
    (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
  )
  assert.throws(
    () => validateExportDocument({ ...base, encrypted: true }),
    (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
  )
})

test('import rejects a corrupt payload and an unsupported version without touching the database', async () => {
  const db = makeDb()
  try {
    seed(db)
    await assert.rejects(
      importJson(db, '{not json', { strategy: 'merge' }),
      (error: unknown) => error instanceof ExportError && error.code === 'corrupt-payload',
    )
    await assert.rejects(
      importJson(
        db,
        JSON.stringify({ version: 3, plugin: 'dsh-memory-pro', exportedAt: 1, memories: [], links: [] }),
        { strategy: 'merge' },
      ),
      (error: unknown) => error instanceof ExportError && error.code === 'unsupported-version',
    )
    await assert.rejects(
      importJson(db, JSON.stringify({ version: 1, plugin: 'dsh-memory-pro', exportedAt: 1 }), {
        strategy: 'merge',
      }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-document',
    )
    assert.equal(count(db, 'memories'), 3)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

test('memory_export writes an atomic file under the data dir and returns no content', async () => {
  const { dir, db } = makeFileDb()
  const runtime = makeRuntime()
  try {
    seed(db)
    seedVault(db, runtime, 'vault-tool-1')
    const tools = toolOf(db, dir, { vault: { runtime } })
    const exportTool = tools.get('memory_export')
    assert.ok(exportTool, 'memory_export is registered')

    const result = (await exportTool.execute({}, {} as never)) as Record<string, unknown>
    assert.equal(result.ok, true)
    assert.equal(typeof result.path, 'string')
    const path = result.path as string
    assert.ok(path.startsWith(join(dir, 'exports')), `default export lives under the data dir: ${path}`)
    assert.match(path, /memory-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/)
    assert.ok(existsSync(path))
    assert.equal(statSync(path).size, result.bytes)
    assert.equal(result.memories, 3)
    assert.equal(result.links, 1)
    assert.equal(result.vaultEntries, 1)
    assert.equal(result.encrypted, false)
    assert.equal('text' in result, false, 'the tool result never carries the document')

    const directory = join(dir, 'exports')
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.endsWith('.tmp')),
      [],
      'the temp file was renamed away',
    )
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600)
    }

    // A relative path resolves inside `<dataDir>/exports` (its directory is created).
    const relativeResult = (await exportTool.execute(
      { path: 'custom/nested/backup.json' },
      {} as never,
    )) as Record<string, unknown>
    assert.equal(relativeResult.ok, true)
    assert.equal(relativeResult.path, join(directory, 'custom', 'nested', 'backup.json'))
    assert.ok(existsSync(join(directory, 'custom', 'nested', 'backup.json')))
  } finally {
    db.close()
  }
})

test('memory_export asks for approval before a vault-secrets backup and imports only from exports', async () => {
  const { dir, db } = makeFileDb()
  const runtime = makeRuntime()
  try {
    seed(db)
    seedVault(db, runtime, 'vault-tool-2')
    const grant = approvalStub()
    const tools = toolOf(db, dir, { vault: { runtime }, approval: grant.approval })
    const exportTool = tools.get('memory_export')!
    const importTool = tools.get('memory_import')!

    // Approval is requested, and the export without a passphrase fails closed
    // before any blob can exist.
    const denied = (await exportTool.execute(
      { includeVault: true },
      { agent: { id: 'agent-1' } } as never,
    )) as Record<string, unknown>
    assert.equal(denied.ok, false)
    assert.equal(denied.error, 'export-failed')
    assert.equal(grant.requests.length, 1, 'the tool asked once')

    const exported = (await exportTool.execute(
      { includeVault: true, passphrase: 'tool-pass' },
      { agent: { id: 'agent-1' } } as never,
    )) as Record<string, unknown>
    assert.equal(exported.ok, true)
    assert.equal(exported.encrypted, true, 'the passphrase seals the whole document')
    assert.equal(exported.vaultEntries, 1)
    assert.equal(grant.requests.length, 2, 'every includeVault call asks again')

    const targetFile = makeFileDb()
    try {
      const placed = placeInExports(exported.path, targetFile.dir)
      const targetTools = toolOf(targetFile.db, targetFile.dir, {
        vault: { runtime: makeRuntime() },
        approval: approvalStub().approval,
        actor: 'ui',
      })
      const imported = (await targetTools
        .get('memory_import')!
        .execute({ path: placed, passphrase: 'tool-pass', strategy: 'merge' }, {} as never)) as Record<
        string,
        unknown
      >
      assert.equal(imported.ok, true)
      assert.equal(imported.imported, 3)
      assert.equal(imported.vaultImported, 1)
      assert.equal(count(targetFile.db, 'memories'), 3)
    } finally {
      targetFile.db.close()
    }
    assert.equal(typeof importTool, 'object')
  } finally {
    db.close()
  }
})

test('memory_export refuses includeVault without approval and writes no file or blob', async () => {
  const { dir, db } = makeFileDb()
  const runtime = makeRuntime()
  try {
    seed(db)
    seedVault(db, runtime, 'vault-refused-1')
    const deniedApproval = approvalStub('rejected')
    const tools = toolOf(db, dir, { vault: { runtime }, approval: deniedApproval.approval })
    const exportTool = tools.get('memory_export')!

    const result = (await exportTool.execute(
      { includeVault: true, passphrase: 'never-used' },
      { agent: { id: 'agent-2' }, signal: new AbortController().signal } as never,
    )) as Record<string, unknown>
    assert.equal(result.ok, false)
    assert.equal(result.error, 'approval-denied')
    assert.equal('blob' in result, false, 'no vault blob is returned on refusal')
    assert.equal(JSON.stringify(result).includes(CANARY_SECRET), false, 'no secret in the refusal')
    const exportsDir = join(dir, 'exports')
    assert.equal(
      existsSync(exportsDir) ? readdirSync(exportsDir).length : 0,
      0,
      'a refused export writes no file',
    )

    // Both outcomes are audited, without a secret.
    const rows = db
      .prepare("SELECT actor, action, detail FROM audit_log WHERE action = 'memory_export'")
      .all() as Array<{ actor: string; action: string; detail: string | null }>
    assert.equal(rows.length, 1)
    assert.equal(rows[0].actor, 'tool')
    assert.match(String(rows[0].detail), /approval-denied/)
    assert.equal(String(rows[0].detail).includes(CANARY_SECRET), false)
  } finally {
    db.close()
  }
})

test('memory_import rejects absolute, ~, .., drive and UNC paths without reading the file', async () => {
  const { dir, db } = makeFileDb()
  try {
    seed(db)
    // A genuine, importable document placed outside <dataDir>/exports: had the
    // guard read it, the import would have succeeded.
    const outsideDb = makeDb()
    try {
      seed(outsideDb)
      const exported = await exportJson(outsideDb, { now: 1 })
      writeFileSync(join(dir, 'outside.json'), exported.text)
    } finally {
      outsideDb.close()
    }
    const importTool = toolOf(db, dir, { actor: 'ui' }).get('memory_import')!
    const attempts = [
      join(dir, 'outside.json'),
      join(dir, 'exports', 'outside.json'),
      '~',
      '~/outside.json',
      '..',
      '../outside.json',
      'a/../../outside.json',
      'C:outside.json',
      '\\\\server\\share\\outside.json',
    ]
    for (const path of attempts) {
      const result = (await importTool.execute({ path, strategy: 'merge' }, {} as never)) as Record<
        string,
        unknown
      >
      assert.equal(result.ok, false, `path ${path} must be refused`)
      assert.equal(result.error, 'path-not-allowed', `path ${path} reports path-not-allowed`)
    }
    assert.equal(count(db, 'memories'), 3, 'no rejected path imported anything')

    // A link inside exports must not redirect the read outside it.
    const linkedSource = join(dir, 'outside')
    mkdirSync(linkedSource, { recursive: true })
    const linkedExport = await (async () => {
      const sourceDb = makeDb()
      try {
        seed(sourceDb)
        return await exportJson(sourceDb, { now: 1 })
      } finally {
        sourceDb.close()
      }
    })()
    writeFileSync(join(linkedSource, 'backup.json'), linkedExport.text)
    try {
      symlinkSync(linkedSource, join(dir, 'exports', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
      const linked = (await importTool.execute(
        { path: 'linked/backup.json', strategy: 'merge' },
        {} as never,
      )) as Record<string, unknown>
      assert.equal(linked.ok, false)
      assert.equal(linked.error, 'path-not-allowed')
    } catch (error) {
      // A platform that cannot create the link already covers the lexical guard.
      if (!/exists/i.test(String(error))) throw error
    }

    // A legal relative name inside exports is accepted.
    const directory = join(dir, 'exports')
    mkdirSync(directory, { recursive: true })
    copyFileSync(join(dir, 'outside.json'), join(directory, 'backup.json'))
    const accepted = (await importTool.execute(
      { path: 'backup.json', strategy: 'merge' },
      {} as never,
    )) as Record<string, unknown>
    assert.equal(accepted.ok, true)
    assert.equal(accepted.imported, 3)
  } finally {
    db.close()
  }
})

test('memory_import rejects an oversized file before reading it', async () => {
  const { dir, db } = makeFileDb()
  try {
    seed(db)
    const tools = toolOf(db, dir, { actor: 'ui' })
    const importTool = tools.get('memory_import')!
    mkdirSync(join(dir, 'exports'), { recursive: true })
    const big = join(dir, 'exports', 'too-big.json')
    writeFileSync(big, '')
    truncateSync(big, MAX_IMPORT_BYTES + 1)
    const result = (await importTool.execute({ path: 'too-big.json', strategy: 'merge' }, {} as never)) as Record<
      string,
      unknown
    >
    assert.equal(result.ok, false)
    assert.equal(result.error, 'import-failed')
    assert.equal(count(db, 'memories'), 3)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Remote (UI) backup surface
// ---------------------------------------------------------------------------

/** Scripted vault session for the Remote adapter (prefix-sealed, no key file). */
function makeSession(options: { unlocked?: boolean } = {}): VaultSession {
  let unlocked = options.unlocked ?? true
  const fingerprintKey = randomBytes(32)
  return {
    status: () => ({ enabled: true, initialized: true, unlocked }),
    isUnlocked: () => unlocked,
    async initialize(): Promise<void> {
      throw new Error('the test session is initialized')
    },
    async unlock(): Promise<void> {
      unlocked = true
    },
    lock(): void {
      unlocked = false
    },
    sealEntry(secret: string) {
      if (!unlocked) throw new Error('vault is locked')
      return {
        ciphertext: Buffer.from(`sealed:${secret}`, 'utf8'),
        nonce: randomBytes(12),
        tag: randomBytes(16),
      }
    },
    openEntry(blob: { ciphertext: Buffer }) {
      if (!unlocked) throw new Error('vault is locked')
      const value = Buffer.from(blob.ciphertext).toString('utf8')
      if (!value.startsWith('sealed:')) throw new Error('unreadable')
      return value.slice('sealed:'.length)
    },
    fingerprint: (secret: string) => fingerprintOf(fingerprintKey, secret),
  }
}

function makeRemote(
  db: DatabaseSync,
  dir: string,
  session: VaultSession,
): ReturnType<typeof createMemoryRemote> {
  const config: PluginConfig = Config({ dataDir: dir, vault: { enabled: true } })
  return createMemoryRemote(new Context(), {
    db,
    config,
    vaultStatus: () => session.status(),
    vaultSession: session,
    scrypt: FAST_SCRYPT,
  })
}

test('remote exportBackup returns the document text without ever exposing a vault secret', async () => {
  const { dir, db } = makeFileDb()
  const session = makeSession()
  try {
    seed(db)
    const blob = session.sealEntry(CANARY_SECRET, vaultEntryAad('vault-ui-1'))
    addVaultEntry(db, {
      id: 'vault-ui-1',
      name: 'ui key',
      ciphertext: blob.ciphertext,
      nonce: blob.nonce,
      tag: blob.tag,
      allowlist: ['api.example.com'],
      auto: false,
      createdAt: 1,
      updatedAt: 2,
    })
    const remote = makeRemote(db, dir, session)

    const plain = await remote.exportBackup({})
    assert.equal(plain.ok, true)
    assert.equal(plain.encrypted, false)
    assert.equal(plain.counts.memories, 3)
    assert.equal(plain.counts.links, 1)
    assert.equal(plain.counts.vaultEntries, 1)
    assert.equal(plain.bytes, Buffer.byteLength(plain.text, 'utf8'))
    assert.equal(plain.text.includes(CANARY_SECRET), false)

    const encrypted = await remote.exportBackup({ passphrase: 'remote-pass' })
    assert.equal(encrypted.encrypted, true)
    assert.equal(encrypted.text.includes('Alpha global fact'), false)

    const withVault = await remote.exportBackup({ passphrase: 'vault-pass', includeVault: true })
    assert.equal(withVault.ok, true)
    assert.equal(withVault.text.includes(CANARY_SECRET), false)
    assert.equal(withVault.encrypted, true, 'one passphrase seals the memory text and the vault blob')
    const sealed = openExportDocument(withVault.text, 'vault-pass') as ExportDocument
    assert.equal(typeof sealed.vault?.secretsCipher, 'string')

    session.lock()
    await assert.rejects(
      () => remote.exportBackup({ passphrase: 'vault-pass', includeVault: true }),
      (error: unknown) => error instanceof RemoteError && error.code === 'vault-locked',
    )
  } finally {
    db.close()
  }
})

test('remote importBackup restores a backup produced by exportBackup', async () => {
  const source = makeFileDb()
  const target = makeFileDb()
  const sourceSession = makeSession()
  const targetSession = makeSession()
  try {
    const ids = seed(source.db)
    const blob = sourceSession.sealEntry(CANARY_SECRET, vaultEntryAad('vault-ui-2'))
    addVaultEntry(source.db, {
      id: 'vault-ui-2',
      name: 'ui key 2',
      ciphertext: blob.ciphertext,
      nonce: blob.nonce,
      tag: blob.tag,
      allowlist: [],
      auto: false,
      createdAt: 1,
      updatedAt: 2,
    })
    const sourceRemote = makeRemote(source.db, source.dir, sourceSession)
    const targetRemote = makeRemote(target.db, target.dir, targetSession)

    const backup = await sourceRemote.exportBackup({ passphrase: 'backup-pass', includeVault: true })
    const imported = await targetRemote.importBackup({
      text: backup.text,
      passphrase: 'backup-pass',
      strategy: 'merge',
    })
    assert.equal(imported.ok, true)
    assert.equal(imported.imported, 3)
    assert.equal(imported.links, 1)
    assert.equal(imported.vaultImported, 1)
    assert.equal(getMemory(target.db, ids.globalId)?.l0, 'Alpha global fact')
    assert.equal(countVaultEntries(target.db), 1)

    // The passphrase protects the whole document now, so a wrong one is a
    // document failure reported before anything is written.
    await assert.rejects(
      () =>
        targetRemote.importBackup({
          text: backup.text,
          passphrase: 'wrong-pass',
          strategy: 'merge',
        }),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    assert.equal(countVaultEntries(target.db), 1, 'the earlier import is still there')
    assert.equal(getMemory(target.db, ids.globalId)?.l0, 'Alpha global fact')
  } finally {
    source.db.close()
    target.db.close()
  }
})

// A tiny guard that the exported vault metadata keeps its listable shape.
test('exported vault metadata stays listable and never includes the secret', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    seedVault(db, runtime, 'vault-list-1')
    const exported = await exportJson(db)
    const document = JSON.parse(exported.text) as ExportDocument
    const entry = document.vault?.entries[0]
    assert.ok(entry)
    assert.deepEqual(Object.keys(entry).sort(), [
      'allowlist',
      'auto',
      'createdAt',
      'id',
      'lastUsedAt',
      'meta',
      'name',
      'updatedAt',
      'uses',
    ])
    assert.equal(document.vault?.count, listVaultEntries(db).length)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Fix round 2 (R18f): export bounds, legacy documents, realpath confinement
// ---------------------------------------------------------------------------

test('export clamps vault metadata to the import bounds so its own document imports', async () => {
  const source = makeDb()
  const target = makeDb()
  const runtime = makeRuntime()
  try {
    const id = 'vault-clamp-1'
    const blob = runtime.sealEntry(CANARY_SECRET, vaultEntryAad(id))
    const allowlist = ['', '   ', 'api.example.com', 'api.example.com', 'h'.repeat(300)]
    for (let index = 0; index < 260; index += 1) allowlist.push(`host-${index}.example.com`)
    addVaultEntry(source, {
      id,
      name: 'N'.repeat(300),
      ciphertext: blob.ciphertext,
      nonce: blob.nonce,
      tag: blob.tag,
      allowlist,
      auto: false,
      meta: { blob: 'M'.repeat(20_000) },
      createdAt: 1,
      updatedAt: 2,
    })

    const exported = await exportJson(source, { now: 1 })
    assert.ok(exported.warnings.length > 0, 'the export reports what it normalized')
    assert.ok(
      exported.warnings.some((warning) => /vault/i.test(warning)),
      `a vault metadata warning is present: ${exported.warnings.join(' | ')}`,
    )
    const document = validateExportDocument(JSON.parse(exported.text))
    const entry = document.vault?.entries[0]
    assert.ok(entry)
    assert.equal(entry.name.length, 256)
    assert.equal(entry.name, 'N'.repeat(256))
    assert.ok(entry.allowlist.length <= 256)
    assert.equal(entry.allowlist[0], 'api.example.com')
    assert.equal(new Set(entry.allowlist).size, entry.allowlist.length, 'hosts are deduplicated')
    for (const host of entry.allowlist) {
      assert.ok(host.trim() !== '', 'blank hosts are dropped')
      assert.ok(host.length <= 255, 'over-long hosts are dropped')
    }
    assert.equal(entry.meta, null, 'oversized metadata is dropped, not exported')

    // The important guarantee: the document this plugin wrote passes its own import.
    const imported = await importJson(target, exported.text, { strategy: 'merge', now: 2 })
    assert.equal(imported.imported, 0)
    assert.deepEqual(imported.warnings, [], 'the clamped metadata triggers no import repair')
  } finally {
    source.close()
    target.close()
  }
})

test('export reports the full vault entry count and warns once when metadata is capped', async () => {
  const db = makeDb()
  const runtime = makeRuntime()
  try {
    const total = 10_001
    db.exec('BEGIN IMMEDIATE')
    try {
      for (let index = 0; index < total; index += 1) {
        const id = `vault-cap-${index}`
        const blob = runtime.sealEntry(CANARY_SECRET, vaultEntryAad(id))
        addVaultEntry(db, {
          id,
          name: 'bulk',
          ciphertext: blob.ciphertext,
          nonce: blob.nonce,
          tag: blob.tag,
          allowlist: [],
          auto: false,
          createdAt: index,
          updatedAt: index,
        })
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    const exported = await exportJson(
      db,
      { includeVault: true, passphrase: 'cap-pass', now: 1 },
      { vault: runtime, scrypt: FAST_SCRYPT },
    )
    // The secrets blob carries every entry, so the result must not report the
    // metadata cap.
    assert.equal(exported.vaultEntries, total)
    const document = openExportDocument(exported.text, 'cap-pass') as ExportDocument
    assert.equal(document.vault?.entries.length, 10_000)
    assert.equal(document.vault?.count, 10_000)
    const warning = exported.warnings.find((text) => /vault entries/.test(text))
    assert.ok(warning, 'the metadata cap is reported')
    assert.match(warning, /^1 vault entries /, 'the omitted entry is counted once, not twice')
  } finally {
    db.close()
  }
})

test('an old document with oversized provenance and vault metadata still imports and reports the drops', async () => {
  const db = makeDb()
  try {
    const legacy = {
      version: 1,
      plugin: 'dsh-memory-pro',
      exportedAt: 1,
      memories: [
        {
          id: 'legacy-1',
          scope: 'global',
          kind: 'fact',
          l0: 'old backup',
          l1: 'written by an older build',
          provenance: { blob: 'D'.repeat(20_000) },
        },
      ],
      links: [],
      vault: {
        count: 1,
        entries: [
          {
            id: 'legacy-vault',
            name: 'legacy key',
            allowlist: ['', '  ', 'api.example.com', 'h'.repeat(300)],
            auto: false,
            meta: { blob: 'M'.repeat(20_000) },
            createdAt: 1,
            updatedAt: 2,
            lastUsedAt: null,
            uses: 0,
          },
        ],
      },
    }
    const imported = await importJson(db, JSON.stringify(legacy), { strategy: 'merge' })
    assert.equal(imported.imported, 1)
    assert.ok(imported.warnings.some((warning) => /provenance/.test(warning)))
    assert.ok(imported.warnings.some((warning) => /vault/i.test(warning)))
    assert.equal(getMemory(db, 'legacy-1')?.provenance, null)
    assert.equal(countVaultEntries(db), 0, 'metadata-only vault rows are never written')
  } finally {
    db.close()
  }
})

test('importJson enforces its byte cap before parsing', async () => {
  const db = makeDb()
  try {
    await assert.rejects(
      importJson(db, 'x'.repeat(100), { strategy: 'merge', maxBytes: 64 }),
      (error: unknown) =>
        error instanceof ExportError &&
        error.code === 'invalid-document' &&
        /limit/.test(error.message),
    )
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// Fix round 1 (R18a-R18e)
// ---------------------------------------------------------------------------

test('summarized_at survives a round trip and a second merge is a no-op', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = seed(source)
    source.prepare('UPDATE memories SET summarized_at = 4242 WHERE id = ?').run(ids.globalId)
    const exported = await exportJson(source, { now: 10 })
    const document = JSON.parse(exported.text) as ExportDocument
    assert.equal(
      document.memories.find((memory) => memory.id === ids.globalId)?.summarizedAt,
      4242,
    )

    const first = await importJson(target, exported.text, { strategy: 'merge', now: 20 })
    assert.equal(first.imported, 3)
    assert.equal(getMemory(target, ids.globalId)?.summarizedAt, 4242)

    // Before the fix the column was never written: the file's 4242 kept counting
    // as a difference and every re-import reported updated=1 forever.
    const second = await importJson(target, exported.text, { strategy: 'merge', now: 30 })
    assert.deepEqual(
      { imported: second.imported, updated: second.updated, skipped: second.skipped },
      { imported: 0, updated: 0, skipped: 3 },
    )
  } finally {
    source.close()
    target.close()
  }
})

test('export truncates oversized fields to the import limits, warns, and the document still imports', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const id = saveMemory(source, {
      scope: 'global',
      kind: 'fact',
      l0: 'small',
      l1: 'small',
      tags: ['t'],
    })
    source
      .prepare(
        `UPDATE memories
            SET scope = 'project', project_key = ?, category = ?, l0 = ?, l1 = ?, l2 = ?,
                tags = ?, provenance = ?
          WHERE id = ?`,
      )
      .run(
        'k'.repeat(300),
        'c'.repeat(200),
        'A'.repeat(4001),
        'B'.repeat(100_001),
        'C'.repeat(1_000_001),
        JSON.stringify(Array.from({ length: 65 }, (_, index) => `tag-${index}-${'z'.repeat(130)}`)),
        JSON.stringify({ blob: 'D'.repeat(20_000) }),
        id,
      )
    addMemoryLink(source, id, id, 'R'.repeat(600), 5)

    const exported = await exportJson(source, { now: 1 })
    assert.equal(exported.memories, 1)
    assert.ok(exported.warnings.length > 0, 'the export reports what it truncated')
    const document = validateExportDocument(JSON.parse(exported.text))
    const memory = document.memories[0]
    assert.ok(memory.l0.length <= 4000)
    assert.ok(memory.l1.length <= 100_000)
    assert.ok((memory.l2 ?? '').length <= 1_000_000)
    assert.ok(memory.tags.length <= 64)
    for (const tag of memory.tags) assert.ok(tag.length <= 128)
    assert.equal(memory.provenance, null, 'an unbounded provenance is dropped, not exported')
    assert.ok((memory.projectKey ?? '').length <= 128)
    assert.ok((memory.category ?? '').length <= 128)
    assert.ok((document.links[0].rel ?? '').length <= 512)

    const imported = await importJson(target, exported.text, { strategy: 'merge', now: 2 })
    assert.equal(imported.imported, 1, 'a truncated export always imports')
    const stored = getMemory(target, id)
    assert.ok(stored)
    assert.equal(stored.l0.length, 4000)
    assert.equal(stored.l1.length, 100_000)
    assert.equal(stored.tags.length, 64)
    assert.equal(stored.provenance, null)
    assert.equal(stored.projectKey?.length, 128)
    assert.equal(stored.category?.length, 128)
    const link = target.prepare('SELECT rel FROM memory_links WHERE from_id = ?').get(id) as {
      rel: string
    }
    assert.equal(link.rel.length, 512)
  } finally {
    source.close()
    target.close()
  }
})

test('an explicit empty passphrase is rejected instead of silently exporting plaintext (R18b)', async () => {
  const source = makeDb()
  try {
    seed(source)
    const plain = await exportJson(source, { now: 1 })
    await assert.rejects(
      exportJson(source, { passphrase: '', now: 1 }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-passphrase',
    )
    await assert.rejects(
      exportJson(source, { passphrase: '', includeVault: true }, { scrypt: FAST_SCRYPT }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-passphrase',
    )
    const encrypted = await exportJson(source, { passphrase: 'real-pass', now: 1 }, { scrypt: FAST_SCRYPT })
    await assert.rejects(
      importJson(source, encrypted.text, { strategy: 'merge', passphrase: '' }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-passphrase',
    )
    await assert.rejects(
      importJson(source, plain.text, { strategy: 'merge', passphrase: '' }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-passphrase',
    )
  } finally {
    source.close()
  }
})

test('a metadata-only vault section never writes vault_entries rows on import', async () => {
  const source = makeDb()
  const target = makeDb()
  const runtime = makeRuntime()
  try {
    seedVault(source, runtime, 'vault-meta-1')
    const exported = await exportJson(source, { now: 1 })
    assert.equal(exported.vaultEntries, 1)
    const document = JSON.parse(exported.text) as ExportDocument
    assert.equal('secretsCipher' in (document.vault ?? {}), false)

    const imported = await importJson(
      target,
      exported.text,
      { strategy: 'merge', now: 2 },
      { vault: runtime },
    )
    assert.equal(imported.imported, 0)
    assert.equal(imported.vaultImported, 0)
    assert.equal(countVaultEntries(target), 0, 'metadata alone cannot create a readable entry')
  } finally {
    source.close()
    target.close()
  }
})

test('memory_export confines the destination to <dataDir>/exports and creates nothing when it refuses (R18a)', async () => {
  const { dir, db } = makeFileDb()
  try {
    seed(db)
    const exportTool = toolOf(db, dir).get('memory_export')!
    const exportsDir = join(dir, 'exports')

    // A legal relative name and a nested one stay inside the export directory.
    const legal = (await exportTool.execute({ path: 'backup.json' }, {} as never)) as Record<string, unknown>
    assert.equal(legal.ok, true)
    assert.equal(legal.path, join(exportsDir, 'backup.json'))
    assert.ok(existsSync(join(exportsDir, 'backup.json')))
    assert.equal(readFileSync(join(exportsDir, 'backup.json'), 'utf8').includes('"plugin"'), true)

    const nested = (await exportTool.execute({ path: 'a/../b/backup.json' }, {} as never)) as Record<
      string,
      unknown
    >
    assert.equal(nested.ok, true)
    assert.equal(nested.path, join(exportsDir, 'b', 'backup.json'))

    // Every escape shape is refused before any file is created or overwritten.
    const outsidePath = join(dir, 'vault-key.json')
    writeFileSync(outsidePath, 'sentinel-not-a-backup')
    const escapeAttempts: Array<{ path: string; created?: string }> = [
      { path: '../vault-key.json' },
      { path: '..' },
      { path: '.' },
      { path: '../../escape.json', created: join(dir, 'escape.json') },
      { path: 'a/../../escape.json', created: join(dir, 'escape.json') },
      { path: outsidePath },
      { path: join(dir, 'memory.db') },
      { path: '~' },
      { path: '~/backup.json' },
    ]
    for (const attempt of escapeAttempts) {
      const denied = (await exportTool.execute({ path: attempt.path }, {} as never)) as Record<
        string,
        unknown
      >
      assert.equal(denied.ok, false, `path ${attempt.path} must be refused`)
      assert.equal(denied.error, 'path-not-allowed', `path ${attempt.path} reports path-not-allowed`)
      if (attempt.created !== undefined) {
        assert.equal(existsSync(attempt.created), false, `${attempt.path} created no file`)
      }
    }
    assert.equal(readFileSync(outsidePath, 'utf8'), 'sentinel-not-a-backup', 'no outside file was overwritten')
    assert.equal(existsSync(join(dir, 'memory.db-copy.json')), false)

    // The default path stays under the same directory (already covered above, re-asserted here).
    const defaulted = (await exportTool.execute({}, {} as never)) as Record<string, unknown>
    assert.equal(defaulted.ok, true)
    assert.ok(String(defaulted.path).startsWith(exportsDir))
  } finally {
    db.close()
  }
})

test('memory_export refuses a destination behind a junction or symlink under exports', async (t) => {
  const { dir, db } = makeFileDb()
  try {
    seed(db)
    const exportTool = toolOf(db, dir).get('memory_export')!
    const exportsDir = join(dir, 'exports')
    const outsideDir = join(dir, 'outside')
    mkdirSync(exportsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const link = join(exportsDir, 'linked')
    try {
      // A junction needs no elevation on Windows; a directory symlink plays the
      // same role on POSIX.
      symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      t.skip(`this platform cannot create a test link: ${String(error)}`)
      return
    }

    const denied = (await exportTool.execute({ path: 'linked/backup.json' }, {} as never)) as Record<
      string,
      unknown
    >
    assert.equal(denied.ok, false)
    assert.equal(denied.error, 'path-not-allowed')
    assert.equal(existsSync(join(outsideDir, 'backup.json')), false, 'no file is written through the link')
  } finally {
    db.close()
  }
})

test('the data tools reject an empty passphrase with a stable code (R18b)', async () => {
  const { dir, db } = makeFileDb()
  try {
    seed(db)
    const exportTool = toolOf(db, dir).get('memory_export')!
    const denied = (await exportTool.execute({ passphrase: '' }, {} as never)) as Record<string, unknown>
    assert.equal(denied.ok, false)
    assert.equal(denied.error, 'invalid-passphrase')

    const exported = (await exportTool.execute({}, {} as never)) as Record<string, unknown>
    const importTool = toolOf(db, dir, { actor: 'ui' }).get('memory_import')!
    const importDenied = (await importTool.execute(
      { path: exportFileName(exported.path), passphrase: '' },
      {} as never,
    )) as Record<string, unknown>
    assert.equal(importDenied.ok, false)
    assert.equal(importDenied.error, 'invalid-passphrase')
  } finally {
    db.close()
  }
})

test('memory_export reports its truncation warnings in the tool result', async () => {
  const { dir, db } = makeFileDb()
  try {
    const id = saveMemory(db, { scope: 'global', kind: 'fact', l0: 'x', l1: 'y' })
    db.prepare('UPDATE memories SET l0 = ? WHERE id = ?').run('Q'.repeat(4001), id)
    const exportTool = toolOf(db, dir).get('memory_export')!
    const result = (await exportTool.execute({ path: 'warned.json' }, {} as never)) as Record<
      string,
      unknown
    >
    assert.equal(result.ok, true)
    assert.ok(Array.isArray(result.warnings))
    assert.ok((result.warnings as string[]).length > 0)
  } finally {
    db.close()
  }
})

test('remote importBackup stores every distinct vault secret (no fabricated fingerprint)', async () => {
  const source = makeFileDb()
  const target = makeFileDb()
  const sourceSession = makeSession()
  const targetSession = makeSession()
  try {
    seed(source.db)
    for (const [id, secret] of [
      ['vault-distinct-1', 'sk-first-secret-aaaaaaaa'],
      ['vault-distinct-2', 'sk-second-secret-bbbbbbbb'],
    ] as const) {
      const blob = sourceSession.sealEntry(secret, vaultEntryAad(id))
      addVaultEntry(source.db, {
        id,
        name: id,
        ciphertext: blob.ciphertext,
        nonce: blob.nonce,
        tag: blob.tag,
        allowlist: [],
        auto: false,
        createdAt: 1,
        updatedAt: 2,
      })
    }
    const sourceRemote = makeRemote(source.db, source.dir, sourceSession)
    const targetRemote = makeRemote(target.db, target.dir, targetSession)
    const backup = await sourceRemote.exportBackup({ passphrase: 'two-secrets', includeVault: true })

    const imported = await targetRemote.importBackup({
      text: backup.text,
      passphrase: 'two-secrets',
      strategy: 'merge',
    })
    assert.equal(imported.vaultImported, 2)
    assert.equal(countVaultEntries(target.db), 2)
    const rows = target.db
      .prepare('SELECT fingerprint FROM vault_entries ORDER BY id')
      .all() as Array<{ fingerprint: string | null }>
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(typeof row.fingerprint, 'string')
      assert.notEqual(row.fingerprint, '', 'the adapter must not fabricate an empty fingerprint')
    }
  } finally {
    source.db.close()
    target.db.close()
  }
})

test('remote backup methods reject an empty passphrase', async () => {
  const { dir, db } = makeFileDb()
  const remote = makeRemote(db, dir, makeSession())
  try {
    seed(db)
    await assert.rejects(
      () => remote.exportBackup({ passphrase: '' }),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
    const exported = await remote.exportBackup({})
    await assert.rejects(
      () => remote.importBackup({ text: exported.text, passphrase: '' }),
      (error: unknown) =>
        error instanceof RemoteError && error.code === 'memory/invalid-input',
    )
  } finally {
    db.close()
  }
})


test('a legacy backup without basis is idempotent on repeated merge imports', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    saveMemory(source, { scope: 'user', kind: 'decision', l0: 'Legacy verdict', l1: 'detail', basis: 'user' })
    const exported = await exportJson(source, { now: 1_000 })
    const legacy = editMemories(exported.text, (memories) => {
      delete memories[0].basis
    })
    const first = await importJson(target, legacy, { strategy: 'merge', now: 2_000 })
    assert.deepEqual(
      { imported: first.imported, updated: first.updated, skipped: first.skipped },
      { imported: 1, updated: 0, skipped: 0 },
    )
    const second = await importJson(target, legacy, { strategy: 'merge', now: 3_000 })
    assert.deepEqual(
      { imported: second.imported, updated: second.updated, skipped: second.skipped },
      { imported: 0, updated: 0, skipped: 1 },
    )
  } finally {
    source.close()
    target.close()
  }
})

test('importJson optionally redacts every string leaf in memory text, tags and provenance', async () => {
  const source = makeDb()
  const compatible = makeDb()
  const redacted = makeDb()
  try {
    const id = saveMemory(source, {
      scope: 'user',
      kind: 'fact',
      l0: `Summary ${CANARY_SECRET}`,
      l1: `Overview ${CANARY_SECRET}`,
      l2: `Evidence ${CANARY_SECRET}`,
      tags: ['safe', CANARY_SECRET],
      provenance: { note: CANARY_SECRET, nested: [{ evidence: CANARY_SECRET }] },
    })
    const exported = await exportJson(source, { now: 1_000 })
    const unchanged = await importJson(compatible, exported.text, { strategy: 'merge', now: 2_000 })
    assert.equal(unchanged.imported, 1)
    assert.match(getMemory(compatible, id)?.l0 ?? '', /EXPORT-CANARY/, 'default false preserves backup compatibility')

    const first = await importJson(redacted, exported.text, {
      strategy: 'merge', redactSecrets: true, now: 2_000,
    })
    assert.equal(first.imported, 1)
    const row = getMemory(redacted, id)
    assert.ok(row)
    assert.equal(stringsIn(row).some((value) => value.includes(CANARY_SECRET)), false)
    assert.match(row.l0, /\[REDACTED:openai-key\]/)
    assert.match(row.l1, /\[REDACTED:openai-key\]/)
    assert.match(row.l2 ?? '', /\[REDACTED:openai-key\]/)
    assert.match(row.tags[1], /\[REDACTED:openai-key\]/)
    assert.match(JSON.stringify(row.provenance), /\[REDACTED:openai-key\]/)

    const second = await importJson(redacted, exported.text, {
      strategy: 'merge', redactSecrets: true, now: 3_000,
    })
    assert.deepEqual(
      { imported: second.imported, updated: second.updated, skipped: second.skipped },
      { imported: 0, updated: 0, skipped: 1 },
    )
  } finally {
    source.close()
    compatible.close()
    redacted.close()
  }
})

test('redacted merge accepts l2 redaction differences, skips no-ops and updates other fields', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const skipId = saveMemory(source, {
      scope: 'user', kind: 'fact', l0: 'Unchanged summary', l1: 'Unchanged overview',
      l2: `Original evidence ${CANARY_SECRET}`,
    })
    const updateId = saveMemory(source, {
      scope: 'user', kind: 'fact', l0: `Summary ${CANARY_SECRET}`, l1: `Overview ${CANARY_SECRET}`,
      l2: `Update evidence marker ${CANARY_SECRET}`, tags: ['safe', CANARY_SECRET],
    })
    const exported = await exportJson(source, { now: 1_000 })
    const first = await importJson(target, exported.text, {
      strategy: 'merge', redactSecrets: false, now: 2_000,
    })
    assert.equal(first.imported, 2)
    const compatible = await importJson(target, exported.text, {
      strategy: 'merge', redactSecrets: false, now: 3_000,
    })
    assert.deepEqual(
      { imported: compatible.imported, updated: compatible.updated, skipped: compatible.skipped },
      { imported: 0, updated: 0, skipped: 2 },
    )

    const merged = await importJson(target, exported.text, {
      strategy: 'merge', redactSecrets: true, now: 4_000,
    })
    assert.deepEqual(
      { imported: merged.imported, updated: merged.updated, skipped: merged.skipped },
      { imported: 0, updated: 1, skipped: 1 },
    )
    const skipped = getMemory(target, skipId)
    const updated = getMemory(target, updateId)
    assert.ok(skipped)
    assert.ok(updated)
    assert.equal(skipped.l2, `Original evidence ${CANARY_SECRET}`, 'the stored original evidence is retained')
    assert.equal(updated.l2, `Update evidence marker ${CANARY_SECRET}`, 'updating other fields must not replace original evidence')
    assert.match(updated.l0, /\[REDACTED:openai-key\]/)
    assert.match(updated.l1, /\[REDACTED:openai-key\]/)
    assert.deepEqual(updated.tags, ['safe', '[REDACTED:openai-key]'])
    assert.match(updated.searchText, /update evidence marker/i, 'search_text remains derived from the retained evidence')
    assert.deepEqual(searchFts(target, 'marker', { status: 'all' }).map((hit) => hit.id), [updateId])

    const again = await importJson(target, exported.text, {
      strategy: 'merge', redactSecrets: true, now: 5_000,
    })
    assert.deepEqual(
      { imported: again.imported, updated: again.updated, skipped: again.skipped },
      { imported: 0, updated: 0, skipped: 2 },
    )

    const redactedEvidence = editMemories(exported.text, (memories) => {
      for (const memory of memories) {
        memory.l2 = String(memory.l2).replaceAll(CANARY_SECRET, '[REDACTED:openai-key]')
      }
    })
    await assert.rejects(
      importJson(target, redactedEvidence, { strategy: 'merge', redactSecrets: false, now: 6_000 }),
      (error: unknown) => error instanceof ExportError && /immutable original evidence l2/.test(error.message),
      'the equivalence is allowed only when this import opts into redaction',
    )
    assert.equal(getMemory(target, skipId)?.l2, `Original evidence ${CANARY_SECRET}`)
    assert.equal(getMemory(target, updateId)?.l2, `Update evidence marker ${CANARY_SECRET}`)
  } finally {
    source.close()
    target.close()
  }
})

test('redacted merge reports genuine l2 conflict counts and sample ids without evidence', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = Array.from({ length: 4 }, (_, index) => saveMemory(source, {
      scope: 'user', kind: 'fact', l0: `Summary ${index}`, l1: `Overview ${index}`,
      l2: `Original evidence ${index} ${CANARY_SECRET}`,
    }))
    const exported = await exportJson(source, { now: 1_000 })
    await importJson(target, exported.text, { strategy: 'merge', now: 2_000 })
    const before = ids.map((id) => getMemory(target, id))
    const changed = editMemories(exported.text, (memories) => {
      for (const [index, memory] of memories.entries()) {
        memory.l2 = `Tampered evidence ${index} ${CANARY_SECRET}`
      }
    })

    let failure: unknown
    await assert.rejects(
      importJson(target, changed, { strategy: 'merge', redactSecrets: true, now: 3_000 }),
      (error: unknown) => {
        failure = error
        return error instanceof ExportError && error.code === 'invalid-document'
      },
    )
    assert.ok(failure instanceof ExportError)
    const incomingIds = (JSON.parse(changed) as ExportDocument).memories.map((memory) => memory.id)
    assert.match(failure.message, /immutable original evidence l2/)
    assert.match(failure.message, /conflicts: 4/)
    for (const id of incomingIds.slice(0, 3)) assert.ok(failure.message.includes(id), `sample includes ${id}`)
    assert.equal(failure.message.includes(incomingIds[3]), false, 'the id sample stays small')
    assert.equal(failure.message.includes(CANARY_SECRET), false, 'the error contains no secret')
    assert.equal(failure.message.includes('Tampered evidence'), false, 'the error contains no incoming body')
    assert.equal(failure.message.includes('Original evidence'), false, 'the error contains no stored body')
    assert.deepEqual(ids.map((id) => getMemory(target, id)), before, 'rejected imports roll back every row')
  } finally {
    source.close()
    target.close()
  }
})

test('UI import redacts unvalidated provenance exemptions before any row or FTS write', async () => {
  const source = makeDb()
  const compatible = makeDb()
  const target = makeDb()
  const dir = makeDataDir()
  try {
    const ids = createDecisionEvidenceIds(1)
    const provenance = {
      evidenceId: `${ids.evidenceId}-${CANARY_SECRET}`,
      decisionId: `${ids.decisionId}-${CANARY_SECRET}`,
      summaryOf: CANARY_SECRET,
      summaryPreviousHash: `sha256:${CANARY_SECRET}`,
      summaryModel: CANARY_SECRET,
      summaryUpdatedAt: 123,
      summaryRevision: 4,
      needsReview: false,
      sessionId: `session-${CANARY_SECRET}`,
      messageIds: ['safe-message', CANARY_SECRET],
      speaker: `user-${CANARY_SECRET}`,
      speakerEvidence: { text: CANARY_SECRET, messageIds: [CANARY_SECRET] },
      turnKey: CANARY_SECRET,
      evidenceHistory: [{ sessionId: CANARY_SECRET, messageIds: [CANARY_SECRET] }],
    }
    const id = saveMemory(source, {
      scope: 'user',
      kind: 'fact',
      l0: `Backup summary ${CANARY_SECRET}`,
      l1: `Overview ${CANARY_SECRET}`,
      l2: `Evidence ${CANARY_SECRET}`,
      tags: ['safe', CANARY_SECRET],
      provenance,
    })
    const exported = await exportJson(source, { now: 1_000 })

    await importJson(compatible, exported.text, { strategy: 'merge', redactSecrets: false, now: 2_000 })
    assert.match(getMemory(compatible, id)?.l0 ?? '', /EXPORT-CANARY/)
    assert.deepEqual(getMemory(compatible, id)?.provenance, provenance, 'explicit false keeps the backup unchanged')

    const remote = makeRemote(target, dir, makeSession())
    const imported = await remote.importBackup({ text: exported.text, strategy: 'merge' })
    assert.equal(imported.imported, 1)

    const tables = target.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    ).all() as Array<{ name: string }>
    for (const { name } of tables) {
      const rows = target.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()
      assert.equal(stringsIn(rows).some((value) => value.includes(CANARY_SECRET)), false, `${name} must be secret-free`)
    }

    const row = getMemory(target, id)
    assert.ok(row)
    const stored = row.provenance as Record<string, unknown>
    for (const key of [
      'evidenceId', 'decisionId', 'summaryOf', 'summaryPreviousHash', 'summaryModel',
      'sessionId', 'speaker', 'speakerEvidence', 'turnKey', 'evidenceHistory',
    ]) {
      assert.match(JSON.stringify(stored[key]), /\[REDACTED:openai-key\]/, `${key} must not be trusted by name`)
    }
    assert.deepEqual(stored.messageIds, ['safe-message', '[REDACTED:openai-key]'])
    assert.equal(stored.summaryUpdatedAt, 123)
    assert.equal(stored.summaryRevision, 4)
    assert.equal(stored.needsReview, false)

    const detail = await remote.getMemory({ id })
    const search = await remote.searchMemories({ query: 'Backup summary' })
    assert.equal(search.items.length, 1)
    assert.equal(stringsIn([detail, search]).some((value) => value.includes(CANARY_SECRET)), false)
  } finally {
    source.close()
    compatible.close()
    target.close()
  }
})

test('redacted import preserves valid DEC/EVD structure and evidence protections', async () => {
  const source = makeDb()
  const target = makeDb()
  const dir = makeDataDir()
  try {
    const ids = createDecisionEvidenceIds(1)
    const previousHash = `sha256:${'a'.repeat(64)}`
    const id = saveMemory(source, {
      scope: 'user',
      kind: 'decision',
      l0: 'Protected decision',
      l1: 'Decision summary',
      l2: `Original evidence ${CANARY_SECRET}`,
      provenance: {
        evidenceId: ids.evidenceId,
        decisionId: ids.decisionId,
        summaryOf: ids.evidenceId,
        summaryPreviousHash: previousHash,
        summaryModel: `model-${CANARY_SECRET}`,
        summaryUpdatedAt: 123,
        summaryRevision: 2,
        needsReview: false,
        speaker: 'assistant',
        grounding: `Quote ${CANARY_SECRET}`,
        sessionId: `session-${CANARY_SECRET}`,
        messageIds: ['safe-message', CANARY_SECRET],
        speakerEvidence: CANARY_SECRET,
        turnKey: CANARY_SECRET,
        evidenceHistory: [{ grounding: CANARY_SECRET, messageIds: [CANARY_SECRET] }],
      },
    })
    const exported = await exportJson(source, { now: 1_000 })
    await importJson(target, exported.text, { strategy: 'merge', redactSecrets: true, now: 2_000 })

    const row = getMemory(target, id)
    assert.ok(row)
    const stored = row.provenance as Record<string, unknown>
    assert.equal(stored.evidenceId, ids.evidenceId)
    assert.equal(stored.decisionId, ids.decisionId)
    assert.equal(stored.summaryOf, ids.evidenceId)
    assert.equal(stored.summaryPreviousHash, previousHash)
    assert.equal(stored.speaker, 'assistant')
    assert.equal(stored.summaryUpdatedAt, 123)
    assert.equal(stored.summaryRevision, 2)
    assert.equal(stored.needsReview, false)
    assert.equal(stringsIn(row).some((value) => value.includes(CANARY_SECRET)), false)

    const get = toolOf(target, dir).get('memory_get')!
    type GetResult = { found: boolean; memory: { l2?: string; provenance: Record<string, unknown> } }
    const publicGet = await get.execute({ id }, {} as never) as GetResult
    assert.equal(publicGet.memory.l2, undefined)
    for (const key of ['grounding', 'speakerEvidence', 'evidenceHistory']) {
      assert.equal(publicGet.memory.provenance[key], undefined, `default get still hides ${key}`)
    }
    assert.equal(publicGet.memory.provenance.evidenceId, ids.evidenceId)
    assert.equal(stringsIn(publicGet).some((value) => value.includes(CANARY_SECRET)), false)

    const evidenceGet = await get.execute({ id, includeEvidence: true }, {} as never) as GetResult
    assert.match(evidenceGet.memory.l2 ?? '', /\[REDACTED:openai-key\]/)
    assert.match(String(evidenceGet.memory.provenance.grounding), /\[REDACTED:openai-key\]/)
    assert.equal(stringsIn(evidenceGet).some((value) => value.includes(CANARY_SECRET)), false)

    const changedEvidence = editMemories(exported.text, (memories) => {
      memories[0].l2 = 'Tampered original evidence'
    })
    await assert.rejects(
      importJson(target, changedEvidence, { strategy: 'merge', redactSecrets: true, now: 3_000 }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-document' && /immutable original evidence/.test(error.message),
    )
    const changedId = editMemories(exported.text, (memories) => {
      memories[0].provenance = { ...stored, evidenceId: createEvidenceId(2) }
    })
    await assert.rejects(
      importJson(target, changedId, { strategy: 'merge', redactSecrets: true, now: 3_000 }),
      (error: unknown) => error instanceof ExportError && error.code === 'invalid-document' && /immutable evidence field/.test(error.message),
    )
    assert.deepEqual(getMemory(target, id), row, 'rejected imports leave protected evidence unchanged')
  } finally {
    source.close()
    target.close()
  }
})

test('an explicit null basis clears a stored verdict on merge import', async () => {
  const source = makeDb()
  const id = saveMemory(source, {
    scope: 'user', kind: 'decision', l0: 'Uses journald', l1: 'd', basis: 'user',
    provenance: { evidenceId: 'EVD-1', decisionId: 'DEC-1', grounding: 'use journald', speaker: 'user' },
  })
  const exported = await exportJson(source, { now: 1_000 })
  const document = JSON.parse(exported.text)
  document.memories[0].basis = null

  const target = makeDb()
  try {
    await importJson(target, exported.text, { strategy: 'merge', now: 1_000 })
    await importJson(target, JSON.stringify(document), { strategy: 'merge', now: 2_000 })
    const row = target.prepare('SELECT basis FROM memories WHERE id = ?').get(id) as { basis: string | null }
    assert.equal(row.basis, null)
  } finally {
    target.close()
  }
})

test('V12 an export carries basis so a round-trip keeps the verdict', async () => {
  const source = makeDb()
  const id = saveMemory(source, {
    scope: 'user', kind: 'decision', l0: 'Uses journald', l1: 'd', basis: 'user',
    provenance: { sessionId: 's', messageIds: ['m1'], grounding: 'use journald', speaker: 'user' },
  })

  const exported = await exportJson(source, { now: 1_000 })
  assert.match(exported.text, /"basis": ?"user"/, 'the export carries the verdict')

  const target = makeDb()
  try {
    await importJson(target, exported.text, { strategy: 'merge', now: 2_000 })
    const row = target.prepare('SELECT basis FROM memories WHERE id = ?').get(id) as { basis: string }
    assert.equal(row.basis, 'user', 'and a round-trip keeps it')
  } finally {
    target.close()
  }
})

test('R10 redacted merge keeps grounding/evidenceHistory equal to the leaf-wise redaction of the stored evidence', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const ids = createDecisionEvidenceIds(1)
    const grounding = `Quote ${CANARY_SECRET}`
    const evidenceHistory = [{ sessionId: `session-${CANARY_SECRET}`, messageIds: [CANARY_SECRET] }]
    const id = saveMemory(source, {
      scope: 'user',
      kind: 'decision',
      l0: 'Protected decision',
      l1: 'Decision summary',
      l2: `Original evidence ${CANARY_SECRET}`,
      provenance: { evidenceId: ids.evidenceId, decisionId: ids.decisionId, grounding, evidenceHistory },
    })
    const exported = await exportJson(source, { now: 1_000 })
    // Store the originals first, so the redacted restore has evidence to preserve.
    await importJson(target, exported.text, { strategy: 'merge', redactSecrets: false, now: 2_000 })

    // A redacted restore of the same document must not fail on the evidence, and
    // because nothing but redaction-equivalent evidence differed it is a no-op.
    const merged = await importJson(target, exported.text, { strategy: 'merge', redactSecrets: true, now: 3_000 })
    assert.deepEqual(
      { imported: merged.imported, updated: merged.updated, skipped: merged.skipped },
      { imported: 0, updated: 0, skipped: 1 },
    )
    const stored = getMemory(target, id)
    assert.ok(stored)
    const provenance = stored.provenance as Record<string, unknown>
    assert.equal(provenance.grounding, grounding, 'the stored grounding is retained, not rejected')
    assert.deepEqual(provenance.evidenceHistory, evidenceHistory, 'the stored evidenceHistory is retained')
    assert.equal(provenance.evidenceId, ids.evidenceId, 'a format-validated identifier keeps its exemption')
    assert.equal(stored.l2, `Original evidence ${CANARY_SECRET}`)

    const again = await importJson(target, exported.text, { strategy: 'merge', redactSecrets: true, now: 4_000 })
    assert.equal(again.skipped, 1, 'a repeated redacted restore stays a no-op')

    // Genuine tampering of the grounding text is still rejected with redaction on.
    const tampered = editMemories(exported.text, (memories) => {
      const record = memories[0].provenance as Record<string, unknown>
      record.grounding = `Different quote ${CANARY_SECRET}`
    })
    await assert.rejects(
      importJson(target, tampered, { strategy: 'merge', redactSecrets: true, now: 5_000 }),
      (error: unknown) => error instanceof ExportError && /immutable evidence field "grounding"/.test(error.message),
    )
    const tamperedHistory = editMemories(exported.text, (memories) => {
      const record = memories[0].provenance as Record<string, unknown>
      record.evidenceHistory = [{ sessionId: 'session-tampered', messageIds: ['m'] }]
    })
    await assert.rejects(
      importJson(target, tamperedHistory, { strategy: 'merge', redactSecrets: true, now: 5_000 }),
      (error: unknown) => error instanceof ExportError && /immutable evidence field "evidenceHistory"/.test(error.message),
    )

    // The equivalence is allowed only when this import opts into redaction.
    const redactedForm = editMemories(exported.text, (memories) => {
      const record = memories[0].provenance as Record<string, unknown>
      record.grounding = 'Quote [REDACTED:openai-key]'
    })
    await assert.rejects(
      importJson(target, redactedForm, { strategy: 'merge', redactSecrets: false, now: 6_000 }),
      (error: unknown) => error instanceof ExportError && /immutable evidence field "grounding"/.test(error.message),
    )
    assert.equal(
      (getMemory(target, id)?.provenance as Record<string, unknown>).grounding,
      grounding,
      'every rejected import leaves the stored evidence unchanged',
    )
  } finally {
    source.close()
    target.close()
  }
})

test('R11 redacted restore reports a value-free rewrite count, and a repeated no-op import reports none', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    // Secret in free text: redaction rewrites this row.
    const rewriteId = saveMemory(source, {
      scope: 'user', kind: 'fact',
      l0: `Summary ${CANARY_SECRET}`, l1: `Overview ${CANARY_SECRET}`,
      l2: `Evidence ${CANARY_SECRET}`, tags: ['safe', CANARY_SECRET],
      provenance: { note: CANARY_SECRET },
    })
    // Secret only in immutable evidence: restored, so no rewrite.
    const evidenceId = saveMemory(source, {
      scope: 'user', kind: 'decision',
      l0: 'Stable summary', l1: 'Stable overview',
      l2: `Original evidence ${CANARY_SECRET}`,
      provenance: { grounding: `Quote ${CANARY_SECRET}` },
    })
    // No secret at all: untouched by redaction.
    saveMemory(source, { scope: 'user', kind: 'fact', l0: 'Clean summary', l1: 'Clean overview' })

    const exported = await exportJson(source, { now: 1_000 })
    await importJson(target, exported.text, { strategy: 'merge', redactSecrets: false, now: 2_000 })

    const merged = await importJson(target, exported.text, { strategy: 'merge', redactSecrets: true, now: 3_000 })
    assert.deepEqual(
      { imported: merged.imported, updated: merged.updated, skipped: merged.skipped },
      { imported: 0, updated: 1, skipped: 2 },
    )
    const warning = merged.warnings.find((text) => /redaction rewrote metadata on/.test(text))
    assert.ok(warning, 'the redacted restore reports its rewrite count')
    assert.match(warning, /redaction rewrote metadata on 1 rows/)
    assert.equal(merged.warnings.some((text) => text.includes(CANARY_SECRET)), false, 'the warning carries no secret')
    assert.equal(merged.warnings.some((text) => text.includes('Summary')), false, 'the warning carries no body')
    assert.match(getMemory(target, rewriteId)?.l0 ?? '', /\[REDACTED:openai-key\]/)
    assert.equal(getMemory(target, evidenceId)?.l2, `Original evidence ${CANARY_SECRET}`)

    // Repeating the same redacted import is a no-op and reports no rewrite.
    const again = await importJson(target, exported.text, { strategy: 'merge', redactSecrets: true, now: 4_000 })
    assert.deepEqual(
      { imported: again.imported, updated: again.updated, skipped: again.skipped },
      { imported: 0, updated: 0, skipped: 3 },
    )
    assert.equal(
      again.warnings.some((text) => /redaction rewrote metadata on/.test(text)),
      false,
      'a repeated no-op import does not report a rewrite',
    )

    // A non-redacted import never reports a redaction rewrite.
    const plain = await importJson(target, exported.text, { strategy: 'merge', redactSecrets: false, now: 5_000 })
    assert.equal(plain.warnings.some((text) => /redaction rewrote metadata on/.test(text)), false)
  } finally {
    source.close()
    target.close()
  }
})

test('R11 a fresh redacted restore counts only the rows whose content redaction rewrote', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    saveMemory(source, { scope: 'user', kind: 'fact', l0: `Summary ${CANARY_SECRET}`, l1: 'clean overview' })
    saveMemory(source, { scope: 'user', kind: 'fact', l0: 'Clean summary', l1: 'clean overview' })
    const exported = await exportJson(source, { now: 1_000 })
    const result = await importJson(target, exported.text, { strategy: 'merge', redactSecrets: true, now: 2_000 })
    assert.equal(result.imported, 2)
    const warning = result.warnings.find((text) => /redaction rewrote metadata on/.test(text))
    assert.ok(warning)
    assert.match(warning, /redaction rewrote metadata on 1 rows/, 'only the secret-bearing row was rewritten')
    assert.equal(result.warnings.some((text) => text.includes(CANARY_SECRET)), false)
  } finally {
    source.close()
    target.close()
  }
})

test('pinMode a machine pin keeps pin_mode NULL and a repeated merge is a no-op', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const indexId = saveMemory(source, {
      scope: 'project', kind: 'project_index', projectKey: '/work/machine',
      l0: 'src/a.ts', l1: 'Title: module', l2: 'pointer body',
    })
    const digestId = saveMemory(source, {
      scope: 'project', kind: 'thread_digest', projectKey: '/work/machine',
      l0: 'Digest summary', l1: 'Digest overview',
    })
    // The scanner/digest writer pins machine rows as a dream exemption; the store
    // never assigns them a pin_mode (the v9 migration exempts these kinds).
    source.prepare('UPDATE memories SET pinned = 1 WHERE id = ? OR id = ?').run(indexId, digestId)
    assert.equal(
      (source.prepare('SELECT pin_mode FROM memories WHERE id = ?').get(indexId) as { pin_mode: string | null }).pin_mode,
      null,
    )

    const exported = await exportJson(source, { now: 1_000 })
    const document = JSON.parse(exported.text) as ExportDocument
    for (const memory of document.memories) {
      assert.equal(memory.pinned, true)
      assert.equal(memory.pinMode, null, 'the export carries the machine exemption as NULL')
    }

    const first = await importJson(target, exported.text, { strategy: 'merge', now: 2_000 })
    assert.equal(first.imported, 2)
    assert.equal(getMemory(target, indexId)?.pinMode, null, 'a machine row lands with pin_mode NULL, not decaying')
    assert.equal(getMemory(target, digestId)?.pinMode, null)
    assert.equal(getMemory(target, indexId)?.pinned, true)

    const again = await importJson(target, exported.text, { strategy: 'merge', now: 3_000 })
    assert.deepEqual(
      { imported: again.imported, updated: again.updated, skipped: again.skipped },
      { imported: 0, updated: 0, skipped: 2 },
      'a repeated merge of machine rows is a no-op, not a pin_mode rewrite',
    )
    assert.equal(getMemory(target, indexId)?.pinMode, null)
    assert.equal(getMemory(target, digestId)?.pinMode, null)
  } finally {
    source.close()
    target.close()
  }
})

test('pinMode a forged machine core is repaired to broad with NULL mode', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const id = saveMemory(source, {
      scope: 'project', kind: 'project_index', projectKey: '/work/machine',
      l0: 'src/a.ts', l1: 'Title: module',
    })
    const exported = await exportJson(source, { now: 1_000 })
    const forged = editMemories(exported.text, (memories) => {
      memories[0].pinned = true
      memories[0].role = 'core'
      memories[0].pinMode = 'permanent'
      memories[0].coreUntil = 9_999_999
    })
    const result = await importJson(target, forged, { strategy: 'merge', now: 2_000 })
    assert.equal(result.imported, 1)
    const row = getMemory(target, id)
    assert.equal(row?.role, 'broad', 'a machine row cannot become a user core pin')
    assert.equal(row?.pinMode, null)
    assert.equal(row?.pinned, true, 'the dream exemption flag is preserved')
    assert.ok(result.warnings.some((text) => text.includes('core without a pin imported as broad')))
  } finally {
    source.close()
    target.close()
  }
})

test('pinMode a genuine pin change still applies and a normal legacy pin still degrades to decaying', async () => {
  const source = makeDb()
  const target = makeDb()
  try {
    const id = saveMemory(source, { scope: 'global', kind: 'decision', l0: 'Pinned decision', l1: 'detail' })
    assert.equal(pinMemory(source, id, 10_000, { mode: 'permanent', untilDays: 30 }), true)
    const exported = await exportJson(source, { now: 20_000 })
    await importJson(target, exported.text, { strategy: 'merge', now: 30_000 })
    assert.equal(getMemory(target, id)?.pinMode, 'permanent')
    assert.equal(getMemory(target, id)?.role, 'core')

    // A genuine modification: the document now says decaying with no expiry.
    const changed = editMemories(exported.text, (memories) => {
      memories[0].pinMode = 'decaying'
      memories[0].coreUntil = null
    })
    const result = await importJson(target, changed, { strategy: 'merge', now: 40_000 })
    assert.equal(result.updated, 1, 'a real pin modification is applied, not skipped')
    assert.equal(getMemory(target, id)?.pinMode, 'decaying')
    assert.equal(getMemory(target, id)?.coreUntil, null)
  } finally {
    source.close()
    target.close()
  }

  // A normal (non-machine) legacy row without a pin mode still degrades to decaying.
  const legacySource = makeDb()
  const legacyTarget = makeDb()
  try {
    const legacyId = saveMemory(legacySource, { scope: 'global', kind: 'fact', l0: 'Legacy pin', l1: 'detail' })
    assert.equal(pinMemory(legacySource, legacyId, 10_000), true)
    const legacyExport = await exportJson(legacySource, { now: 20_000 })
    const legacy = editMemories(legacyExport.text, (memories) => {
      delete memories[0].pinMode
      delete memories[0].role
      delete memories[0].coreUntil
    })
    await importJson(legacyTarget, legacy, { strategy: 'merge', now: 30_000 })
    assert.equal(getMemory(legacyTarget, legacyId)?.pinned, true)
    assert.equal(getMemory(legacyTarget, legacyId)?.pinMode, 'decaying', 'a normal legacy pin still degrades to decaying')
  } finally {
    legacySource.close()
    legacyTarget.close()
  }
})
