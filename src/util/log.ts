/**
 * Rolling runtime log for the plugin.
 *
 * The DSH host log is a process-wide stream that a debug report cannot address
 * per plugin, and the plugin's own diagnostics (extraction, dream, injection,
 * vault) otherwise disappear once the console scrolls. This logger keeps seven
 * days of JSON-lines files under `<dataDir>/logs`:
 *
 * - one file per local calendar day (`dmp-YYYY-MM-DD.log`);
 * - each line `{ time, level, msg, ...fields }`, redacted before writing;
 * - files older than the retention window are removed on the first write of a
 *   new day and on startup;
 * - every failure is swallowed: logging must never break a memory turn.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { redactSecrets } from './redact.ts'

/** Log levels in ascending severity. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** A logger instance bound to one directory. */
export interface RuntimeLogger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
  /** Path of today's file, for a health/debug surface; `undefined` when unavailable. */
  currentFile(): string | undefined
  /** Remove files older than the retention window now. */
  prune(): void
}

export interface RuntimeLoggerOptions {
  /** Directory that holds the daily files. */
  dir: string
  /** Days to keep; defaults to 7. */
  retentionDays?: number
  /** Clock override for tests. */
  now?: () => number
}

const DEFAULT_RETENTION_DAYS = 7
const FILE_PREFIX = 'dmp-'
const FILE_SUFFIX = '.log'
const MAX_FIELD_CHARS = 2000

function dayStamp(ms: number): string {
  const date = new Date(ms)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function fieldsOf(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  if (fields === undefined) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue
    let safe: unknown = value
    try {
      if (value instanceof Error) safe = { name: value.name, message: value.message }
      else if (typeof value === 'string') safe = value
      else safe = JSON.parse(JSON.stringify(value))
    } catch {
      safe = String(value)
    }
    if (typeof safe === 'string' && safe.length > MAX_FIELD_CHARS) safe = `${safe.slice(0, MAX_FIELD_CHARS)}…`
    out[key] = safe
  }
  return out
}

/**
 * Create a rolling logger. A directory that cannot be created yields a no-op
 * logger rather than an error, because a read-only data dir must not disable
 * memory injection.
 */
export function createRuntimeLogger(options: RuntimeLoggerOptions): RuntimeLogger {
  const dir = options.dir
  const retentionDays = Number.isFinite(options.retentionDays)
    ? Math.max(1, Math.floor(options.retentionDays ?? DEFAULT_RETENTION_DAYS))
    : DEFAULT_RETENTION_DAYS
  const now = options.now ?? Date.now
  let available = true
  let lastPruneDay: string | undefined

  function ensureDir(): boolean {
    if (!available) return false
    try {
      mkdirSync(dir, { recursive: true })
      return true
    } catch {
      available = false
      return false
    }
  }

  function prune(): void {
    if (!ensureDir()) return
    const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000
    try {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue
        const path = join(dir, name)
        try {
          if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true })
        } catch {
          // A racing delete is fine; a permission failure must not break logging.
        }
      }
    } catch {
      // Listing failed; keep logging anyway.
    }
  }

  function write(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (!ensureDir()) return
    const at = now()
    const day = dayStamp(at)
    if (lastPruneDay !== day) {
      lastPruneDay = day
      prune()
    }
    let line: string
    try {
      line = redactSecrets(
        JSON.stringify({
          time: new Date(at).toISOString(),
          level,
          msg: String(message).slice(0, MAX_FIELD_CHARS),
          ...fieldsOf(fields),
        }),
      )
    } catch {
      return
    }
    try {
      appendFileSync(join(dir, `${FILE_PREFIX}${day}${FILE_SUFFIX}`), `${line}\n`, 'utf8')
    } catch {
      // Never let a full disk break a turn.
    }
  }

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    currentFile: () => (ensureDir() ? join(dir, `${FILE_PREFIX}${dayStamp(now())}${FILE_SUFFIX}`) : undefined),
    prune,
  }
}
