/**
 * Secret detection and redaction for the extraction write path (design §8.1/§11.5).
 *
 * The extractor must never see a credential: a conversation fragment is scanned
 * before it reaches the model, every hit is offered to the vault (when one is
 * wired in) and replaced with either the vault's placeholder or a redaction
 * marker. Two rules shape this module:
 *
 * 1. **The matched value never leaves memory.** It is not logged, not put into
 *    an error message and not returned by any function here; only the pattern
 *    name and the replacement text travel on.
 * 2. **A failed capture is a redaction, not a failure.** A missing hook, a
 *    rejected promise or a nonsensical placeholder all degrade to
 *    `[REDACTED:<pattern>]`, so a broken vault can never cost the turn.
 *
 * Overlapping patterns are merged into one span before replacement: a `Bearer`
 * header that carries a JWT is one secret, and replacing it twice would either
 * corrupt the text or leak half of it.
 */

/** One credential occurrence found in a text. */
export interface SecretHit {
  /** Pattern class that matched, e.g. `openai-key` or `jwt`. */
  pattern: string
  /** Inclusive start offset in the scanned text. */
  start: number
  /** Exclusive end offset in the scanned text. */
  end: number
  /** Matched text itself; kept in memory only. */
  value: string
}

/**
 * Automatic vault capture, supplied by the vault milestone (T15).
 *
 * Implementations resolve with a placeholder such as `{{vault:<id>}}`. Rejecting
 * (or resolving with something unusable) makes {@link replaceSecrets} fall back
 * to redaction instead.
 */
export interface AutoCaptureHook {
  /**
   * Store one secret and return the placeholder that replaces it.
   *
   * @param secret Value and pattern class; `context` is free-form provenance the
   *   vault may keep as metadata.
   * @returns The placeholder text, normally `{{vault:<id>}}`.
   */
  capture(secret: { value: string; pattern: string; context?: string }): Promise<string>
}

/** Upper bound on hits one scan reports; bounds the work a hostile text can cause. */
export const MAX_SECRET_HITS = 200

/** Upper bound on a placeholder a hook may return. */
export const MAX_PLACEHOLDER_CHARS = 200

/** Prefix of the redaction marker used when no hook captures a value. */
export const REDACTED_PREFIX = '[REDACTED:'

/** One detection rule; the list order is the tie-break priority. */
interface SecretPattern {
  /** Stable pattern name reported in every hit. */
  name: string
  /** Global expression; `scanSecrets` copies it before use. */
  regex: RegExp
}

/**
 * Supported credential shapes, most specific first.
 *
 * Every expression starts or ends with a boundary where it matters: without the
 * leading lookbehind, prose such as `risk-assessment-framework` would match the
 * OpenAI key shape (`sk-` followed by enough word characters).
 */
const SECRET_PATTERNS: readonly SecretPattern[] = [
  // OpenAI-style keys (`sk-…`), also covering `sk-proj-` and `sk-ant-`.
  { name: 'openai-key', regex: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g },
  // Classic (`ghp_`, `gho_`, …) and fine-grained (`github_pat_`) GitHub tokens.
  {
    name: 'github-token',
    regex: /(?<![A-Za-z0-9])(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  },
  // AWS access key ids.
  { name: 'aws-access-key', regex: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  // Slack bot/user/app tokens.
  { name: 'slack-token', regex: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g },
  // Google API keys.
  { name: 'google-api-key', regex: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g },
  // JSON Web Tokens: three base64url segments, the first two carrying the header.
  {
    name: 'jwt',
    regex: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/g,
  },
  // PEM private key blocks, across their line breaks.
  {
    name: 'private-key',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  // Bearer credentials in prose or a pasted header.
  { name: 'bearer-token', regex: /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  // Userinfo in a connection URL (`scheme://user:password@host`).
  {
    name: 'url-userinfo',
    regex: /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  },
]

/** One hit with its rule priority, used while sorting before the merge. */
interface PrioritizedHit extends SecretHit {
  priority: number
}

/**
 * Scan a text for credential-shaped spans.
 *
 * Matches are collected per rule, then ordered by start offset (longer span
 * first on a tie) and merged while they overlap, so the returned hits are
 * disjoint and can be replaced in one pass. Duplicate spans reported by two
 * rules collapse into the earlier rule's name. At most
 * {@link MAX_SECRET_HITS} hits are returned; when a text carries more, the
 * remaining spans are folded into one `multiple-secrets` hit so the cap can
 * never let an unreported credential through.
 *
 * @param text Conversation fragment to scan.
 * @returns Disjoint hits ordered by start offset.
 */
export function scanSecrets(text: string): SecretHit[] {
  if (typeof text !== 'string' || text === '') return []

  const found: PrioritizedHit[] = []
  for (let priority = 0; priority < SECRET_PATTERNS.length; priority += 1) {
    const rule = SECRET_PATTERNS[priority]
    // Copy the expression: a shared global regex carries `lastIndex` between
    // scans, which would silently skip matches on the second call.
    const regex = new RegExp(rule.regex.source, rule.regex.flags)
    let match: RegExpExecArray | null
    while ((match = regex.exec(text)) !== null) {
      if (match[0] === '') {
        regex.lastIndex += 1
        continue
      }
      found.push({
        pattern: rule.name,
        start: match.index,
        end: match.index + match[0].length,
        value: match[0],
        priority,
      })
    }
  }
  if (found.length === 0) return []

  found.sort(
    (left, right) =>
      left.start - right.start || right.end - left.end || left.priority - right.priority,
  )

  const merged: SecretHit[] = []
  for (const hit of found) {
    const current = merged[merged.length - 1]
    if (current !== undefined && hit.start < current.end) {
      // Overlap or nesting: widen the existing span instead of replacing twice.
      if (hit.end > current.end) {
        current.end = hit.end
        current.value = text.slice(current.start, current.end)
      }
      continue
    }
    merged.push({ pattern: hit.pattern, start: hit.start, end: hit.end, value: hit.value })
  }

  if (merged.length <= MAX_SECRET_HITS) return merged
  // The cap bounds the report, never the protection: everything past the last
  // reported hit is folded into one synthetic span so no unreported credential
  // can survive into the extractor prompt.
  const kept = merged.slice(0, MAX_SECRET_HITS - 1)
  const overflow = merged[MAX_SECRET_HITS - 1]
  const last = merged[merged.length - 1]
  kept.push({
    pattern: 'multiple-secrets',
    start: overflow.start,
    end: last.end,
    value: text.slice(overflow.start, last.end),
  })
  return kept
}

/**
 * Normalize caller-supplied hits before replacement.
 *
 * Hits are expected to come from {@link scanSecrets}, but a caller may pass its
 * own list: entries outside the text or with an empty span are dropped and
 * overlapping entries after the first are ignored, so the replacement can never
 * duplicate or drop characters.
 *
 * @param text Text that will be replaced.
 * @param hits Candidate hits.
 * @returns Disjoint, ordered hits that fit `text`.
 */
function normalizeHits(text: string, hits: readonly SecretHit[]): SecretHit[] {
  if (!Array.isArray(hits)) return []
  const usable: SecretHit[] = []
  for (const hit of hits) {
    if (hit === null || typeof hit !== 'object') continue
    const { start, end, pattern } = hit
    if (typeof pattern !== 'string' || pattern === '') continue
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue
    if (start < 0 || end > text.length || start >= end) continue
    usable.push({ pattern, start, end, value: text.slice(start, end) })
  }
  usable.sort((left, right) => left.start - right.start || right.end - left.end)

  const disjoint: SecretHit[] = []
  let offset = 0
  for (const hit of usable) {
    if (hit.start < offset) continue
    disjoint.push(hit)
    offset = hit.end
  }
  return disjoint
}

/**
 * Resolve the replacement for one hit.
 *
 * @param hook Optional vault capture.
 * @param hit The hit being replaced.
 * @returns A placeholder from the vault or the redaction marker.
 */
async function capturePlaceholder(hook: AutoCaptureHook | undefined, hit: SecretHit): Promise<string> {
  const fallback = `${REDACTED_PREFIX}${hit.pattern}]`
  if (hook === undefined) return fallback
  try {
    const captured = await hook.capture({ value: hit.value, pattern: hit.pattern })
    if (typeof captured === 'string') {
      const placeholder = captured.trim()
      // A placeholder that echoes the value (or an unbounded blob) is unusable:
      // accepting it would defeat the whole point of the capture.
      if (
        placeholder !== '' &&
        placeholder.length <= MAX_PLACEHOLDER_CHARS &&
        !placeholder.includes(hit.value)
      ) {
        return placeholder
      }
    }
  } catch {
    // The hook's rejection is swallowed on purpose: its message may quote the
    // value it was handed, and a vault outage must not fail the turn.
  }
  return fallback
}

/**
 * Replace every hit with a vault placeholder or a redaction marker.
 *
 * The hook is called once per hit, in text order, and awaited sequentially so
 * the placeholders (and thus the output) are deterministic. Captures are tried
 * only when a hook is supplied; anything else falls back to
 * `[REDACTED:<pattern>]`.
 *
 * @param text Original text.
 * @param hits Hits from {@link scanSecrets} (or a compatible list).
 * @param hook Optional vault capture used before redaction.
 * @returns The replaced text and the placeholder used for every hit.
 */
export async function replaceSecrets(
  text: string,
  hits: readonly SecretHit[],
  hook?: AutoCaptureHook,
): Promise<{ text: string; placeholders: { pattern: string; placeholder: string }[] }> {
  const source = typeof text === 'string' ? text : ''
  const ordered = normalizeHits(source, hits)
  if (ordered.length === 0) return { text: source, placeholders: [] }

  const parts: string[] = []
  const placeholders: Array<{ pattern: string; placeholder: string }> = []
  let offset = 0
  for (const hit of ordered) {
    parts.push(source.slice(offset, hit.start))
    const placeholder = await capturePlaceholder(hook, hit)
    parts.push(placeholder)
    placeholders.push({ pattern: hit.pattern, placeholder })
    offset = hit.end
  }
  parts.push(source.slice(offset))
  return { text: parts.join(''), placeholders }
}
