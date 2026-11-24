/**
 * Speaker attribution for extracted candidates.
 *
 * The extraction prompt is told that a `decision` may only be grounded in a user
 * turn, but a prompt rule is discipline, not enforcement — and this system already
 * refuses to trust discipline where it matters (the pool/tier invariant is a
 * database trigger, not a comment). The same standard applies here: a memory that
 * says "decided X" is read back later as consent, so a decision that cannot be
 * attributed to the user must not be storable as one.
 *
 * Measured cost of not having this: in one working session the extractor produced
 * 60 `kind='decision'` rows, most of them the assistant's own technical choices or
 * unanswered proposals. One of them read "decided to delete the half-built
 * visibility column" and was consumed as the owner's approval.
 *
 * The turn text already carries `[user]` / `[assistant]` labels (see
 * `buildExtractionUserText`), so attribution needs no new data: it is a text search
 * over the labelled fragment the extractor saw.
 */
import type { Candidate } from './extractor.ts'

/** Prefix written into `l1` when a decision is demoted. */
export const UNCONFIRMED_PREFIX = '[unconfirmed] '

/** One contiguous labelled span of a turn. */
interface Span {
  /** Speaker label of the span. */
  role: 'user' | 'assistant'
  /** Span text, lowercased for comparison. */
  text: string
}

/**
 * Split a labelled turn fragment into per-speaker spans.
 *
 * Unlabelled text before the first label is treated as `user`: the fragment always
 * starts with the turn that triggered extraction.
 *
 * @param turnText Labelled text from the turn payload.
 * @returns Spans in order, lowercased.
 */
export function speakerSpans(turnText: string): Span[] {
  const spans: Span[] = []
  // Anchor the label to the start of a line. `buildExtractionUserText` always emits
  // `[role] text`, so a label is only ever a delimiter there — while a turn's *content*
  // may legitimately contain the string `[user]`, and this project's conversations do.
  // An unanchored match let an assistant turn quote the label and re-classify the text
  // after it as the user speaking, which is enough to smuggle a decision past the guard.
  const pattern = /(?:^|\n)\[(user|assistant)\][^\S\n]*/gi
  const matches = [...turnText.matchAll(pattern)]
  if (matches.length === 0) {
    const text = turnText.trim()
    return text === '' ? [] : [{ role: 'user', text: text.toLowerCase() }]
  }
  const leading = turnText.slice(0, matches[0]!.index ?? 0).trim()
  if (leading !== '') spans.push({ role: 'user', text: leading.toLowerCase() })
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!
    const start = (match.index ?? 0) + match[0].length
    const end = index + 1 < matches.length ? (matches[index + 1]!.index ?? turnText.length) : turnText.length
    const role = match[1]!.toLowerCase() === 'assistant' ? 'assistant' : 'user'
    spans.push({ role, text: turnText.slice(start, end).trim().toLowerCase() })
  }
  return spans
}

/**
 * Decide whether a quote can be attributed to the user.
 *
 * @param grounding Verbatim quote the extractor supplied, possibly empty.
 * @param spans Labelled spans of the turn.
 * @returns `'user'` when the quote appears in a user span, `'assistant'` when it
 *   appears only in an assistant span, `'unknown'` when it is empty or unfindable.
 */
export function attributionOf(
  grounding: string | undefined,
  spans: readonly Span[],
): 'user' | 'assistant' | 'unknown' {
  const quote = (grounding ?? '').trim().toLowerCase()
  if (quote === '' || spans.length === 0) return 'unknown'
  let inAssistant = false
  for (const span of spans) {
    if (!span.text.includes(quote)) continue
    if (span.role === 'user') return 'user'
    inAssistant = true
  }
  return inAssistant ? 'assistant' : 'unknown'
}

/**
 * Demote every decision that cannot be attributed to the user.
 *
 * A demoted candidate keeps its content and becomes a `fact` whose `l1` starts with
 * {@link UNCONFIRMED_PREFIX}, so the reader can see it is an unconfirmed statement
 * rather than a settled choice. Nothing is dropped: an unanswered proposal is still
 * useful information, it is just not consent.
 *
 * @param candidates Candidates from the extractor.
 * @param turnText Labelled turn fragment the extractor was given.
 * @returns Candidates with every unattributable decision demoted.
 */
export function attributeDecisions(
  candidates: readonly Candidate[],
  turnText: string,
): Candidate[] {
  const spans = speakerSpans(turnText)
  return candidates.map((candidate) => {
    if (candidate.kind !== 'decision') return candidate
    if (attributionOf(candidate.grounding, spans) === 'user') return candidate
    // The prefix goes on `l0`, not `l1`: injection renders only the summary line, so a
    // marker on `l1` is invisible exactly where the demotion matters. Leaving the
    // original text unmarked is what let a demoted "decided to delete …" be read back
    // as a decision — the kind changed, but nothing the reader could see did.
    const summary = candidate.l0.trim()
    const body = candidate.l1.trim()
    return {
      ...candidate,
      kind: 'fact',
      l0: summary.startsWith(UNCONFIRMED_PREFIX) ? candidate.l0 : `${UNCONFIRMED_PREFIX}${summary}`,
      l1: body.startsWith(UNCONFIRMED_PREFIX) ? candidate.l1 : `${UNCONFIRMED_PREFIX}${body}`,
    }
  })
}
