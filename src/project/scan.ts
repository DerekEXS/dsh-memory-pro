/**
 * Project file scanner (design §6, §10, T13).
 *
 * The project knowledge index is a list of pointers, not a copy of the
 * repository (design §8.2): every file that passes the allowlist becomes one
 * `project_index` memory whose `l0` is `path — title` and whose `provenance`
 * carries the content hash. Reading the file itself is always delegated to the
 * agent's own `read`/`glob` tools, so this module only has to answer three
 * questions per refresh: which files exist, which are text, and which of them
 * changed since the last scan.
 *
 * Why a hand-written walk instead of a glob dependency: the plugin ships with
 * zero runtime dependencies, the ignore set is a configurable list of
 * never-indexable directories (`.git`, `node_modules`, caches, …), and the
 * gitignore subset is deliberately small (comments, trailing-slash directories,
 * root anchoring and a single-level `*`). Anything more would need the real
 * gitignore engine and is out of scope; a pattern the subset does not understand
 * is simply not applied. Build output directories (`dist`, `build`, `out`,
 * `vendor`) are not skipped by default — a project decides that through its own
 * `.gitignore` or `project.ignoreDirs`.
 *
 * The scan is bounded and deterministic. Each candidate is opened, checked with
 * `fstat` (`FileHandle.stat`) and read through a `maxFileBytes + 1` bounded
 * buffer, so a file that grows after the metadata check cannot bypass the limit.
 * Only the first {@link BINARY_SNIFF_BYTES} decide whether a file is binary,
 * `maxFiles` caps how many files are read at all, and paths are emitted sorted
 * and posix-style (`/`) so a Windows and a Linux index of the same repository
 * compare equal.
 */
import { createHash } from 'node:crypto'
import { open, readdir, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** One text file accepted into the project index. */
export interface ProjectFile {
  /** Repository-relative path with `/` separators. */
  path: string
  /** File size in bytes. */
  size: number
  /** Last modification time in epoch milliseconds. */
  mtime: number
  /** SHA-256 hex digest of `text`. */
  hash: string
  /** Full decoded UTF-8 text. */
  text: string
}

/** Counts of the candidates one scan rejected, by reason. */
export interface ScanSkipped {
  /** Files whose first bytes contain a NUL byte. */
  binary: number
  /** Files larger than `maxFileBytes`. */
  tooLarge: number
  /** Files excluded by the root `.gitignore` subset. */
  ignored: number
}

/** Result of one project scan. */
export interface ScanResult {
  /** Accepted files, sorted by `path`. */
  files: ProjectFile[]
  /** Rejected candidate counts. */
  skipped: ScanSkipped
  /** Whether `maxFiles` hid further readable files from the scan. */
  truncated: boolean
  /**
   * Whether the walk could not see the whole tree (an unreadable root,
   * directory, `fstat` or file read). An incomplete scan is not evidence that a
   * previously indexed file disappeared, so the index sync must not archive the
   * rows it did not see.
   */
  incomplete: boolean
  /** Candidates that could not be inspected or read; `0` when the walk was complete. */
  unreadable: number
}

/** Options of one scan. */
export interface ScanProjectOptions {
  /** Most files returned; further readable files are reported as truncated. */
  maxFiles: number
  /** Files above this size are counted as `tooLarge` and never read. */
  maxFileBytes: number
  /** Whether the root `.gitignore` subset is applied. */
  gitignore: boolean
  /**
   * File opener used for the open/fstat/bounded-read sequence. Injectable so a
   * deterministic test can simulate a file growing after fstat.
   */
  openFile?: (path: string, flags: 'r') => Promise<FileHandle>
  /**
   * Directory names never walked. Defaults to
   * {@link DEFAULT_IGNORED_DIRECTORIES}; the plugin passes
   * `project.ignoreDirs`, and build output directories are deliberately not in
   * the default (the repository's own `.gitignore` names them, and a project may
   * legitimately keep source under `build/` or `vendor/`).
   */
  ignoreDirs?: readonly string[]
  /** Cancellation; an aborted scan returns an incomplete result. */
  signal?: AbortSignal
}

/**
 * Directories never walked, regardless of `.gitignore`.
 *
 * Only directories that never hold indexable source belong here. `dist`,
 * `build`, `out` and `vendor` are intentionally absent: they are project policy,
 * so they are left to `.gitignore` or to an explicit `project.ignoreDirs`.
 */
export const DEFAULT_IGNORED_DIRECTORIES: readonly string[] = [
  '.git',
  'node_modules',
  '.next',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'tmp',
  'temp',
  '.tmp',
  '.temp',
  // Agent run artifacts: one directory per attempt, full of machine transcripts
  // (runtime-tools.json, comment.json). They are never project source, and
  // indexing them filled the store with tool output.
  '.runs',
  '.paperclip',
]

/**
 * Extensions indexed as text.
 *
 * The allowlist keeps the index to source and documentation: a repository is
 * full of binaries with text-like extensions nowhere near their name, and the
 * scanner cannot afford to open every one of them.
 */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'txt',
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
  'json',
  'yaml',
  'yml',
  'toml',
  'sql',
  'sh',
  'ps1',
  'css',
  'html',
  'vue',
  'svelte',
])

/** How many leading bytes are checked for a NUL byte. */
const BINARY_SNIFF_BYTES = 8192

/** One candidate file found by the walk, before its text is read. */
interface Candidate {
  path: string
}

/** One parsed `.gitignore` line. */
interface IgnoreRule {
  /** Match pattern over the candidate path (or its basename). */
  regex: RegExp
  /** Whether the pattern contains a `/`, which anchors it below the root. */
  hasSlash: boolean
  /** A trailing-slash pattern only matches directories. */
  directoryOnly: boolean
}

/**
 * Turn one glob pattern into an anchored regular expression.
 *
 * Only `*` is special: it matches within one path segment. Everything else is
 * escaped, so a pattern such as `a+b.txt` matches literally.
 *
 * @param pattern Pattern without a trailing slash.
 * @returns A regex that matches a whole path or basename.
 */
function globToRegExp(pattern: string): RegExp {
  let source = ''
  for (const character of pattern) {
    if (character === '*') source += '[^/]*'
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

/**
 * Parse the root `.gitignore` subset.
 *
 * Supported: blank lines, `#` comments, `/`-anchored patterns, trailing-slash
 * directory patterns and `*` inside one segment. A leading `/` anchors the
 * pattern at the repository root, so `/secret.txt` matches only the top-level
 * file and never `src/secret.txt`. Negation (`!`) and `**` are not supported;
 * such lines are ignored rather than misapplied.
 *
 * @param text Raw `.gitignore` content.
 * @returns Parsed rules in file order.
 */
function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const raw of text.split(/\r?\n/)) {
    let pattern = raw.trim()
    if (pattern === '' || pattern.startsWith('#')) continue
    if (pattern.startsWith('!')) continue
    const directoryOnly = pattern.endsWith('/')
    if (directoryOnly) pattern = pattern.slice(0, -1)
    // A leading slash is root anchoring, not part of the pattern: it makes the
    // pattern match the whole relative path even when it contains no other `/`.
    const rootAnchored = pattern.startsWith('/')
    if (rootAnchored) pattern = pattern.slice(1)
    if (pattern === '') continue
    const hasSlash = rootAnchored || pattern.includes('/')
    rules.push({ regex: globToRegExp(pattern), hasSlash, directoryOnly })
  }
  return rules
}

/**
 * Whether one path (or basename) matches an ignore rule.
 *
 * @param target Relative path or basename.
 * @param rule Parsed rule.
 * @returns `true` when the rule applies.
 */
function matchesRule(target: string, rule: IgnoreRule): boolean {
  const value = rule.hasSlash ? target : (target.split('/').at(-1) ?? target)
  return rule.regex.test(value)
}

/**
 * Whether one file is excluded by the parsed gitignore rules.
 *
 * A directory rule (`generated/`) excludes everything below a matching ancestor
 * directory even if the walk still descended into it; file rules are matched
 * against the file path (or basename for slash-free patterns).
 *
 * @param relativePath Repository-relative posix path.
 * @param rules Parsed ignore rules.
 * @returns `true` when the file must be skipped.
 */
function isGitignored(relativePath: string, rules: readonly IgnoreRule[]): boolean {
  if (rules.length === 0) return false
  const segments = relativePath.split('/')
  for (const rule of rules) {
    if (!rule.directoryOnly) continue
    for (let depth = 1; depth < segments.length; depth += 1) {
      if (matchesRule(segments.slice(0, depth).join('/'), rule)) return true
    }
  }
  for (const rule of rules) {
    if (!rule.directoryOnly && matchesRule(relativePath, rule)) return true
  }
  return false
}

/** Close a file handle without masking the scan's original result. */
async function closeQuietly(handle: FileHandle): Promise<void> {
  try {
    await handle.close()
  } catch {
    // The read result is authoritative; a close failure is not file content.
  }
}

/**
 * Read at most `limit + 1` bytes from an already-open file.
 *
 * The extra byte is the growth guard: a file that was within the limit at
 * `fstat` time but grew before or during the read is still rejected.
 */
async function readBounded(handle: FileHandle, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  while (total <= limit) {
    const length = Math.min(64 * 1024, limit + 1 - total)
    const chunk = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(chunk, 0, length, null)
    if (bytesRead === 0) break
    chunks.push(chunk.subarray(0, bytesRead))
    total += bytesRead
  }
  return Buffer.concat(chunks, total)
}

/** Read and parse the root `.gitignore`, treating an absent file as empty. */
async function readGitignore(
  root: string,
  maxFileBytes: number,
  openFile: (path: string, flags: 'r') => Promise<FileHandle>,
): Promise<{ rules: IgnoreRule[]; incomplete: boolean }> {
  let handle: FileHandle | undefined
  try {
    handle = await openFile(join(root, '.gitignore'), 'r')
    const metadata = await handle.stat()
    if (!metadata.isFile() || metadata.size > maxFileBytes) {
      return { rules: [], incomplete: true }
    }
    const bytes = await readBounded(handle, maxFileBytes)
    if (bytes.length > maxFileBytes) return { rules: [], incomplete: true }
    return { rules: parseGitignore(bytes.toString('utf8')), incomplete: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { rules: [], incomplete: false }
    }
    return { rules: [], incomplete: true }
  } finally {
    if (handle !== undefined) await closeQuietly(handle)
  }
}

/** File extension of a relative path, lowercased, without the dot. */
function extensionOf(path: string): string {
  const name = path.split('/').at(-1) ?? path
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** Whether a scan cancellation signal has fired. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * Walk the project tree and collect candidate text files, without reading them.
 *
 * A directory that cannot be listed, or a candidate whose metadata cannot be
 * read, marks the walk incomplete: the scan did not see the whole tree, and the
 * index sync must not interpret the missing entries as deleted files.
 *
 * @param root Absolute, resolved project root.
 * @param rules Parsed gitignore rules.
 * @param ignoredDirectories Directory names never descended into.
 * @param counts Skipped counters mutated by the walk.
 * @returns Candidate paths in walk order and the incomplete/unreadable counters.
 */
async function collectCandidates(
  root: string,
  rules: readonly IgnoreRule[],
  ignoredDirectories: ReadonlySet<string>,
  counts: ScanSkipped,
  signal?: AbortSignal,
): Promise<{ candidates: Candidate[]; incomplete: boolean; unreadable: number }> {
  const candidates: Candidate[] = []
  let incomplete = false
  let unreadable = 0

  /** Walk one directory; `relativeDir` is `''` for the root. */
  async function visit(relativeDir: string): Promise<void> {
    if (isAborted(signal)) {
      incomplete = true
      return
    }
    const absolute = relativeDir === '' ? root : join(root, ...relativeDir.split('/'))
    let entries
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch {
      incomplete = true
      unreadable += 1
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (isAborted(signal)) {
        incomplete = true
        return
      }
      const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (ignoredDirectories.has(entry.name)) continue
        await visit(relative)
        continue
      }
      if (!entry.isFile()) continue
      if (isGitignored(relative, rules)) {
        counts.ignored += 1
        continue
      }
      if (!TEXT_EXTENSIONS.has(extensionOf(relative))) continue
      candidates.push({ path: relative })
    }
  }

  await visit('')
  return { candidates, incomplete, unreadable }
}

/**
 * Resolve a scan root the same way on every platform.
 *
 * @param root Project root as configured or reported by DSH.
 * @returns An absolute native path.
 */
function resolveRoot(root: string): string {
  return resolve(root)
}

/**
 * Scan one project root for indexable text files.
 *
 * The walk reads directory entries only; files are read after the candidates
 * are sorted, and only until `maxFiles` readable files were accepted, so a huge
 * repository costs a bounded number of reads. A directory entry or file that
 * cannot be read is skipped silently (it may be a permission problem or a
 * transient race with a build): the next refresh retries it.
 *
 * @param root Project root, native or slash-separated.
 * @param opts File-count, byte-size and gitignore limits.
 * @returns Accepted files sorted by path, rejection counts and the truncation flag.
 */
export async function scanProject(root: string, opts: ScanProjectOptions): Promise<ScanResult> {
  const absoluteRoot = resolveRoot(root)
  const openFile = opts.openFile ?? open
  const maxFileBytes =
    typeof opts.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes)
      ? Math.max(0, Math.floor(opts.maxFileBytes))
      : 0
  const gitignore = opts.gitignore
    ? await readGitignore(absoluteRoot, maxFileBytes, openFile)
    : { rules: [], incomplete: false }
  const skipped: ScanSkipped = { binary: 0, tooLarge: 0, ignored: 0 }
  const ignoredDirectories = new Set(
    (opts.ignoreDirs ?? DEFAULT_IGNORED_DIRECTORIES).filter(
      (name): name is string => typeof name === 'string' && name !== '',
    ),
  )
  const collected = await collectCandidates(
    absoluteRoot,
    gitignore.rules,
    ignoredDirectories,
    skipped,
    opts.signal,
  )
  const candidates = collected.candidates
  candidates.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  const maxFiles =
    typeof opts.maxFiles === 'number' && Number.isFinite(opts.maxFiles)
      ? Math.max(0, Math.floor(opts.maxFiles))
      : 0
  const files: ProjectFile[] = []
  let truncated = false
  let incomplete = collected.incomplete || gitignore.incomplete
  let unreadable = collected.unreadable + (gitignore.incomplete ? 1 : 0)
  for (const candidate of candidates) {
    if (isAborted(opts.signal)) {
      incomplete = true
      break
    }
    if (files.length >= maxFiles) {
      truncated = true
      break
    }
    let handle: FileHandle | undefined
    try {
      handle = await openFile(join(absoluteRoot, ...candidate.path.split('/')), 'r')
      const metadata = await handle.stat()
      if (!metadata.isFile()) {
        incomplete = true
        unreadable += 1
        continue
      }
      if (metadata.size > maxFileBytes) {
        skipped.tooLarge += 1
        continue
      }
      const bytes = await readBounded(handle, maxFileBytes)
      // The path may have been replaced, or the file may have grown after fstat.
      // The bounded read's extra byte is the authoritative size check.
      if (bytes.length > maxFileBytes) {
        skipped.tooLarge += 1
        continue
      }
      if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
        skipped.binary += 1
        continue
      }
      const text = bytes.toString('utf8')
      files.push({
        path: candidate.path,
        size: bytes.length,
        mtime: metadata.mtimeMs,
        hash: createHash('sha256').update(text, 'utf8').digest('hex'),
        text,
      })
    } catch {
      incomplete = true
      unreadable += 1
    } finally {
      if (handle !== undefined) await closeQuietly(handle)
    }
  }
  return { files, skipped, truncated, incomplete, unreadable }
}

/** Options of the per-root project-refresh coordinator. */
export interface ProjectRefreshCoordinatorOptions {
  /** Canonical key used for in-flight deduplication and success timestamps. */
  normalizeRoot?: (root: string) => string
  /** Clock used for successful completion timestamps; defaults to `Date.now`. */
  now?: () => number
}

/** Per-root in-flight deduplication and independent successful-refresh clocks. */
export interface ProjectRefreshCoordinator {
  /**
   * Run one root's refresh, or join the identical in-flight promise for that
   * canonical root. A rejection is returned to every caller and does not stamp
   * the root successful.
   */
  run<T>(root: string, task: () => Promise<T>): Promise<T>
  /** Last successful completion time for one canonical root. */
  lastSuccess(root: string): number | undefined
  /** Wait until no root refresh is in flight. */
  waitForIdle(): Promise<void>
  /** Reject new refreshes and wait for the in-flight set to drain. */
  close(): Promise<void>
}

/**
 * Create the small coordination helper used by the plugin's project refresher.
 *
 * It deliberately knows nothing about SQLite or scanning: `index.ts` can run
 * each normalized root through `refreshProjects({ roots: [root] })`, aggregate
 * the per-root results, and use `lastSuccess` for its TTL. Different roots run
 * independently; one root's failure neither cancels nor stamps another.
 */
export function createProjectRefreshCoordinator(
  options: ProjectRefreshCoordinatorOptions = {},
): ProjectRefreshCoordinator {
  const normalizeRoot = options.normalizeRoot ?? ((root: string): string => root)
  const now = options.now ?? Date.now
  const inFlight = new Map<string, Promise<unknown>>()
  const succeededAt = new Map<string, number>()
  let closed = false
  let closePromise: Promise<void> | undefined

  const keyOf = (root: string): string | undefined => {
    try {
      return normalizeRoot(root)
    } catch {
      return undefined
    }
  }

  const run = <T>(root: string, task: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error('project refresh coordinator is closed'))
    const key = keyOf(root)
    if (key === undefined) return Promise.reject(new Error('project root cannot be normalized'))
    const existing = inFlight.get(key)
    if (existing !== undefined) return existing as Promise<T>
    const promise = Promise.resolve()
      .then(task)
      .then((value) => {
        succeededAt.set(key, now())
        return value
      })
    inFlight.set(key, promise)
    void promise.then(
      () => {
        if (inFlight.get(key) === promise) inFlight.delete(key)
      },
      () => {
        if (inFlight.get(key) === promise) inFlight.delete(key)
      },
    )
    return promise
  }

  const waitForIdle = async (): Promise<void> => {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight.values()])
    }
  }

  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    closed = true
    closePromise = waitForIdle()
    return closePromise
  }

  return {
    run,
    lastSuccess(root: string): number | undefined {
      const key = keyOf(root)
      return key === undefined ? undefined : succeededAt.get(key)
    },
    waitForIdle,
    close,
  }
}
