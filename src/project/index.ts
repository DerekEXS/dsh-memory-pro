/**
 * Incremental project knowledge index (design §6, §10, §19.1-7, T13).
 *
 * `project_index` memories are pointers, not copies: one row per indexed file
 * with `l0 = "path — title"`, a short structural overview in `l1` and the first
 * two thousand characters of the body in `l2`. The agent is expected to `read`
 * the real file for detail, so the row never has to stay byte-identical to it.
 *
 * A refresh is an incremental diff against the stored provenance hashes:
 *
 * - a file whose `path` is known and whose `sha256` is unchanged is `unchanged`
 *   and is not rewritten (its `updated_at`, hit counters and tier stay put);
 * - a changed file updates only the index text and provenance of its existing
 *   row, so the memory identity — and any evidence attached to it — survives;
 * - a new file becomes one `saveMemory` insert without a vector (a project
 *   pointer is not a semantic memory and must never pollute vector search);
 * - a file that disappeared is archived, never deleted, which keeps the row
 *   recoverable and the audit trail readable.
 *
 * Rows are pointers the agent must not lose to maintenance, so they are written
 * `pinned = 1` (and refreshed back to it): the mechanical dream phase never
 * demotes or forgets a pinned memory (R14b). A truncated scan (`maxFiles`) only
 * saw part of the tree, and an incomplete scan (an unreadable root, directory or
 * file) could not see all of it either, so neither one archives the rows it did
 * not see: unseen is not the same as deleted. A path with more than one row
 * keeps the newest and archives the rest, and a row whose provenance cannot be
 * decoded is reported instead of guessed at.
 *
 * Repository text is untrusted, so `l0`/`l1`/`l2` pass through the secret
 * scanner before storage (R14d): a `credentials.json` or `secrets.yaml` inside
 * the tree never lands verbatim, and the FTS source is built from the redacted
 * text. The body is part of `search_text` for index rows, so a word that only
 * appears in the file body is still findable.
 *
 * Writes are applied in batches of `batchSize` actions, one `BEGIN IMMEDIATE`
 * transaction each, so a failing statement rolls its batch back instead of
 * leaving half a refresh on disk. `refreshProjects` fans that out over every
 * registered root, isolating a root's failure into `errors`.
 *
 * The `project_roots` registry lives in `meta` as a JSON array and is capped at
 * {@link MAX_PROJECT_ROOTS}: one DSH profile can be used from any number of
 * repositories, and an unbounded list would make every dream run rescan the
 * user's whole history.
 */
import type { DatabaseSync } from 'node:sqlite'
import { archiveMemory, buildSearchText, saveMemory, type SaveMemoryInput } from '../store/memories.ts'
import { normalizeProjectKey } from '../util/project-key.ts'
import { redactSecrets } from '../util/redact.ts'
import { nowMs } from '../util/time.ts'
import type { ProjectFile, ScanResult } from './scan.ts'
import { scanProject } from './scan.ts'

/** Kind of a project index memory (design §6). */
export const PROJECT_INDEX_KIND = 'project_index'

/** `meta` key of the JSON root registry. */
export const PROJECT_ROOTS_KEY = 'project_roots'

/** Most roots the registry keeps; older ones are evicted first. */
export const MAX_PROJECT_ROOTS = 20

/** Default actions per index transaction. */
const DEFAULT_BATCH_SIZE = 50

/** Characters of the project body stored in `l2`. */
const MAX_BODY_CHARS = 2000

/** Characters of the generated structural overview stored in `l1`. */
const MAX_SUMMARY_CHARS = 800

/** Characters of the one-line title shown in `l0`. */
const MAX_TITLE_CHARS = 80

/** Headings or symbols listed in one overview. */
const MAX_SUMMARY_ITEMS = 20

/** Routes listed in one overview. */
const MAX_SUMMARY_ROUTES = 10

/** Extensions whose `#` lines are Markdown headings rather than comments. */
const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'txt'])

/** Extensions whose exported symbols and routes are summarized. */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'cpp',
  'h',
  'hpp',
  'vue',
  'svelte',
])

/** One project sync report. */
export interface ProjectSyncStats {
  /** Normalized project key the rows belong to. */
  projectKey: string
  /** New rows inserted. */
  added: number
  /** Existing rows whose content hash changed. */
  updated: number
  /** Rows archived because their file disappeared (or was a duplicate). */
  removed: number
  /** Rows whose hash matched and were left untouched. */
  unchanged: number
  /** Candidate counts the scan rejected. */
  skipped: ScanResult['skipped']
  /** Whether the scan capped the files before syncing. */
  truncated: boolean
  /** Whether the scan could not see the whole tree (unreadable path or file). */
  incomplete: boolean
  /** Non-fatal findings: skipped unreadable rows, archived duplicates, suppressed removals. */
  warnings: string[]
}

/** Everything one incremental sync needs. */
export interface SyncProjectIndexInput {
  /** Normalized project key (`projectKeyOf(root)`). */
  projectKey: string
  /** Root the files were scanned from; informational for the index. */
  root: string
  /** Files accepted by the scan, sorted by path. */
  files: readonly ProjectFile[]
  /** Scan rejection counts, carried into the report. */
  skipped: ScanResult['skipped']
  /** Whether the scan truncated the file list. */
  truncated: boolean
  /**
   * Whether the scan was incomplete: an unreadable root/directory/file means
   * the walk did not see the whole tree. Missing rows are then not evidence of
   * deletion, so archival is suppressed exactly like a truncated scan.
   */
  incomplete?: boolean
  /** Candidates the scan could not inspect; reported in the sync warnings. */
  unreadable?: number
  /** Event time written to `updated_at`; defaults to now. */
  now?: number
  /** Actions per transaction; defaults to {@link DEFAULT_BATCH_SIZE}. */
  batchSize?: number
}

/** Resolution limits of one refresh, from the `project` configuration group. */
export interface ProjectRefreshConfig {
  maxFiles: number
  maxFileBytes: number
  gitignore: boolean
  /** Directory names never walked; defaults to the scanner's own list. */
  ignoreDirs?: readonly string[]
  /** Actions per index transaction; defaults to {@link DEFAULT_BATCH_SIZE}. */
  batchSize?: number
}

/** Everything one multi-root refresh needs. */
export interface RefreshProjectsOptions {
  /** Roots to refresh; duplicates are collapsed. */
  roots: readonly string[]
  /** Scanner, injected so a test can fail one root deterministically. */
  scan: typeof scanProject
  /** Scan and batch limits. */
  config: ProjectRefreshConfig
  /** Event time written to `updated_at`; defaults to now. */
  now?: number
  /** Cancellation; an aborted refresh stops before the next root. */
  signal?: AbortSignal
}

/** Report of one multi-root refresh. */
export interface RefreshProjectsResult {
  /** Rows added or updated across every root. */
  indexed: number
  /** One credential-free line per root that failed. */
  errors: string[]
  /** Non-fatal findings aggregated from every root's sync. */
  warnings: string[]
}

/** One planned write of a sync batch. */
type SyncAction =
  | { type: 'insert'; file: ProjectFile }
  | { type: 'update'; id: string; file: ProjectFile }
  | { type: 'archive'; id: string }

/** One active stored index row, as the diff needs it. */
interface ExistingIndexRow {
  id: string
  /** Source path from provenance, or `undefined` when unreadable. */
  path: string | undefined
  /** Stored content hash, or `undefined` when unreadable. */
  hash: string | undefined
  /** Last write time, used to pick the newest row of a duplicated path. */
  updatedAt: number
}

/**
 * Normalize a project root into the key stored in `project_key`.
 *
 * Thin named wrapper around the shared {@link normalizeProjectKey} (R14a): every
 * component that derives or compares a project key goes through the same
 * function, so a stored row, the session cwd and a `/memory project` argument
 * always address the same project.
 *
 * @param root Project root in native or slash form.
 * @returns The normalized key.
 */
export function projectKeyOf(root: string): string {
  return normalizeProjectKey(root)
}

/** Short, credential-free rendering of an unexpected error. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** File extension of a posix path, lowercased, without the dot. */
function extensionOf(path: string): string {
  const name = path.split('/').at(-1) ?? path
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** Hard-truncate text without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

/** Strip comment markers and trailing comment closers from one source line. */
function cleanLine(line: string): string {
  return line
    .trim()
    .replace(/^(\/\/+|#+|\*+|\/\*+)\s*/, '')
    .replace(/\*\/\s*$/, '')
    .trim()
}

/** Whether a line is punctuation only (a brace, a fence, an empty literal). */
function isNoiseLine(line: string): boolean {
  return /^[{}[\]()<>|=+*_~`'"\-,;:./\\]+$/.test(line.trim())
}

/**
 * Extract the title shown after the path in `l0`.
 *
 * Markdown files use their first heading; everything else uses the first
 * meaningful source line, stripped of comment markers. An unreadable or empty
 * file falls back to its basename, so `l0` is never `"path — "`.
 *
 * @param file Accepted project file.
 * @returns A one-line title of at most {@link MAX_TITLE_CHARS} characters.
 */
function titleOf(file: ProjectFile): string {
  const ext = extensionOf(file.path)
  const markdown = MARKDOWN_EXTENSIONS.has(ext)
  for (const raw of file.text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#!/')) continue
    if (line === '---' || line === '```') continue
    if (markdown) {
      const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)
      if (heading !== null) return truncate(heading[1].trim(), MAX_TITLE_CHARS)
      continue
    }
    const cleaned = cleanLine(line)
    if (cleaned === '' || isNoiseLine(cleaned)) continue
    return truncate(cleaned, MAX_TITLE_CHARS)
  }
  const name = file.path.split('/').at(-1) ?? file.path
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  return truncate(stem === '' ? name : stem, MAX_TITLE_CHARS)
}

/**
 * Build the structured overview stored in `l1`.
 *
 * Markdown contributes up to {@link MAX_SUMMARY_ITEMS} headings; code files
 * contribute exported symbols and declared routes. The whole overview is capped
 * at {@link MAX_SUMMARY_CHARS}; a file with no structure still gets its title.
 *
 * @param file Accepted project file.
 * @param title Title of the file, already extracted.
 * @returns A newline-separated overview.
 */
function overviewOf(file: ProjectFile, title: string): string {
  const ext = extensionOf(file.path)
  const markdown = MARKDOWN_EXTENSIONS.has(ext)
  const code = CODE_EXTENSIONS.has(ext)
  const headings: string[] = []
  const symbols: string[] = []
  const routes: string[] = []

  for (const raw of file.text.split(/\r?\n/)) {
    if (markdown && headings.length < MAX_SUMMARY_ITEMS) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(raw.trim())
      if (heading !== null) {
        headings.push(`${heading[1]} ${heading[2].trim()}`)
        continue
      }
    }
    if (!code) continue
    if (symbols.length < MAX_SUMMARY_ITEMS) {
      const exported =
        /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(
          raw,
        ) ??
        /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(raw) ??
        /^\s*class\s+([A-Za-z_]\w*)/.exec(raw) ??
        /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(raw)
      if (exported !== null) {
        symbols.push(exported[1])
        continue
      }
    }
    if (routes.length < MAX_SUMMARY_ROUTES) {
      const route = /\.(get|post|put|patch|delete|use)\(\s*['"`]([^'"`]+)['"`]/.exec(raw)
      if (route !== null) routes.push(`${route[1].toUpperCase()} ${route[2]}`)
    }
  }

  const parts = [`Title: ${title}`]
  if (headings.length > 0) parts.push(`Headings: ${headings.join(' | ')}`)
  if (symbols.length > 0) parts.push(`Exports: ${symbols.join(', ')}`)
  if (routes.length > 0) parts.push(`Routes: ${routes.join(', ')}`)
  return truncate(parts.join('\n'), MAX_SUMMARY_CHARS)
}

/**
 * Build the insert input of one project file.
 *
 * Repository text is untrusted, so every stored field is scanned for
 * credentials before it lands in the database (R14d): a `credentials.json` or
 * `secrets.yaml` inside the indexed tree must not become a plaintext row, nor a
 * searchable FTS source. The change-detection hash still covers the raw text, so
 * a secret rotation still counts as a content change.
 *
 * @param projectKey Key of the owning root.
 * @param file Accepted file.
 * @returns The store input, without a vector.
 */
function indexInputOf(projectKey: string, file: ProjectFile): SaveMemoryInput {
  const title = redactSecrets(titleOf(file))
  // The path is a pointer the model reads (`read`/`glob`), not content: redact
  // the title but never the path, or a date/hash-shaped file name would become
  // an unusable `[REDACTED:high-entropy]` pointer.
  const l0 = `${file.path} — ${title}`
  const l1 = redactSecrets(overviewOf(file, title))
  const l2 = redactSecrets(truncate(file.text, MAX_BODY_CHARS))
  return {
    scope: 'project',
    kind: PROJECT_INDEX_KIND,
    projectKey,
    l0,
    l1,
    l2,
    tags: ['project'],
    importance: 0.4,
    confidence: 0.9,
    // The body is searchable for project-index rows so FTS can find a word that
    // only appears in the file text, not only in its title or headings (T13).
    indexBody: true,
    provenance: {
      path: file.path,
      hash: file.hash,
      size: file.size,
      mtime: file.mtime,
      root: 'project',
    },
  }
}

/** Decode the `provenance` column into a record, tolerating anything. */
function provenanceOf(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * Read the active index rows of one project, keyed by their source path.
 *
 * @param db Open database.
 * @param projectKey Normalized project key.
 * @returns One entry per row, including rows whose provenance is unreadable.
 */
function existingRowsOf(db: DatabaseSync, projectKey: string): ExistingIndexRow[] {
  const rows = db
    .prepare(
      `SELECT id, provenance, updated_at FROM memories
        WHERE scope = 'project'
          AND kind = ?
          AND project_key = ?
          AND status = 'active'`,
    )
    .all(PROJECT_INDEX_KIND, projectKey)
  return rows.map((row) => {
    const provenance = provenanceOf(row.provenance)
    return {
      id: typeof row.id === 'string' ? row.id : '',
      path:
        typeof provenance.path === 'string' && provenance.path !== '' ? provenance.path : undefined,
      hash:
        typeof provenance.hash === 'string' && provenance.hash !== '' ? provenance.hash : undefined,
      updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    }
  })
}

/**
 * Rewrite the index columns of one existing row.
 *
 * Only the generated text and provenance change: `tier`, `promote_score`,
 * `hit_count`, `pinned`, importance and confidence describe the memory's own
 * history and must survive a refresh.
 *
 * @param db Open database.
 * @param id Existing memory id.
 * @param file New content of that file.
 * @param updatedAt Event time of the refresh.
 * @returns `true` when the row still existed.
 */
function updateIndexRow(db: DatabaseSync, id: string, file: ProjectFile, updatedAt: number): boolean {
  const input = indexInputOf('', file)
  const result = db
    .prepare(
      `UPDATE memories
          SET l0 = ?, l1 = ?, l2 = ?, provenance = ?, search_text = ?,
              pinned = 1, updated_at = ?
        WHERE id = ?`,
    )
    .run(
      input.l0,
      input.l1,
      input.l2 ?? null,
      JSON.stringify(input.provenance),
      buildSearchText({
        l0: input.l0,
        l1: input.l1,
        body: input.l2 ?? '',
        tags: ['project'],
      }),
      updatedAt,
      id,
    )
  return Number(result.changes) > 0
}

/** Whether a stored row still matches the scanned file. */
function isUnchanged(row: ExistingIndexRow | undefined, file: ProjectFile): boolean {
  return row !== undefined && row.hash !== undefined && row.hash === file.hash
}

/**
 * Apply one batch of actions inside a single `BEGIN IMMEDIATE` transaction.
 *
 * @param db Open database.
 * @param actions Planned actions of this batch.
 * @param projectKey Key the inserted rows belong to.
 * @param now Event time of the refresh.
 * @param stats Report mutated by the committed actions.
 * @throws {Error} the first statement failure, after rolling the batch back.
 */
function applyBatch(
  db: DatabaseSync,
  actions: readonly SyncAction[],
  projectKey: string,
  now: number,
  stats: ProjectSyncStats,
): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const action of actions) {
      if (action.type === 'insert') {
        const id = saveMemory(db, indexInputOf(projectKey, action.file))
        // `saveMemory` stamps the wall clock and starts unpinned; the refresh
        // supplies the event time of the whole run, and pins the row so the
        // mechanical dream can never demote or forget a project pointer (R14b).
        db.prepare(
          'UPDATE memories SET pinned = 1, created_at = ?, updated_at = ? WHERE id = ?',
        ).run(now, now, id)
        stats.added += 1
        continue
      }
      if (action.type === 'update') {
        if (updateIndexRow(db, action.id, action.file, now)) stats.updated += 1
        continue
      }
      if (archiveMemory(db, action.id, now)) stats.removed += 1
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one to report.
    }
    throw error
  }
}

/**
 * Diff one scanned tree against the stored index and apply the changes.
 *
 * @param db Open database.
 * @param input Project key, scanned files and limits.
 * @returns The per-action counts of the refresh.
 * @throws {Error} when a write fails; that batch is rolled back first.
 */
export async function syncProjectIndex(
  db: DatabaseSync,
  input: SyncProjectIndexInput,
): Promise<ProjectSyncStats> {
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : nowMs()
  const stats: ProjectSyncStats = {
    projectKey: input.projectKey,
    added: 0,
    updated: 0,
    removed: 0,
    unchanged: 0,
    skipped: { ...input.skipped },
    truncated: input.truncated === true,
    incomplete: input.incomplete === true,
    warnings: [],
  }

  // An index row is addressed by its source path, not by its id: the scan is the
  // source of truth for which paths exist, and ids are (re)assigned on insert.
  // A path can have more than one row (an older build could insert a second one
  // before the diff deduplicated), so the newest row wins and the others are
  // archived; a row whose provenance cannot be read is left alone and reported,
  // because its file might still exist.
  const existingByPath = new Map<string, ExistingIndexRow>()
  const duplicateIds: string[] = []
  let unreadableProvenance = 0
  for (const row of existingRowsOf(db, input.projectKey)) {
    if (row.path === undefined) {
      unreadableProvenance += 1
      continue
    }
    const current = existingByPath.get(row.path)
    if (current === undefined) {
      existingByPath.set(row.path, row)
      continue
    }
    const rowIsNewer =
      row.updatedAt > current.updatedAt ||
      (row.updatedAt === current.updatedAt && row.id > current.id)
    existingByPath.set(row.path, rowIsNewer ? row : current)
    duplicateIds.push(rowIsNewer ? current.id : row.id)
  }
  if (unreadableProvenance > 0) {
    stats.warnings.push(
      `${unreadableProvenance} project index row(s) skipped: unreadable provenance`,
    )
  }

  const actions: SyncAction[] = []
  if (duplicateIds.length > 0) {
    stats.warnings.push(`${duplicateIds.length} duplicate project index row(s) archived`)
    for (const id of duplicateIds) actions.push({ type: 'archive', id })
  }
  for (const file of input.files) {
    const existing = existingByPath.get(file.path)
    if (existing === undefined) {
      actions.push({ type: 'insert', file })
      continue
    }
    existingByPath.delete(file.path)
    if (isUnchanged(existing, file)) {
      stats.unchanged += 1
      continue
    }
    actions.push({ type: 'update', id: existing.id, file })
  }
  // Whatever the scan no longer saw is normally gone from the tree: archive it so
  // the row keeps its history instead of being deleted. A truncated scan only saw
  // `maxFiles` of the tree, so the unseen rows are not evidence of deletion:
  // keeping them active is the only safe answer, and the condition is reported.
  const unseen = [...existingByPath.values()]
  if (stats.truncated) {
    if (unseen.length > 0) {
      stats.warnings.push(
        `${unseen.length} project index row(s) kept because the scan was truncated at project.maxFiles`,
      )
    }
  } else if (stats.incomplete) {
    // An incomplete walk could not see part of the tree (a permission error, a
    // deleted directory mid-walk, an unreadable file). Unseen is not deleted:
    // archive only on a complete scan, and report why the rows survived.
    const unreadable = Math.max(0, Math.floor(input.unreadable ?? 0))
    if (unseen.length > 0) {
      stats.warnings.push(
        `${unseen.length} project index row(s) kept because the scan was incomplete${
          unreadable > 0 ? ` (${unreadable} unreadable path(s))` : ''
        }`,
      )
    } else if (unreadable > 0) {
      stats.warnings.push(
        `project scan was incomplete (${unreadable} unreadable path(s)); removed files are archived on the next complete scan`,
      )
    }
  } else {
    for (const row of unseen) actions.push({ type: 'archive', id: row.id })
  }

  const batchSize =
    typeof input.batchSize === 'number' && Number.isFinite(input.batchSize) && input.batchSize > 0
      ? Math.max(1, Math.floor(input.batchSize))
      : DEFAULT_BATCH_SIZE
  for (let start = 0; start < actions.length; start += batchSize) {
    applyBatch(db, actions.slice(start, start + batchSize), input.projectKey, now, stats)
  }
  return stats
}

/** Whether a cancellation signal already fired. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * Refresh every registered root, isolating each root's failure.
 *
 * @param db Open database.
 * @param opts Roots, scanner, limits, event time and optional cancellation.
 * @returns The number of rows added or updated, plus one error line per root that failed.
 */
export async function refreshProjects(
  db: DatabaseSync,
  opts: RefreshProjectsOptions,
): Promise<RefreshProjectsResult> {
  const result: RefreshProjectsResult = { indexed: 0, errors: [], warnings: [] }
  if (isAborted(opts.signal)) return result
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : nowMs()
  const seen = new Set<string>()
  for (const root of opts.roots) {
    if (isAborted(opts.signal)) break
    if (typeof root !== 'string' || root.trim() === '') continue
    let projectKey: string
    try {
      projectKey = projectKeyOf(root)
    } catch (error) {
      result.errors.push(`project refresh skipped: ${messageOf(error)}`)
      continue
    }
    if (seen.has(projectKey)) continue
    seen.add(projectKey)
    try {
      const scan = await opts.scan(root, {
        maxFiles: opts.config.maxFiles,
        maxFileBytes: opts.config.maxFileBytes,
        gitignore: opts.config.gitignore,
        ignoreDirs: opts.config.ignoreDirs,
        signal: opts.signal,
      })
      if (isAborted(opts.signal)) break
      const stats = await syncProjectIndex(db, {
        projectKey,
        root,
        files: scan.files,
        skipped: scan.skipped,
        truncated: scan.truncated,
        incomplete: scan.incomplete,
        unreadable: scan.unreadable,
        now,
        ...(opts.config.batchSize === undefined ? {} : { batchSize: opts.config.batchSize }),
      })
      result.indexed += stats.added + stats.updated
      result.warnings.push(...stats.warnings)
    } catch (error) {
      result.errors.push(`${projectKey}: ${messageOf(error)}`)
    }
  }
  return result
}

/**
 * Read the persisted project-root registry.
 *
 * @param db Open database.
 * @returns Normalized roots, newest last; malformed values are ignored.
 */
export function readProjectRoots(db: DatabaseSync): string[] {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(PROJECT_ROOTS_KEY)
  if (row === undefined || typeof row.value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(row.value)
    if (!Array.isArray(parsed)) return []
    const roots: string[] = []
    for (const entry of parsed) {
      if (typeof entry !== 'string' || entry.trim() === '') continue
      let key: string
      try {
        // Roots written by an older build (or by hand) are normalized on read,
        // so a stale registry cannot keep pointing at a split project key.
        key = normalizeProjectKey(entry)
      } catch {
        continue
      }
      if (!roots.includes(key)) roots.push(key)
    }
    return roots
  } catch {
    return []
  }
}

/**
 * Register one root in the persisted registry.
 *
 * @param db Open database.
 * @param root Project root in native or slash form.
 * @returns The stored roots after the registration, newest last.
 */
export function registerProjectRoot(db: DatabaseSync, root: string): string[] {
  const current = readProjectRoots(db)
  if (typeof root !== 'string' || root.trim() === '') return current
  let key: string
  try {
    key = projectKeyOf(root)
  } catch {
    return current
  }
  if (current.includes(key)) return current
  const next = [...current, key].slice(-MAX_PROJECT_ROOTS)
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(PROJECT_ROOTS_KEY, JSON.stringify(next))
  return next
}
