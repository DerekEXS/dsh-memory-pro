import type { DatabaseSync } from 'node:sqlite'
import { normalizeProjectKey } from '../util/project-key.ts'
import { redactSecrets } from '../util/redact.ts'
import { buildSearchText } from './memories.ts'

/** Schema version this build creates and expects. */
export const SCHEMA_VERSION = 19

const V1_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  project_key TEXT,
  tier INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'active',
  l0 TEXT NOT NULL,
  l1 TEXT NOT NULL,
  l2 TEXT,
  category TEXT,
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.5,
  tags TEXT,
  provenance TEXT,
  search_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_hit_at INTEGER,
  last_injected_at INTEGER,
  hit_count INTEGER NOT NULL DEFAULT 0,
  promote_score REAL NOT NULL DEFAULT 0,
  embedding_signature TEXT,
  vector BLOB,
  UNIQUE(id)
);

CREATE INDEX IF NOT EXISTS idx_mem_scope_tier
  ON memories(scope, project_key, tier, status);
CREATE INDEX IF NOT EXISTS idx_mem_updated
  ON memories(updated_at);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  search_text,
  content='memories',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, search_text)
    VALUES ('delete', old.rowid, old.search_text);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF search_text ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, search_text)
    VALUES ('delete', old.rowid, old.search_text);
  INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;

CREATE TABLE IF NOT EXISTS memory_hits (
  id INTEGER PRIMARY KEY,
  memory_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_hits_memory
  ON memory_hits(memory_id, at);

CREATE TABLE IF NOT EXISTS memory_links (
  from_id TEXT,
  to_id TEXT,
  rel TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_links_from
  ON memory_links(from_id);

CREATE TABLE IF NOT EXISTS vault_entries (
  id TEXT PRIMARY KEY,
  label TEXT,
  ciphertext BLOB NOT NULL,
  nonce BLOB NOT NULL,
  tag BLOB NOT NULL,
  created_at INTEGER,
  rotated_at INTEGER,
  meta TEXT
);

CREATE TABLE IF NOT EXISTS dream_runs (
  id INTEGER PRIMARY KEY,
  started_at INTEGER,
  finished_at INTEGER,
  trigger TEXT,
  stats TEXT,
  errors TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at INTEGER,
  actor TEXT,
  action TEXT,
  memory_id TEXT,
  detail TEXT
);
`

/**
 * Schema v2: `memories.pinned`.
 *
 * A pinned memory is exempt from every automatic tier transition and is
 * reported by the UI as manually promoted to L1 (design §7.3). The column is
 * added with a constant default, which is what lets `ALTER TABLE` fill existing
 * rows without a table rewrite on SQLite.
 */
const V2_DDL = `
ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
`

/**
 * Schema v3: `memories.summarized_at`.
 *
 * The semantic dream phase rewrites an over-long overview or a memory with full
 * text at most once per content version. The selection predicate compares this
 * column with `updated_at`, so a memory is summarized again only after its
 * content changed; the summary write itself does not touch `updated_at`, which
 * keeps the tier idle clock stable. Existing rows start empty, so they are
 * summarized on the first run of the new build.
 */
const V3_DDL = `
ALTER TABLE memories ADD COLUMN summarized_at INTEGER;
`

/**
 * Schema v4: bring rows written by the first project-index build up to the
 * current contract (R14a, R14b, R14d, T13 FTS body).
 *
 * Three data rewrites run in one migration:
 *
 * 1. every `memories.project_key` is collapsed to its canonical spelling, so
 *    rows written with a raw session cwd (`E:\Repo`) stay visible to the
 *    injector, which only compares normalized keys;
 * 2. every `project_index` row is redacted in place (a repository file may have
 *    carried a credential into `l0`/`l1`/`l2` before redaction existed), pinned
 *    and put back in tier 2, so mechanical dream maintenance cannot demote or
 *    forget a project pointer;
 * 3. its `search_text` is rebuilt from `l0`/`l1`/`l2`, so the body of an
 *    already-indexed file becomes searchable too.
 *
 * Every step is idempotent and runs on parameterized statements inside the
 * migration transaction; a row that is already normalized, redacted and pinned
 * is left byte-identical, so re-running the step changes nothing.
 */
function normalizeProjectKeysV4(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT DISTINCT project_key AS key FROM memories
        WHERE project_key IS NOT NULL AND trim(project_key) <> ''`,
    )
    .all()
  for (const row of rows) {
    if (typeof row.key !== 'string') continue
    let normalized: string
    try {
      normalized = normalizeProjectKey(row.key)
    } catch {
      // An unreadable key cannot be normalized; leave the row untouched rather
      // than failing the whole upgrade.
      continue
    }
    if (normalized === row.key) continue
    db.prepare('UPDATE memories SET project_key = ? WHERE project_key = ?').run(
      normalized,
      row.key,
    )
  }

  const projectRows = db
    .prepare(
      `SELECT id, l0, l1, l2, tags FROM memories
        WHERE kind = 'project_index'`,
    )
    .all()
  const rewrite = db.prepare(
    `UPDATE memories
        SET l0 = ?, l1 = ?, l2 = ?, tags = ?, search_text = ?,
            pinned = 1, tier = 2
      WHERE id = ?`,
  )
  for (const row of projectRows) {
    const l0 = redactSecrets(typeof row.l0 === 'string' ? row.l0 : '')
    const l1 = redactSecrets(typeof row.l1 === 'string' ? row.l1 : '')
    const l2 = typeof row.l2 === 'string' ? redactSecrets(row.l2) : null
    const tags = typeof row.tags === 'string' ? row.tags : '["project"]'
    let tagList: string[] = ['project']
    try {
      const parsed: unknown = JSON.parse(tags)
      if (Array.isArray(parsed)) {
        tagList = parsed.filter((tag): tag is string => typeof tag === 'string')
      }
    } catch {
      // Keep the default tag set.
    }
    rewrite.run(
      l0,
      l1 === '' ? 'Title: project file' : l1,
      l2,
      JSON.stringify(tagList),
      buildSearchText({ l0, l1, ...(l2 === null ? {} : { body: l2 }), tags: tagList }),
      row.id,
    )
  }
}

/** One migration step: a DDL block or a data migration run inside the transaction. */
type MigrationStep = string | ((db: DatabaseSync) => void)

/**
 * Schema v5: the final `vault_entries` shape (design §11.2/§11.3, T14).
 *
 * The vault ships with this migration: the AES-256-GCM ciphertext, its nonce and
 * tag live in SQLite, while the wrapped master key lives in `vault-key.json`.
 * `name` is the user-visible label, `uses`/`last_used_at` feed the vault list and
 * audit trail, and the plaintext secret never enters this table.
 *
 * Version 1 of the schema created a speculative `vault_entries(id, label, …)`
 * table before the vault existed. This step rebuilds it: the legacy table had no
 * writer (there was no master key to seal an entry with), but its rows are still
 * copied over so a hand-written or experimental database keeps its data. The
 * legacy shape is detected by its `label` column and the step is idempotent.
 */
const V5_DDL = `
CREATE TABLE IF NOT EXISTS vault_entries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  ciphertext BLOB NOT NULL,
  nonce BLOB NOT NULL,
  tag BLOB NOT NULL,
  created_at INTEGER,
  updated_at INTEGER,
  last_used_at INTEGER,
  uses INTEGER DEFAULT 0,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_vault_entries_name
  ON vault_entries(name);
`

/** Column names of an existing table; empty when the table does not exist. */
function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  )
}

/** Decode a tags column, tolerating malformed legacy values. */
function decodeTags(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : []
  } catch {
    return []
  }
}

/** Data migration of v5: bring any legacy `vault_entries` table to its final shape. */
function upgradeVaultEntriesV5(db: DatabaseSync): void {
  const columns = tableColumns(db, 'vault_entries')
  if (columns.length === 0 || columns.includes('name')) {
    db.exec(V5_DDL)
    return
  }

  const legacy = 'vault_entries_legacy_v1'
  db.exec(`ALTER TABLE vault_entries RENAME TO ${legacy}`)
  db.exec(V5_DDL)
  db.exec(`
INSERT INTO vault_entries
  (id, name, ciphertext, nonce, tag, created_at, updated_at, last_used_at, uses, meta)
SELECT id, COALESCE(label, ''), ciphertext, nonce, tag, created_at,
       COALESCE(rotated_at, created_at), NULL, 0, meta
  FROM ${legacy};
`)
  db.exec(`DROP TABLE ${legacy}`)
}

/**
 * Schema v6: vault entry metadata for automatic capture (design §11.5, T15).
 *
 * - `fingerprint`: keyed HMAC of the secret (never the secret), so the same
 *   credential detected twice reuses one entry and `vault_add`/auto-capture
 *   agree on identity. `NULL` for rows written before this build.
 * - `allowlist`: JSON array of hosts `vault_use` may target. A `NULL` or corrupt
 *   value is read as the empty list, which refuses every host.
 * - `auto`: `1` for entries captured automatically from a conversation, so the
 *   UI can present them for review and the audit trail can tell them apart.
 *
 * Every step is guarded by the current column set, so re-running the migration
 * (for example after an older build relabelled `meta.schema_version`) changes
 * nothing and keeps existing v5 rows.
 */
function upgradeVaultEntriesV6(db: DatabaseSync): void {
  const columns = tableColumns(db, 'vault_entries')
  if (columns.length === 0) {
    // A database labelled v5 without the table is inconsistent; create the final
    // shape rather than failing the upgrade (the same tolerance v5 offers).
    db.exec(V5_DDL)
  }
  const existing = new Set(tableColumns(db, 'vault_entries'))
  if (!existing.has('fingerprint')) {
    db.exec('ALTER TABLE vault_entries ADD COLUMN fingerprint TEXT')
  }
  if (!existing.has('allowlist')) {
    db.exec('ALTER TABLE vault_entries ADD COLUMN allowlist TEXT')
  }
  if (!existing.has('auto')) {
    db.exec('ALTER TABLE vault_entries ADD COLUMN auto INTEGER NOT NULL DEFAULT 0')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_vault_entries_fingerprint ON vault_entries(fingerprint)')
}

/**
 * Schema v7: physical pools (`active`/`cold`) and retrieval roles
 * (`core`/`project`/`thread`/`broad`).
 *
 * `tier` remains for one release as a read-only migration aid. Existing rows are
 * mapped once: project index pointers stay `broad`, pinned social memories
 * become `core`, active project memories become `project`, archived/cold rows
 * become `cold`, everything else is `broad`.
 */
function upgradePoolsAndRolesV7(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  )
  for (const [name, sql] of [
    ['pool', "ALTER TABLE memories ADD COLUMN pool TEXT NOT NULL DEFAULT 'active'"],
    ['role', "ALTER TABLE memories ADD COLUMN role TEXT NOT NULL DEFAULT 'broad'"],
    ['thread_key', 'ALTER TABLE memories ADD COLUMN thread_key TEXT'],
    ['source', 'ALTER TABLE memories ADD COLUMN source TEXT'],
    ['last_used_at', 'ALTER TABLE memories ADD COLUMN last_used_at INTEGER'],
    ['cold_since', 'ALTER TABLE memories ADD COLUMN cold_since INTEGER'],
  ] as const) {
    if (!columns.has(name)) db.exec(sql)
  }
  db.exec(`
    UPDATE memories
       SET role = CASE
         WHEN kind = 'project_index' THEN 'broad'
         WHEN kind = 'thread_digest' THEN 'thread'
         WHEN pinned = 1 THEN 'core'
         WHEN scope = 'project' AND status = 'active' AND tier <> 3 THEN 'project'
         ELSE 'broad'
       END;
  `)
  db.exec(`
    UPDATE memories
       SET pool = CASE
         WHEN status = 'archived' OR tier = 3 THEN 'cold'
         ELSE 'active'
       END,
       cold_since = CASE
         WHEN status = 'archived' OR tier = 3 THEN updated_at
         ELSE NULL
       END;
  `)
  db.exec(`
    UPDATE memories
       SET last_used_at = (
         SELECT MAX(h.at) FROM memory_hits h
          WHERE h.memory_id = memories.id AND h.kind IN ('tool', 'manual')
       )
     WHERE last_used_at IS NULL;
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_mem_pool_role
      ON memories(pool, role, status);
    CREATE INDEX IF NOT EXISTS idx_mem_thread
      ON memories(thread_key, status);
  `)
}

/**
 * v8: take the auto-injected project role away from project index rows.
 *
 * v7 assigned `project` to every active project-scope row, which included the
 * per-file rows the scanner writes. The project role is injected on every turn,
 * so those rows competed with real project memories for the same budget. The
 * rows stay in the store and stay searchable; only their role changes.
 */
function upgradeProjectIndexRoleV8(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  )
  if (!columns.has('role')) return
  db.exec(`
    UPDATE memories
       SET role = 'broad'
     WHERE kind = 'project_index' AND role = 'project';
  `)
}

/**
 * v9: give pin its own mode and expiry.
 *
 * This migration is structural only. It must NOT rewrite `role = 'core'` rows:
 * v7's `WHEN pinned = 1 THEN 'core'` means every user pin in a database
 * upgraded from <= v6 carries `core`, so any predicate here would archive the
 * user's own pins. The constitution rows on this machine are cleaned once, by
 * id, as a rollout step (spec §6.3) — not by a rule that ships to other
 * databases.
 *
 * Index rows (`kind = 'project_index'`) are pinned as a dream exemption, not as
 * core semantics: every statement that touches `pinned` must exclude that kind,
 * or the per-file index floods the injection budget. Thread digests are excluded
 * for the mirror reason: their role is `thread`, the lifecycle pass skips them,
 * so a digest promoted here would sit in core with no automatic way out.
 */
/** Drops the invariant guards; used by migrations and by `migrate` itself. */
const SQL_DROP_INVARIANT_GUARDS = `
  DROP TRIGGER IF EXISTS memories_lifecycle_guard_insert;
  DROP TRIGGER IF EXISTS memories_lifecycle_guard_update;
  DROP TRIGGER IF EXISTS memories_scope_guard_insert;
  DROP TRIGGER IF EXISTS memories_scope_guard_update;
`

/**
 * Creates the invariant guards.
 *
 * I1: an active row lives in exactly one pool, and `pool` and `tier` must agree —
 * two columns, one fact. Writing them separately produced rows in (cold,2) and
 * (active,3), which no search predicate matches.
 *
 * I2: `scope='project'` requires a project key and every other scope forbids one.
 */
/** FTS5 table shape shared by migrations and runtime rebuilds. */
export const SQL_CREATE_FTS_TABLE = `
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    search_text,
    content='memories',
    content_rowid='rowid',
    tokenize='unicode61'
  );
`

/**
 * Recreates the full-text index only over knowledge rows.
 *
 * `project_index` rows are file pointers: 60% of the table and 82% of the indexed
 * characters, which is why an unrelated query matched 16 of them. They stay in
 * `memories` (their `l2` is the only copy of files already deleted from disk) but
 * they must not be searchable.
 */
export const SQL_CREATE_FTS_TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories
  WHEN NEW.kind <> 'project_index' BEGIN
    INSERT INTO memories_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;

  CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories
  WHEN old.kind <> 'project_index' BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, search_text)
      VALUES ('delete', old.rowid, old.search_text);
  END;

  CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF search_text ON memories
  BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, search_text)
      SELECT 'delete', old.rowid, old.search_text WHERE old.kind <> 'project_index';
    INSERT INTO memories_fts(rowid, search_text)
      SELECT new.rowid, new.search_text WHERE new.kind <> 'project_index';
  END;
`

/** Drops the full-text triggers, needed before the index table is replaced. */
export const SQL_DROP_FTS_TRIGGERS = `
  DROP TRIGGER IF EXISTS memories_ai;
  DROP TRIGGER IF EXISTS memories_ad;
  DROP TRIGGER IF EXISTS memories_au;
`
const SQL_CREATE_INVARIANT_GUARDS = `
  CREATE TRIGGER IF NOT EXISTS memories_lifecycle_guard_insert
  AFTER INSERT ON memories
  WHEN NEW.status = 'active'
   AND NOT ((NEW.pool = 'active' AND NEW.tier IN (1, 2))
         OR (NEW.pool = 'cold' AND NEW.tier = 3))
  BEGIN
    SELECT RAISE(ABORT, 'lifecycle invariant: active rows must be (active,1|2) or (cold,3)');
  END;

  CREATE TRIGGER IF NOT EXISTS memories_lifecycle_guard_update
  AFTER UPDATE OF pool, tier, status ON memories
  WHEN NEW.status = 'active'
   AND NOT ((NEW.pool = 'active' AND NEW.tier IN (1, 2))
         OR (NEW.pool = 'cold' AND NEW.tier = 3))
  BEGIN
    SELECT RAISE(ABORT, 'lifecycle invariant: active rows must be (active,1|2) or (cold,3)');
  END;

  CREATE TRIGGER IF NOT EXISTS memories_scope_guard_insert
  AFTER INSERT ON memories
  WHEN NEW.scope = 'project' AND (NEW.project_key IS NULL OR NEW.project_key = '')
  BEGIN
    SELECT RAISE(ABORT, 'scope invariant: project scope requires a project key, other scopes forbid it');
  END;

  CREATE TRIGGER IF NOT EXISTS memories_scope_guard_update
  AFTER UPDATE OF scope, project_key ON memories
  WHEN NEW.scope = 'project' AND (NEW.project_key IS NULL OR NEW.project_key = '')
  BEGIN
    SELECT RAISE(ABORT, 'scope invariant: project scope requires a project key, other scopes forbid it');
  END;
`

/**
 * v10: make the lifecycle invariants structural, and separate file pointers from
 * knowledge in the full-text index.
 *
 * Two rows sets were unreachable through every tool because `pool` and `tier` were
 * written one at a time: `(cold, 2)` from revive and `(active, 3)` from the cold
 * pass. Every search predicate requires the pair in agreement, so those rows fell
 * into a state neither pool could return. The repair below normalises them, and the
 * triggers make the state impossible to re-create from any code path.
 *
 * `visibility` becomes the column that decides retrieval. `scope` records only the
 * environment a memory was learned in (its origin) and stops acting as visibility —
 * conflating the two is what pinned 94 rows of build-host knowledge to a single
 * repository.
 *
 * The full-text index stops indexing `project_index` rows. They are file pointers
 * whose `l2` holds a copy of the source text; they are 60% of the table and 82% of
 * the indexed characters, which is why an unrelated query still matched 16 rows.
 * Their archive copies are the only remaining copy of files already deleted from
 * disk, so nothing here removes them.
 *
 * @param db Open database.
 */
/**
 * v11: rebuild the full-text index so it holds knowledge rows only.
 *
 * v10 attempted `INSERT INTO memories_fts(memories_fts) VALUES('delete-all')`, which does
 * not clear an external-content FTS5 table — that command is interpreted against the
 * content table, so the index kept every row and 1154 file pointers stayed searchable.
 * Recreating the table is the only reliable reset, and this step exists because a v10
 * database may already be deployed.
 *
 * @param db Open database.
 */
/**
 * v12: restore the two columns a mistaken edit removed.
 *
 * An earlier build of this version dropped `visibility` and `relevance_calibration` on
 * the strength of a memory the extractor had fabricated from a question, not from an
 * owner decision. They are back. Whether they should exist at all is an open question
 * for the retrieval change that would read them — but that is the owner's call, not a
 * migration's.
 *
 * Idempotent: the columns are added only when absent, so a database that never ran the
 * dropping build passes through unchanged.
 *
 * @param db Open database.
 */
/**
 * v13: restore `visibility` and `relevance_calibration` on databases that ran the
 * dropping build of v12.
 *
 * v12 itself is idempotent and restores, but a database where the dropping build
 * already recorded version 12 will never re-run v12 — which is exactly the production
 * case. This step performs the same idempotent restore for those databases.
 *
 * @param db Open database.
 */
/**
 * v14: make `visibility` mean what retrieval will use, and retire the calibration table.
 *
 * `role='broad'` means "cross-project", so a broad row whose visibility stayed `project`
 * lost even the cross-scope channel. Measured: 534 semantic rows.
 *
 * File pointers are excluded. They are also `role='broad'`, but that role is written by
 * the project scanner (deliberately, per v0.2.1), not derived by the v7 backfill — and
 * they never travelled on the crossScope channel anyway, since the injection path filters
 * the kind out. Sweeping them (1160 rows) gave inert rows a cross-project meaning the
 * scanner then contradicted on its next run, because it recreates them as
 * `role='broad'` + `visibility='project'`.
 *
 * `relevance_calibration` is dropped for the reason recorded in the v0.5.0 design: the
 * relevance floor is now a coverage anchor OR a deliberately conservative constant
 * cosine floor, so a per-signature calibrated table is unnecessary — and its absence
 * removes the "signature changed but nobody recalibrated" failure mode.
 *
 * @param db Open database.
 */
/**
 * v15: undo the visibility change v14 applied to file pointers.
 *
 * v14 ran before its own kind filter existed and swept 1160 `project_index` rows into
 * `visibility='shared'`. The change was inert for retrieval (crossScope excludes the
 * kind), but it gave those rows a cross-project meaning, and the scanner recreates them
 * as `broad`+`project` on every run — so the database would have carried both spellings
 * indefinitely. This restores the pointers and leaves the real knowledge in `shared`.
 *
 * @param db Open database.
 */
function upgradePointerVisibilityV15(db: DatabaseSync): void {
  db.exec(`
    UPDATE memories SET visibility = 'project'
     WHERE kind IN ('project_index', 'thread_digest') AND visibility <> 'project';
  `)
}
function upgradeVisibilityV14(db: DatabaseSync): void {
  // File pointers are excluded on purpose. They are also `role='broad'`, but their
  // visibility is inert — retrieval filters the kind out entirely — and sweeping them
  // (1160 rows) gives them a cross-project meaning nobody asked for, which the next
  // consumer to trust `visibility` would inherit. The scanner also re-creates them as
  // `broad`+`project` on every run, so including them made "broad implies shared" a
  // rule that the code violates by design.
  db.exec(`
    UPDATE memories SET visibility = 'shared'
     WHERE role = 'broad' AND visibility = 'project'
       AND kind NOT IN ('project_index', 'thread_digest');
  `)
  db.exec('DROP TABLE IF EXISTS relevance_calibration')
}
function upgradeRestoreAfterDropV13(db: DatabaseSync): void {
  upgradeRestoreHalfBuiltV12(db)
}
function upgradeRestoreHalfBuiltV12(db: DatabaseSync): void {
  const columns = new Set(tableColumns(db, 'memories'))
  if (!columns.has('visibility')) {
    db.exec("ALTER TABLE memories ADD COLUMN visibility TEXT NOT NULL DEFAULT 'project'")
    db.exec(`
      UPDATE memories SET visibility = CASE scope
        WHEN 'global' THEN 'global'
        WHEN 'user' THEN 'shared'
        ELSE 'project'
      END;
    `)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS relevance_calibration (
      embedding_signature TEXT PRIMARY KEY,
      cosine_floor REAL NOT NULL,
      sample_size INTEGER NOT NULL,
      calibrated_at INTEGER NOT NULL
    );
  `)
}
function upgradeFtsKnowledgeOnlyV11(db: DatabaseSync): void {
  db.exec(SQL_DROP_FTS_TRIGGERS)
  db.exec(`
    DROP TABLE IF EXISTS memories_fts;
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      search_text,
      content='memories',
      content_rowid='rowid',
      tokenize='unicode61'
    );
    INSERT INTO memories_fts(rowid, search_text)
    SELECT rowid, search_text FROM memories WHERE kind <> 'project_index';
  `)
}
function upgradeInvariantsV10(db: DatabaseSync): void {

  // Repair both exclusive dead states before the guards exist.
  db.exec(`UPDATE memories SET tier = 3
              WHERE status = 'active' AND pool = 'cold' AND tier <> 3;`)
  db.exec(`UPDATE memories SET pool = 'cold',
                              cold_since = COALESCE(cold_since, updated_at)
            WHERE status = 'active' AND pool = 'active' AND tier = 3;`)

  // The guards are (re)created once by migrate, after every step has run, so a
  // migration never has to reason about whether its own guards exist yet.
  db.exec(SQL_DROP_INVARIANT_GUARDS)


  // `delete-all` does not clear an external-content FTS5 table (it is interpreted
  // against the content table), so the index is recreated instead. The FTS triggers
  // are dropped first because they reference the table being replaced.
  db.exec(`
    DROP TRIGGER IF EXISTS memories_ai;
    DROP TRIGGER IF EXISTS memories_ad;
    DROP TRIGGER IF EXISTS memories_au;
    DROP TABLE IF EXISTS memories_fts;
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      search_text,
      content='memories',
      content_rowid='rowid',
      tokenize='unicode61'
    );
    INSERT INTO memories_fts(rowid, search_text)
    SELECT rowid, search_text FROM memories WHERE kind <> 'project_index';
  `)
  db.exec(SQL_CREATE_FTS_TRIGGERS)


}

function upgradeCoreSemanticsV9(db: DatabaseSync): void {
  const columns = new Set(tableColumns(db, 'memories'))
  for (const [name, sql] of [
    ['pin_mode', 'ALTER TABLE memories ADD COLUMN pin_mode TEXT'],
    ['core_until', 'ALTER TABLE memories ADD COLUMN core_until INTEGER'],
  ] as const) {
    if (!columns.has(name)) db.exec(sql)
  }
  db.exec(`
    UPDATE memories SET pin_mode = 'decaying'
     WHERE pinned = 1 AND kind <> 'project_index' AND kind <> 'thread_digest'
       AND pin_mode IS NULL;
  `)
  db.exec(`
    UPDATE memories SET role = 'core'
     WHERE pinned = 1 AND role <> 'core' AND kind <> 'project_index'
       AND kind <> 'thread_digest';
  `)
}


/**
 * v16: record who is speaking for each row.
 *
 * `basis` answers "whose words does this rest on": `user` for something the owner said,
 * `assistant` for something the model produced, `manual` for a row written by an explicit tool
 * call. NULL means the evidence is gone or was never recorded — every pre-v16 row.
 *
 * It is a column rather than a provenance key because the injection gate will filter on it, and a
 * predicate over `json_extract` cannot use an index.
 */
function upgradeBasisV16(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name?: unknown }>).map((row) =>
      String(row.name ?? ''),
    ),
  )
  if (!columns.has('basis')) db.exec('ALTER TABLE memories ADD COLUMN basis TEXT')
}


/**
 * v17: remember which turns have already been extracted.
 *
 * A turn is identified by the last user message in it, which is the boundary the collector uses.
 * Without this, every turn-stopping re-reads the same user message, and because the assistant tail
 * keeps growing the message set keeps growing too — measured on a live session, one turn was
 * extracted four times over 32 minutes and produced five rows.
 *
 * `session_watermarks` is the fast path (skip the extraction call entirely); `extracted_turns` is
 * the authority, committed in the same transaction as the rows it describes. A turn is only
 * recorded after its writes commit, so a failed extraction is retried rather than lost.
 */
function upgradeExtractedTurnsV17(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS extracted_turns (
      turn_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      committed_at INTEGER NOT NULL
    );
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_watermarks (
      session_id TEXT PRIMARY KEY,
      last_user_message_id TEXT NOT NULL,
      committed_at INTEGER NOT NULL
    );
  `)
}

/**
 * v18: keep file pointers out of FTS and index raw evidence for semantic rows.
 *
 * `project_index.l2` may be the only remaining copy of a deleted file, so the row
 * and its full text are preserved byte-for-byte. Only its derived `search_text`
 * is cleared. Ordinary semantic rows index `l0 + l1 + l2 + tags`, making the
 * immutable evidence searchable without injecting it into every turn.
 */
function upgradeFtsBoundaryV18(db: DatabaseSync): void {
  db.exec(SQL_DROP_FTS_TRIGGERS)
  const rows = db.prepare('SELECT id, kind, l0, l1, l2, tags FROM memories').all()
  const update = db.prepare('UPDATE memories SET search_text = ? WHERE id = ?')
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : ''
    const l0 = typeof row.l0 === 'string' ? row.l0 : ''
    const l1 = typeof row.l1 === 'string' ? row.l1 : ''
    const tags = decodeTags(row.tags)
    const searchText =
      row.kind === 'project_index'
        ? ''
        : buildSearchText({
            l0,
            l1,
            ...(typeof row.l2 === 'string' ? { body: row.l2 } : {}),
            tags,
          })
    update.run(searchText, id)
  }
  db.exec('DROP TABLE IF EXISTS memories_fts')
  db.exec(SQL_CREATE_FTS_TABLE)
  db.exec(`
    INSERT INTO memories_fts(rowid, search_text)
    SELECT rowid, search_text FROM memories WHERE kind <> 'project_index';
  `)
}

/**
 * v19: vault ready-write columns (v0.8.1, design §8).
 *
 * Existing rows default to `seal_kind='mk'`; `epk` and `command_allowlist` stay
 * NULL until a write-key sealed entry or a user grant is written. The ALTERs
 * are guarded by `tableColumns`, so a partially migrated database can resume.
 */
function upgradeVaultReadyWriteV19(db: DatabaseSync): void {
  if (tableColumns(db, 'vault_entries').length === 0) {
    // A database labelled v18 without the table is inconsistent; create the
    // final shape rather than failing the upgrade.
    db.exec(V5_DDL)
  }
  const columns = new Set(tableColumns(db, 'vault_entries'))
  if (!columns.has('seal_kind')) {
    db.exec("ALTER TABLE vault_entries ADD COLUMN seal_kind TEXT NOT NULL DEFAULT 'mk'")
  }
  if (!columns.has('epk')) {
    db.exec('ALTER TABLE vault_entries ADD COLUMN epk BLOB')
  }
  if (!columns.has('command_allowlist')) {
    db.exec('ALTER TABLE vault_entries ADD COLUMN command_allowlist TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_vault_entries_seal ON vault_entries(seal_kind)')
}

const MIGRATIONS: Readonly<Record<number, MigrationStep>> = {
  1: V1_DDL,
  2: V2_DDL,
  3: V3_DDL,
  4: normalizeProjectKeysV4,
  5: upgradeVaultEntriesV5,
  6: upgradeVaultEntriesV6,
  7: upgradePoolsAndRolesV7,
  8: upgradeProjectIndexRoleV8,
  9: upgradeCoreSemanticsV9,
  10: upgradeInvariantsV10,
  11: upgradeFtsKnowledgeOnlyV11,
  12: upgradeRestoreHalfBuiltV12,
  13: upgradeRestoreAfterDropV13,
  14: upgradeVisibilityV14,
  15: upgradePointerVisibilityV15,
  16: upgradeBasisV16,
  17: upgradeExtractedTurnsV17,
  18: upgradeFtsBoundaryV18,
  19: upgradeVaultReadyWriteV19,
}

function readSchemaVersion(db: DatabaseSync): number {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: unknown } | undefined
  if (row === undefined) return 0
  const version = Number.parseInt(String(row.value), 10)
  return Number.isNaN(version) ? 0 : version
}

/**
 * Bring the database schema up to `to`, applying every pending migration in a
 * single transaction. Calling it on an already-current database is a no-op, so
 * opening the store repeatedly is safe (design §6).
 *
 * The version is read only after `BEGIN IMMEDIATE` acquires the write lock, and
 * the newer-than-supported check runs under that same lock. Two concurrent opens
 * therefore cannot both decide to migrate, and an older build cannot write its
 * version over one a newer build already committed.
 *
 * @param db Open database connection, normally from `openDb`.
 * @param to Target schema version; defaults to the version this build ships.
 * @throws {Error} when the database is newer than this build or a migration is missing.
 */
export function migrate(db: DatabaseSync, to: number = SCHEMA_VERSION): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = readSchemaVersion(db)
    if (current > to) {
      throw new Error(`database schema version ${current} is newer than supported version ${to}`)
    }
    if (current < to) {
      // The guard triggers are dropped only while a migration actually runs, and
      // rebuilt afterwards. A migration legitimately passes through states the guards
      // forbid — a v4 rewrite renames a project key before every row agrees — and
      // re-running an older step on an already-current database would otherwise
      // deadlock against the guards it installed itself. The guards constrain the
      // application, not the schema surgery that establishes them.
      db.exec(SQL_DROP_INVARIANT_GUARDS)
      db.exec(SQL_DROP_FTS_TRIGGERS)
      for (let version = current + 1; version <= to; version += 1) {
        const step = MIGRATIONS[version]
        if (step === undefined) throw new Error(`missing migration for schema version ${version}`)
        if (typeof step === 'string') db.exec(step)
        else step(db)
      }
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(to))
      if (to >= 10) {
        db.exec(SQL_CREATE_INVARIANT_GUARDS)
        db.exec(SQL_CREATE_FTS_TRIGGERS)
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
