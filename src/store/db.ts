import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrate } from './migrations.ts'

/** File name of the SQLite database inside the data directory. */
export const DB_FILE_NAME = 'memory.db'

/** Directory name appended to `<DSH_HOME>` when no data directory is configured. */
export const DEFAULT_MEMORY_DIR = 'memory-pro'

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Resolve the configured data directory. An empty value falls back to
 * `<DSH_HOME>/memory-pro` (design §5.3); `DSH_HOME` comes from the environment
 * and otherwise defaults to `~/.dsh`.
 *
 * @param configured Configured directory, possibly empty.
 * @returns An absolute directory path.
 */
export function resolveDataDir(configured: string): string {
  const trimmed = configured.trim()
  if (trimmed !== '') return resolve(expandHome(trimmed))
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(resolve(home), DEFAULT_MEMORY_DIR)
}

/**
 * Open (creating if needed) the memory database in `dataDir`, enable WAL and a
 * busy timeout for cross-process access, then run pending migrations.
 *
 * @param dataDir Directory that holds `memory.db`; created recursively.
 * @returns The opened database; the caller owns closing it.
 * @throws {Error} when the directory or SQLite setup fails, after closing the handle.
 */
export function openDb(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true })
  const db = new DatabaseSync(join(dataDir, DB_FILE_NAME))
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    migrate(db)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}
