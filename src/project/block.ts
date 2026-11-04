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
 * Two rules shape the rendering:
 *
 * 1. **Untrusted data.** Documentation is repository content, not instructions
 *    from the user, so everything is wrapped in
 *    `<project-context trust="untrusted">`. A document that contains the closing
 *    tag must not be able to end the wrapper early, so wrapper-shaped sequences
 *    are escaped before they reach the output.
 * 2. **Bounded.** One document contributes at most {@link MAX_DOC_CHARS}
 *    characters, at most {@link MAX_ENTRIES} index entries are listed, and the
 *    complete rendered block is trimmed to `projectMaxTokens` estimated tokens.
 *    A budget that cannot fit even the wrapper header yields no block at all
 *    rather than a truncated envelope.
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

/** Index entries listed in one block. */
const MAX_ENTRIES = 30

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
 * Defuse wrapper-shaped sequences in untrusted content.
 *
 * The text is escaped rather than dropped so it still reads as the data it is.
 *
 * @param text One line of documentation or one index entry.
 * @returns The line with `<project-context` and `</project-context` escaped.
 */
function neutralize(text: string): string {
  return text.replace(/<(\/?project-context)/gi, '&lt;$1')
}

/** Render the complete block from its body lines. */
function render(lines: readonly string[], truncated: boolean): string {
  const output = [BLOCK_OPEN, ...lines]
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
 * @param db Open database.
 * @param opts Project key, root, document names and token budget.
 * @returns The block, or `null` when there is nothing to inject or no budget fits.
 */
export async function renderProjectBlock(
  db: DatabaseSync,
  opts: RenderProjectBlockOptions,
): Promise<ProjectBlock | null> {
  if (typeof opts.projectKey !== 'string' || opts.projectKey.trim() === '') return null

  const rows = db
    .prepare(
      `SELECT l0 FROM memories
        WHERE scope = 'project'
          AND kind = 'project_index'
          AND project_key = ?
          AND status = 'active'
        ORDER BY l0 ASC
        LIMIT ?`,
    )
    .all(opts.projectKey, MAX_ENTRIES)
  if (rows.length === 0) return null

  const lines: string[] = [
    `[PROJECT] root=${String(opts.root).replaceAll('\\', '/')} key=${opts.projectKey}`,
  ]
  for (const name of opts.docNames) {
    if (typeof name !== 'string' || name.trim() === '') continue
    const head = await documentHead(opts.root, name)
    if (head === undefined) continue
    lines.push(`[DOC ${name}]`)
    for (const line of head.split(/\r?\n/)) lines.push(neutralize(line))
  }
  lines.push(`[INDEX] ${rows.length} file(s) indexed`)
  for (const row of rows) {
    if (typeof row.l0 === 'string' && row.l0.trim() !== '') lines.push(`- ${neutralize(row.l0)}`)
  }

  const maxTokens =
    typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
      ? Math.floor(opts.maxTokens)
      : DEFAULT_MAX_TOKENS
  const full = render(lines, false)
  if (estimateTokens(full) <= maxTokens) return { text: full, truncated: false }

  // Trim whole body lines from the tail; the first length that fits the budget
  // keeps the most context. The marker and both wrapper tags are always paid for.
  for (let length = lines.length; length >= 0; length -= 1) {
    const candidate = render(lines.slice(0, length), true)
    if (estimateTokens(candidate) <= maxTokens) return { text: candidate, truncated: true }
  }
  return null
}
