/**
 * Secret detection and redaction for the extraction write path (design §8.1/§11.5).
 *
 * The extractor must never see a credential: a conversation fragment is scanned
 * before it reaches the model, every hit is offered to the vault (when one is
 * wired in) and replaced with either the vault's placeholder or a redaction
 * marker. Two rules shape this module:
 *
 * 1. **The matched value travels only where it must.** It is handed to the
 *    capture hook (the vault needs the value to store it) and to nothing else:
 *    it is not logged, not put into an error message and not returned by any
 *    function here; only the pattern name and the replacement text travel on.
 * 2. **A failed capture is a redaction, not a failure.** A missing hook, a
 *    rejected promise or a nonsensical placeholder all degrade to
 *    `[REDACTED:<pattern>]`, so a broken vault can never cost the turn.
 * 3. **Degradation is observable without being leaky.** {@link replaceSecrets}
 *    reports how many captures fell back (`degraded`), never why or with what
 *    value, so a vault outage costs one value-free warning per batch.
 *
 * Detection is regex-first plus two bounded heuristics (design §11.5.1): a few
 * contextual rules for credentials that carry no recognizable prefix, a
 * Shannon-entropy rule for base64-ish tokens, and a bounded span for a PEM
 * header whose END line never arrives. The heuristics are intentionally
 * conservative: they require a digit *and* a letter, which keeps ordinary prose
 * and version-less slugs out.
 *
 * Overlapping patterns are merged into one span before replacement: a `Bearer`
 * header that carries a JWT is one secret, and replacing it twice would either
 * corrupt the text or leak half of it.
 */

import { placeholderRegex } from '../vault/placeholders.ts'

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

/** Pattern name of the synthetic span the {@link MAX_SECRET_HITS} cap produces. */
export const OVERFLOW_PATTERN = 'multiple-secrets'

/** Shortest token the entropy heuristic considers. */
export const ENTROPY_MIN_CHARS = 20

/** Shannon entropy, in bits per character, an entropy candidate must reach. */
export const ENTROPY_MIN_BITS = 3.5

/** Maximum text span one entropy scan examines at a time. */
export const ENTROPY_WINDOW_CHARS = 10_000

/** Characters a PEM span may cover when its END line never arrives. */
export const MAX_UNTERMINATED_PEM_CHARS = 4096

/** One detection rule; the list order is the tie-break priority. */
interface SecretPattern {
  /** Stable pattern name reported in every hit. */
  name: string
  /** Global expression; `scanSecrets` copies it before use. */
  regex: RegExp
  /** Optional extra check applied to a match before it becomes a hit. */
  accept?: (value: string) => boolean
}

/**
 * Whether a candidate contains at least one digit and one letter.
 *
 * The entropy and `Bearer` heuristics share it: normal prose, slugs and words
 * are letter-only, so this one check removes most false positives (a versioned
 * slug such as `typescript-5.7.2-release-notes` is still a possible false
 * positive, and safe to redact).
 *
 * @param value Candidate token.
 * @returns `true` when both an ASCII digit and an ASCII letter appear.
 */
function hasDigitAndLetter(value: string): boolean {
  return /[0-9]/.test(value) && /[A-Za-z]/.test(value)
}

/** PEM header shapes that open a private key block. */
const PEM_HEADER = /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g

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
  // Classic (`ghp_`, `gho_`, …), refresh (`ghr_`) and fine-grained
  // (`github_pat_`) GitHub tokens.
  {
    name: 'github-token',
    regex: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  },
  // AWS access key ids.
  { name: 'aws-access-key', regex: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  // AWS secret access keys carry no recognizable prefix, so the assignment
  // context is the detector: 40 characters after the documented key name.
  {
    name: 'aws-secret-key',
    regex:
      /(?<![A-Za-z0-9])aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi,
  },
  // Slack bot/user/app tokens.
  { name: 'slack-token', regex: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g },
  // Google API keys.
  { name: 'google-api-key', regex: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g },
  // HTTP Basic credentials; the scheme word alone is common prose.
  {
    name: 'authorization-basic',
    regex: /(?<![A-Za-z0-9])Authorization\s*:\s*Basic\s+[A-Za-z0-9+/=]{12,}/gi,
  },
  // JSON Web Tokens: three base64url segments, the first two carrying the header.
  {
    name: 'jwt',
    regex: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/g,
  },
  // Terminated PEM private key blocks, across their line breaks. The header
  // alternation also covers `OPENSSH`, `SSH2 ENCRYPTED` and PGP key blocks.
  {
    name: 'private-key',
    regex:
      /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?-----END (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g,
  },
  // Bearer credentials in prose or a pasted header. The token must look like a
  // credential (16+ token characters with a digit and a letter), so
  // `Use Bearer authentication-mechanisms for auth.` stays untouched.
  {
    name: 'bearer-token',
    regex: /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    accept: hasDigitAndLetter,
  },
  // Userinfo in a connection URL (`scheme://user:password@host`).
  {
    name: 'url-userinfo',
    regex: /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  },
]

/**
 * Pattern names that count as explicit credential shapes (v0.8.1, design §7).
 *
 * `capturePatterns: strict` lets only these enter the vault. The heuristic
 * rules (`high-entropy`, `private-key-unterminated`, `multiple-secrets`) stay
 * redaction-only: they match file paths, hashes and titles far more often than
 * secrets, and vaulting them would flood the vault.
 */
export const EXPLICIT_SECRET_PATTERNS: readonly string[] = SECRET_PATTERNS.map(
  (rule) => rule.name,
)

/**
 * Whether one hit pattern is explicit enough to vault.
 *
 * @param pattern Pattern name reported by `scanSecrets`.
 * @returns `true` for the prefixed/structural credential shapes only.
 */
export function isExplicitSecretPattern(pattern: string): boolean {
  return EXPLICIT_SECRET_PATTERNS.includes(pattern)
}

/** Token shape the entropy heuristic evaluates. */
const ENTROPY_TOKEN = /[A-Za-z0-9+/=_-]{20,}/g

/**
 * Canonical RFC 9562 UUID text (8-4-4-4-12 hexadecimal).
 *
 * Memory ids are UUID v7, so a conversation routinely quotes a value whose
 * entropy alone looks random. It is an identifier, not a credential, and the
 * entropy rule must leave it alone (R16e); the prefixed credential patterns
 * above are still free to match text that really is a secret.
 */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One span the entropy rule must not report as a secret. */
interface ProtectedSpan {
  start: number
  end: number
}

/**
 * Spans occupied by `{{vault:<id>}}` placeholders.
 *
 * A stored placeholder is already the safe form of a secret: replacing it again
 * would corrupt the reference (R16e), so every rule skipped by
 * {@link scanSecrets} and by the entropy heuristic ignores a candidate that
 * overlaps one of these spans. The placeholder syntax is matched with the exact
 * documented id alphabet.
 *
 * @param text Text being scanned.
 * @returns Disjoint placeholder spans in text order.
 */
function placeholderSpans(text: string): ProtectedSpan[] {
  const spans: ProtectedSpan[] = []
  for (const match of text.matchAll(placeholderRegex())) {
    const start = match.index ?? 0
    spans.push({ start, end: start + match[0].length })
  }
  return spans
}

/** One hit with its rule priority, used while sorting before the merge. */
interface PrioritizedHit extends SecretHit {
  priority: number
}

/**
 * Shannon entropy of one candidate, in bits per character.
 *
 * @param value Candidate token.
 * @returns Entropy; `0` for a token made of one repeated character.
 */
function shannonEntropy(value: string): number {
  const counts = new Map<string, number>()
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    counts.set(character, (counts.get(character) ?? 0) + 1)
  }
  let bits = 0
  for (const count of counts.values()) {
    const probability = count / value.length
    bits -= probability * Math.log2(probability)
  }
  return bits
}

/**
 * Find random-looking credential candidates (design §11.5.1 entropy rule).
 *
 * The text is scanned in bounded windows so one enormous input cannot make the
 * heuristic quadratic; the windows overlap by more than the minimum token
 * length, so a token that straddles a boundary is still seen whole. A candidate
 * must be at least {@link ENTROPY_MIN_CHARS} characters, carry a digit and a
 * letter (prose and most slugs are letter-only) and reach
 * {@link ENTROPY_MIN_BITS} Shannon entropy.
 *
 * Pure hex identifiers also qualify when they are random enough: a 40-character
 * commit hash is indistinguishable from a hex secret, and over-redacting one is
 * the safe side of that trade.
 *
 * @param text Text to scan.
 * @returns Hits ordered as found, before the global priority sort.
 */
function entropyHits(text: string): SecretHit[] {
  const hits: SecretHit[] = []
  const protectedSpans = placeholderSpans(text)
  const overlap = 64
  const step = Math.max(1, ENTROPY_WINDOW_CHARS - overlap)
  for (let windowStart = 0; windowStart < text.length; windowStart += step) {
    const windowEnd = Math.min(text.length, windowStart + ENTROPY_WINDOW_CHARS)
    const window = text.slice(windowStart, windowEnd)
    const regex = new RegExp(ENTROPY_TOKEN.source, 'g')
    let match: RegExpExecArray | null
    while ((match = regex.exec(window)) !== null) {
      const value = match[0]
      if (value.length < ENTROPY_MIN_CHARS) continue
      if (!hasDigitAndLetter(value)) continue
      if (shannonEntropy(value) < ENTROPY_MIN_BITS) continue
      const start = windowStart + match.index
      const end = start + value.length
      // R16e: a placeholder already stands for a vaulted secret and a canonical
      // UUID is an identifier, so neither may be redacted by this heuristic.
      if (CANONICAL_UUID.test(value)) continue
      if (protectedSpans.some((span) => start < span.end && span.start < end)) continue
      hits.push({ pattern: 'high-entropy', start, end, value })
    }
    if (windowEnd >= text.length) break
  }
  return hits
}

/**
 * Find PEM private-key headers without a closing END line.
 *
 * A header that already sits inside a matched span (normally a terminated key
 * block) is skipped, so a complete key is never widened. The remaining header
 * is redacted with everything after it up to {@link MAX_UNTERMINATED_PEM_CHARS}
 * or the end of the text: the key material is below the header, so replacing
 * only the header line would leak it.
 *
 * @param text Text to scan.
 * @param found Hits collected by the regex rules so far.
 * @returns Additional hits, one per unterminated header.
 */
function unterminatedPemHits(text: string, found: readonly SecretHit[]): SecretHit[] {
  const hits: SecretHit[] = []
  const regex = new RegExp(PEM_HEADER.source, 'g')
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const start = match.index
    if (found.some((hit) => hit.start <= start && start < hit.end)) continue
    const end = Math.min(text.length, start + MAX_UNTERMINATED_PEM_CHARS)
    if (end <= start) continue
    hits.push({
      pattern: 'private-key-unterminated',
      start,
      end,
      value: text.slice(start, end),
    })
  }
  return hits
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

  // R16e: a `{{vault:<id>}}` placeholder is already the safe form of a secret.
  // No rule may match inside one, not just the entropy heuristic (whose ids can
  // look like a prefixed credential), so the spans are hoisted out of the rule
  // loop and every candidate that overlaps one is dropped.
  const protectedSpans = placeholderSpans(text)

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
      if (rule.accept !== undefined && !rule.accept(match[0])) continue
      const start = match.index
      const end = start + match[0].length
      if (protectedSpans.some((span) => start < span.end && span.start < end)) continue
      found.push({
        pattern: rule.name,
        start,
        end,
        value: match[0],
        priority,
      })
    }
  }

  // Heuristics run after the pattern pass: the PEM pass needs the spans already
  // found (a terminated block must not be widened) and both are the pricier
  // scans, so they only ever run on one bounded window at a time.
  for (const hit of unterminatedPemHits(text, found)) {
    found.push({ ...hit, priority: SECRET_PATTERNS.length })
  }
  for (const hit of entropyHits(text)) {
    // A candidate that touches a prefix rule is already covered: the token
    // charset includes `=` and `/`, so `key=sk-…` would otherwise swallow the
    // OpenAI hit and rename it `high-entropy`.
    if (found.some((existing) => hit.start < existing.end && existing.start < hit.end)) continue
    found.push({ ...hit, priority: SECRET_PATTERNS.length + 1 })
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
    pattern: OVERFLOW_PATTERN,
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
 * @param context Free-form provenance handed to the hook, never a secret.
 * @returns The placeholder and whether the capture degraded to a marker.
 */
async function capturePlaceholder(
  hook: AutoCaptureHook | undefined,
  hit: SecretHit,
  context?: string,
): Promise<{ placeholder: string; degraded: boolean }> {
  const fallback = `${REDACTED_PREFIX}${hit.pattern}]`
  // The synthetic overflow span stands for everything the 200-hit cap folded
  // together, not for one credential: it is redacted directly and never offered
  // to a vault that could store a blob spanning unrelated text.
  if (hit.pattern === OVERFLOW_PATTERN) return { placeholder: fallback, degraded: false }
  if (hook === undefined) return { placeholder: fallback, degraded: true }
  try {
    const captured = await hook.capture({
      value: hit.value,
      pattern: hit.pattern,
      ...(context === undefined ? {} : { context }),
    })
    if (typeof captured === 'string') {
      const placeholder = captured.trim()
      // A placeholder that echoes the value (or an unbounded blob) is unusable:
      // accepting it would defeat the whole point of the capture.
      if (
        placeholder !== '' &&
        placeholder.length <= MAX_PLACEHOLDER_CHARS &&
        !placeholder.includes(hit.value)
      ) {
        return { placeholder, degraded: false }
      }
    }
  } catch {
    // The hook's rejection is swallowed on purpose: its message may quote the
    // value it was handed, and a vault outage must not fail the turn.
  }
  return { placeholder: fallback, degraded: true }
}

/**
 * Replace every hit with a vault placeholder or a redaction marker.
 *
 * The hook is called once per hit, in text order, and awaited sequentially so
 * the placeholders (and thus the output) are deterministic. Captures are tried
 * only when a hook is supplied; anything else falls back to
 * `[REDACTED:<pattern>]`. The synthetic overflow span produced by the
 * {@link MAX_SECRET_HITS} cap is always redacted directly.
 *
 * The result is a value-free report of the degradation: `degraded` counts the
 * hits whose capture fell back to a marker (a missing or failing hook, or an
 * unusable placeholder), so the caller can emit one warning per batch without
 * ever touching the values themselves.
 *
 * @param text Original text.
 * @param hits Hits from {@link scanSecrets} (or a compatible list).
 * @param hook Optional vault capture used before redaction.
 * @param context Optional provenance handed to every capture. It must not carry
 *   a secret: it is metadata for the vault, not part of the scanned text.
 * @returns The replaced text, the placeholder used for every hit and how many
 *   captures degraded.
 */
export async function replaceSecrets(
  text: string,
  hits: readonly SecretHit[],
  hook?: AutoCaptureHook,
  context?: string,
): Promise<{
  text: string
  placeholders: { pattern: string; placeholder: string }[]
  degraded: number
}> {
  const source = typeof text === 'string' ? text : ''
  const ordered = normalizeHits(source, hits)
  if (ordered.length === 0) return { text: source, placeholders: [], degraded: 0 }

  const parts: string[] = []
  const placeholders: Array<{ pattern: string; placeholder: string }> = []
  let degraded = 0
  let offset = 0
  for (const hit of ordered) {
    parts.push(source.slice(offset, hit.start))
    const captured = await capturePlaceholder(hook, hit, context)
    if (captured.degraded) degraded += 1
    parts.push(captured.placeholder)
    placeholders.push({ pattern: hit.pattern, placeholder: captured.placeholder })
    offset = hit.end
  }
  parts.push(source.slice(offset))
  return { text: parts.join(''), placeholders, degraded }
}

/**
 * Redact every detected secret synchronously, without any vault capture.
 *
 * This is the defence for text that must be made safe without an async hop: an
 * audit detail, a log line, a model prompt built from stored rows, or a memory
 * written through a tool rather than the extraction pipeline. Detection is
 * {@link scanSecrets}, so a value the scanner does not recognize is not hidden
 * here either; that is the scanner's contract, not this helper's.
 *
 * @param text Text that may carry credentials.
 * @param hits Precomputed hits; scanned on demand when omitted.
 * @returns The text with every hit replaced by `[REDACTED:<pattern>]`.
 */
export function redactSecrets(text: string, hits?: readonly SecretHit[]): string {
  const source = typeof text === 'string' ? text : ''
  if (source === '') return source
  const ordered = normalizeHits(source, hits ?? scanSecrets(source))
  if (ordered.length === 0) return source

  const parts: string[] = []
  let offset = 0
  for (const hit of ordered) {
    parts.push(source.slice(offset, hit.start))
    parts.push(`${REDACTED_PREFIX}${hit.pattern}]`)
    offset = hit.end
  }
  parts.push(source.slice(offset))
  return parts.join('')
}
