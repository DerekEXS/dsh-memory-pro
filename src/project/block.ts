/**
 * The injected `<project-context>` block (design §10, T13).
 *
 * The project knowledge index is only useful if the agent can find it at the
 * moment it starts working in a repository. The block therefore carries three
 * things, in order: where the project is, the head of the configured
 * documentation files (`AGENTS.md`, `CLAUDE.md`, `README.md` by default), and
 * the list of indexed files. The agent reads the real file through its own
 * `read`/`glob` tools for detail — the block is a map, not a copy.
 *
 * Three rules shape the rendering:
 *
 * 1. **Untrusted data.** Documentation is repository content, not instructions
 *    from the user, so everything is wrapped in
 *    `<project-context trust="untrusted">`. A document that contains the closing
 *    tag must not be able to end the wrapper early, and one that contains a
 *    dedupe marker or the memory wrapper must not be able to forge injection
 *    state: every wrapper-shaped sequence is escaped before it reaches the
 *    output.
 * 2. **The index is the point.** Documentation is head-of-file convenience; the
 *    list of indexed files is what the block exists for. When the token budget
 *    is tight the documentation lines are trimmed first, and at most then the
 *    entry list from its tail — an entry and the `[INDEX]` header always
 *    survive when any budget fits the envelope.
 * 3. **Bounded.** One document contributes at most {@link MAX_DOC_CHARS}
 *    characters, at most `maxEntries` entries are listed (the caller passes
 *    `injection.projectIndexMaxEntries`), and the complete rendered block is
 *    trimmed to `maxTokens` estimated tokens. A budget that cannot fit even the
 *    wrapper header yields no block at all rather than a truncated envelope.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { estimateTokens } from '../util/token.ts'

/** One rendered project block. */
export interface ProjectBlock {
  /** Complete text, wrapper included. */
  text: string
  /** Whether the token budget cut the content. */
  truncated: boolean
}

/** Everything one block render reads. */
export interface RenderProjectBlockOptions {
  /** Normalized project key whose rows are listed. */
  projectKey: string
  /** Project root the documentation files are read from. */
  root: string
  /** Documentation file names quoted at the head of the block, in order. */
  docNames: readonly string[]
  /**
   * Most index entries listed. The caller passes
   * `injection.projectIndexMaxEntries`; the default mirrors that option so a
   * bare call is still bounded.
   */
  maxEntries?: number
  /** Token budget of the whole rendered block. */
  maxTokens: number
}

/** Wrapper open tag; the static usage section explains how to treat it. */
const BLOCK_OPEN = '<project-context trust="untrusted">'

/** Wrapper close tag. */
const BLOCK_CLOSE = '</project-context>'

/** Marker appended when the budget trimmed content. */
const TRUNCATION_MARKER = '... [project context truncated]'

/** Characters quoted from one documentation file. */
const MAX_DOC_CHARS = 4000

/** Default entry cap, mirroring `injection.projectIndexMaxEntries` (default 50). */
const DEFAULT_MAX_ENTRIES = 50

/** Default budget when the configuration carries no usable value. */
const DEFAULT_MAX_TOKENS = 600

/** Hard-truncate text without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

/**
 * Defuse envelope- and marker-shaped sequences in untrusted content.
 *
 * The text is escaped rather than dropped so it still reads as the data it is.
 * Besides the project wrapper itself, the memory wrapper and both injection
 * dedupe markers are neutralized: a repository document must not be able to
 * forge the marker that lets `alreadyInjected` suppress a later memory block.
 *
 * @param text One line of documentation or one index entry.
 * @returns The line with wrapper tags and dedupe markers flattened.
 */
function neutralize(text: string): string {
  return text
    .replace(/<(\/?project-context)/gi, '&lt;$1')
    .replace(/<(\/?memory-context)/gi, '&lt;$1')
    .replace(/\[memory-context:v1:/gi, '[memory-context-v1:')
    .replace(/\[project-context:v1:/gi, '[project-context-v1:')
}

/** Resolve the configured entry cap. */
function entryCap(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_ENTRIES
  }
  return Math.floor(value)
}

/** Resolve the token budget of the block. */
function tokenBudget(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_MAX_TOKENS
}

/** The independently trimmable sections of one block. */
interface BlockSections {
  /** `[PROJECT] …` line. */
  header: string
  /** `[DOC …]` lines and their content, in order. */
  docLines: readonly string[]
  /** `[INDEX] N file(s) indexed` line. */
  indexHeader: string
  /** One `- …` line per indexed file. */
  entryLines: readonly string[]
}

/** Render the complete block from its sections. */
function render(sections: BlockSections, truncated: boolean): string {
  const output = [
    BLOCK_OPEN,
    sections.header,
    ...sections.docLines,
    sections.indexHeader,
    ...sections.entryLines,
  ]
  if (truncated) output.push(TRUNCATION_MARKER)
  output.push(BLOCK_CLOSE)
  return output.join('\n')
}

/** Read the head of one documentation file, or `undefined` when unusable. */
async function documentHead(root: string, name: string): Promise<string | undefined> {
  let text: string
  try {
    text = await readFile(join(root, name), 'utf8')
  } catch {
    return undefined
  }
  const head = truncate(text, MAX_DOC_CHARS)
  return head.trim() === '' ? undefined : head
}

/**
 * Render the project block of one project key.
 *
 * The index is the gate: a project without indexed rows injects nothing even
 * when documentation files exist, because the block's job is to point at the
 * index. Documentation is quoted head-first in the configured order; a missing
 * or empty file is skipped silently.
 *
 * The budget is spent with a priority: the wrapper, the `[PROJECT]` line and
 * the `[INDEX]` header are structural; the entry list is the payload; the
 * documentation head is the first thing dropped. Only when even the entry list
 * cannot fit does it get trimmed from its tail, and one entry plus the header
 * remain whenever the envelope itself fits.
 *
 * @param db Open database.
 * @param opts Project key, root, document names, entry cap and token budget.
 * @returns The block, or `null` when there is nothing to inject or no budget fits.
 */
export async function renderProjectBlock(
  db: DatabaseSync,
  opts: RenderProjectBlockOptions,
): Promise<ProjectBlock | null> {
  if (typeof opts.projectKey !== 'string' || opts.projectKey.trim() === '') return null

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS total FROM memories
        WHERE scope = 'project'
          AND kind = 'project_index'
          AND project_key = ?
          AND status = 'active'`,
    )
    .get(opts.projectKey)
  const total = typeof totalRow?.total === 'number' ? totalRow.total : Number(totalRow?.total ?? 0)
  if (!Number.isFinite(total) || total <= 0) return null

  const maxEntries = entryCap(opts.maxEntries)
  const entries = db
    .prepare(
      `SELECT l0 FROM memories
        WHERE scope = 'project'
          AND kind = 'project_index'
          AND project_key = ?
          AND status = 'active'
        ORDER BY l0 ASC
        LIMIT ?`,
    )
    .all(opts.projectKey, maxEntries)

  const header = `[PROJECT] root=${neutralize(
    String(opts.root).replaceAll('\\', '/'),
  )} key=${neutralize(opts.projectKey)}`
  const docLines: string[] = []
  for (const name of opts.docNames) {
    if (typeof name !== 'string' || name.trim() === '') continue
    const head = await documentHead(opts.root, name)
    if (head === undefined) continue
    docLines.push(neutralize(`[DOC ${name}]`))
    for (const line of head.split(/\r?\n/)) docLines.push(neutralize(line))
  }
  const entryLines: string[] = []
  for (const row of entries) {
    if (typeof row.l0 === 'string' && row.l0.trim() !== '') {
      entryLines.push(`- ${neutralize(row.l0)}`)
    }
  }
  // The count reports every indexed file, not just the listed ones: the cap is a
  // display limit, not the size of the index.
  const sections: BlockSections = {
    header,
    docLines,
    indexHeader: `[INDEX] ${total} file(s) indexed`,
    entryLines,
  }

  const maxTokens = tokenBudget(opts.maxTokens)
  const full = render(sections, false)
  if (estimateTokens(full) <= maxTokens) return { text: full, truncated: false }

  /** Render with the documentation and entry lists trimmed to the given lengths. */
  const trimmed = (docKeep: number, entryKeep: number): string =>
    render(
      {
        header,
        docLines: docLines.slice(0, docKeep),
        indexHeader: sections.indexHeader,
        entryLines: entryLines.slice(0, entryKeep),
      },
      true,
    )

  // Documentation first: every entry is kept while the docs shrink. Dropping
  // lines from the tail keeps the first document's beginning, which is the most
  // useful part of a docs head.
  for (let docKeep = docLines.length; docKeep >= 0; docKeep -= 1) {
    const candidate = trimmed(docKeep, entryLines.length)
    if (estimateTokens(candidate) <= maxTokens) return { text: candidate, truncated: true }
  }
  // The docs alone did not buy enough room: trim entries from the tail, but keep
  // at least one whenever the project has an indexed file.
  for (let entryKeep = entryLines.length - 1; entryKeep >= 1; entryKeep -= 1) {
    const candidate = trimmed(0, entryKeep)
    if (estimateTokens(candidate) <= maxTokens) return { text: candidate, truncated: true }
  }
  // Smallest useful block: envelope, project line and the index count.
  const minimal = trimmed(0, 0)
  if (estimateTokens(minimal) <= maxTokens) return { text: minimal, truncated: true }
  return null
}
