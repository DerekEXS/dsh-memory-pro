import type { DatabaseSync } from 'node:sqlite'

/** Schema version this build creates and expects. */
export const SCHEMA_VERSION = 3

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

const MIGRATIONS: Readonly<Record<number, string>> = {
  1: V1_DDL,
  2: V2_DDL,
  3: V3_DDL,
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
      for (let version = current + 1; version <= to; version += 1) {
        const ddl = MIGRATIONS[version]
        if (ddl === undefined) throw new Error(`missing migration for schema version ${version}`)
        db.exec(ddl)
      }
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(to))
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
