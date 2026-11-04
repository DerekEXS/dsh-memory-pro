/**
 * `{{vault:<id>}}` placeholders (design §11.4).
 *
 * Memory text and project index entries reference vault entries by id instead of
 * copying the secret. Injection and tool results keep the placeholder verbatim;
 * only an explicit, audited `vault_use`/`vault_reveal` resolves it. These helpers
 * are deliberately pure and non-recursive:
 *
 * - only the documented id alphabet (`A-Z, a-z, 0-9, _, -`, 1-64 chars) matches;
 * - malformed or nested spans are not placeholders and stay as written;
 * - `replacePlaceholders` replaces in one pass, so a resolver result is never
 *   scanned again for placeholders.
 */

/** `{{vault:` prefix of every placeholder. */
const PREFIX = '{{vault:'

/** `}}` suffix of every placeholder. */
const SUFFIX = '}}'

/** Source of a valid placeholder; the id alphabet is the validation itself. */
const SOURCE = String.raw`\{\{vault:[A-Za-z0-9_-]{1,64}\}\}`

/** Validation pattern for a bare id (also used by `makePlaceholder`). */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/**
 * A fresh global placeholder matcher.
 *
 * The regex is stateful with the `g` flag, so handing out one shared instance
 * would let a caller's `lastIndex` leak into another caller's scan. Every call
 * returns a new matcher; the helpers in this module do the same internally.
 *
 * @returns A new `g`-flagged matcher over `{{vault:<id>}}`.
 */
export function placeholderRegex(): RegExp {
  return new RegExp(SOURCE, 'g')
}

/** A fixed-anchor matcher: the whole string must be exactly one placeholder. */
const EXACT_RE = new RegExp(`^${SOURCE}$`)

function freshMatcher(): RegExp {
  return new RegExp(SOURCE, 'g')
}

function assertText(text: unknown): asserts text is string {
  if (typeof text !== 'string') {
    throw new TypeError('vault placeholder text must be a string')
  }
}

function idOf(match: string): string {
  return match.slice(PREFIX.length, match.length - SUFFIX.length)
}

function assertId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new TypeError('invalid vault placeholder id')
  }
}

/**
 * Build the placeholder of one vault entry.
 *
 * @param id Vault entry id: 1-64 characters from `A-Z a-z 0-9 _ -`.
 * @returns `{{vault:<id>}}`.
 * @throws {TypeError} when the id is empty, too long or contains other characters.
 */
export function makePlaceholder(id: string): string {
  assertId(id)
  return `${PREFIX}${id}${SUFFIX}`
}

/**
 * Collect every placeholder id in `text`, in order of appearance.
 *
 * @param text Text that may reference vault entries.
 * @returns Entry ids; duplicates are preserved.
 */
export function findPlaceholders(text: string): string[] {
  assertText(text)
  const ids: string[] = []
  for (const match of text.matchAll(freshMatcher())) ids.push(idOf(match[0]))
  return ids
}

/**
 * Replace known placeholders with resolved values in a single pass.
 *
 * A resolver returning `undefined` leaves that placeholder untouched, which is
 * how a missing or locked entry stays visible instead of silently leaking an
 * empty string. Returned text is never re-scanned for placeholders.
 *
 * @param text Text that may reference vault entries.
 * @param resolve Maps an entry id to its replacement, or `undefined` to keep it.
 * @returns The text with every resolved placeholder substituted.
 */
export function replacePlaceholders(
  text: string,
  resolve: (id: string) => string | undefined,
): string {
  assertText(text)
  if (typeof resolve !== 'function') {
    throw new TypeError('vault placeholder resolver must be a function')
  }
  return text.replace(freshMatcher(), (match: string) => {
    const replacement = resolve(idOf(match))
    return replacement === undefined ? match : replacement
  })
}

/**
 * Whether `text` is exactly one placeholder and nothing else.
 *
 * @param text Candidate text.
 * @returns `true` for a whole-string placeholder, not for one embedded in prose.
 */
export function isPlaceholder(text: string): boolean {
  return typeof text === 'string' && EXACT_RE.test(text)
}
