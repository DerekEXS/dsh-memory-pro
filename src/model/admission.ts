/**
 * Admission for extracted candidates: is the quote something the model was actually given?
 *
 * This replaces the speaker-attribution guard that shipped in v0.5.0. That guard tried to
 * recover who spoke from a text regex over a concatenated fragment, and every hole it had
 * came from that: a label quoted inside a turn, a label cut off by the length budget, an
 * unlabelled turn assumed to be the user. The caller now filters by `role` before building
 * the fragment, so the question here is narrower and answerable: **does the quote appear in
 * the text that was sent?**
 *
 * Two things this deliberately does not do:
 *
 * - It does not try to prove consent. It cannot. A user turn can ask a question, quote the
 *   assistant in order to reject it, or state the opposite of what the candidate claims.
 *   {@link isNonConsentClause} catches the two shapes that actual incidents produced, and is
 *   labelled a heuristic wherever it is used.
 * - It does not demote. A candidate that fails admission is dropped. Demotion was tried in
 *   v0.5.0: the row became `kind='fact'` but the sentence still entered the store and was
 *   injected verbatim, which changed the label and nothing else.
 */
import type { Candidate } from './extractor.ts'
import { hasDecisionEvidence, resolveEvidence } from './evidence.ts'
import type { ExtractionTurn } from './prompts.ts'

/**
 * Clause boundaries used to locate the sentence a quote sits in.
 *
 * Commas are included: "这个可以记住，密码不要记住" is one sentence by full-stop rules and
 * two clauses by meaning, and the force-keep negation check needs the second one.
 */
export const CLAUSE_BOUNDARIES: readonly string[] = [
  '。', '！', '？', '!', '?', '.', '；', ';', '\n', '，', ',', '、',
]

/** Sentence-final punctuation only; a question is a sentence, not a clause. */
const SENTENCE_FINAL: readonly string[] = ['。', '！', '？', '!', '?', '；', ';', '\n']

/**
 * Markers that turn a clause into a question, matched anywhere in the clause.
 *
 * A closed set means this is a filter, not a consent detector. Anything outside it passes:
 * rhetorical questions, indirect speech acts, negation mid-clause, languages not listed.
 * That limit is stated in the design (§6) rather than papered over.
 */
export const QUESTION_MARKERS: readonly string[] = [
  '吗', '呢', '要不要', '是不是', '能不能', '好不好', '可不可以', '是否',
  'shall i', 'should i', 'could you', 'would you', 'do you want', 'should we', 'what about',
]

/**
 * Markers that turn a clause into a question wherever they sit.
 *
 * These are interrogative constructions on their own: "要不要用 journald" asks regardless of what
 * precedes it, and "是否" behaves the same way.
 */
const INTERIOR_QUESTION_MARKERS: readonly string[] = ['要不要', '是不是', '能不能', '好不好', '可不可以', '是否', 'should i', 'should we', 'do you want', 'shall i', 'could you', 'would you', 'what about']

/**
 * Markers that only ask a question at the end of a clause.
 *
 * "吗" and "呢" close a question; in the middle of an assent they do not open one.
 */
const TERMINAL_QUESTION_MARKERS: readonly string[] = ['吗', '呢']

/**
 * Markers that only ask a question when the clause opens with them.
 *
 * "怎么部署你看着办" is an assent that happens to contain "怎么"; substring matching refused it.
 */
const LEADING_QUESTION_MARKERS: readonly string[] = ['怎么', '如何']

/**
 * Markers that make a clause a refusal, matched only at its start.
 *
 * Only at the start because "我同意删，但不接受这个顺序" opens with agreement — scanning the
 * whole clause for a negation word would reject the consent it actually contains.
 */
export const REFUSAL_MARKERS: readonly string[] = [
  '不要', '别', '不想', '拒绝', '不能', '不可', '不必', '勿', '不用', '不需要', '没必要',
  'never', "don't", 'do not', 'no need', 'not going to', 'no,',
]

/**
 * Imperative memory phrases that begin with a negation word but mean the opposite.
 *
 * "别忘了" and "don't forget" are the shipped defaults for the remember trigger, and a naive
 * clause-start check would suppress them — the guard would disable the feature it protects.
 */
export const AFFIRMATIVE_IMPERATIVES: readonly string[] = [
  '别忘了', '别忘记', '不要忘记', '不要忘了',
  "don't forget", 'do not forget', 'never forget',
]

/**
 * Split text on a boundary set, keeping the boundary character attached to its piece.
 *
 * @param text Any text.
 * @param boundaries Characters that end a piece.
 * @returns Pieces in order, trimmed, empties removed.
 */
function splitOn(text: string, boundaries: ReadonlySet<string>): string[] {
  const pieces: string[] = []
  let current = ''
  for (const char of text) {
    current += char
    if (boundaries.has(char)) {
      pieces.push(current.trim())
      current = ''
    }
  }
  const tail = current.trim()
  if (tail !== '') pieces.push(tail)
  return pieces.filter((piece) => piece !== '')
}

/**
 * Split text into clauses, keeping the boundary characters attached to their clause.
 *
 * @param text Any text.
 * @returns Clauses in order, trimmed, empties removed.
 */
export function splitClauses(text: string): string[] {
  return splitOn(text, new Set(CLAUSE_BOUNDARIES))
}

/**
 * Split text into sentences, keeping the boundary characters attached.
 *
 * @param text Any text.
 * @returns Sentences in order, trimmed, empties removed.
 */
export function splitSentences(text: string): string[] {
  return splitOn(text, new Set(SENTENCE_FINAL))
}

/**
 * Whether one clause reads as a question or a prohibition.
 *
 * @param clause Clause text.
 * @returns `true` when the clause matches a non-consent shape.
 */
/**
 * Whether a negation in the same clause sits before the quote.
 *
 * `isNonConsentClause` only looks at how a clause *starts*, and `isNegatedAfter` only looks at
 * what follows the quote. "我不要 journald" falls between them: the refusal word is real, but it
 * is neither first nor last. Measured on the refusal harness, that single gap let three ordinary
 * withdrawals through as decisions.
 *
 * The window is deliberately loose about distance and strict about scope: the negation must be in
 * the same sentence and before the quote, with an affirmative imperative anywhere in the sentence
 * cancelling it
 * ("别忘了" is the remember trigger, not a refusal).
 *
 * @param sentence One sentence that contains the quote.
 * @param quote Verbatim quote from the candidate.
 * @returns `true` when the sentence refuses the quoted thing.
 */
export function isNegatedBeforeQuote(sentence: string, quote: string): boolean {
  const lower = sentence.toLowerCase()
  const index = lower.indexOf(quote.toLowerCase())
  if (index <= 0) return false
  if (AFFIRMATIVE_IMPERATIVES.some((phrase) => lower.includes(phrase.toLowerCase()))) return false
  const prefix = lower.slice(0, index)
  return REFUSAL_MARKERS.some((marker) => prefix.includes(marker))
}

/**
 * Whether one sentence asks a question (v0.8.1, design §6.2).
 *
 * Separate from {@link isNonConsentClause}, which also treats a prohibition as
 * non-consent. Here only the question shape is tested, so a span made purely of
 * questions can be refused even when no single sentence matches a prohibition.
 */
export function isQuestionClause(clause: string): boolean {
  const lower = clause.toLowerCase().trim()
  if (lower === '') return false
  const trimmed = lower.replace(/["'」』\s]+$/u, '')
  if (TERMINAL_QUESTION_MARKERS.some((marker) => trimmed.endsWith(marker))) return true
  if (INTERIOR_QUESTION_MARKERS.some((marker) => trimmed.includes(marker))) return true
  if (LEADING_QUESTION_MARKERS.some((marker) => trimmed.startsWith(marker))) return true
  return trimmed.endsWith('？') || trimmed.endsWith('?')
}

export function isNonConsentClause(clause: string): boolean {
  const lower = clause.toLowerCase().trim()
  if (lower === '') return false
  // "别忘了删除该列" starts with a negation word and asks the reader to do something;
  // treating it as a refusal would suppress the shipped remember-trigger defaults.
  if (AFFIRMATIVE_IMPERATIVES.some((phrase) => lower.startsWith(phrase.toLowerCase()))) {
    return false
  }
  // A bare question mark is the most common way to ask something, and the marker list alone
  // would let "现在删除该列？" through — the incident class exactly. The terminal punctuation is
  // checked separately because it is a property of the sentence, not a word in it.
  // A marker is a question only at the start of the clause or when punctuation closes it.
  // Substring matching anywhere refused an assent that happened to say "怎么部署你看着办".
  const trimmedLower = lower.replace(/["'」』\s]+$/u, '')
  if (TERMINAL_QUESTION_MARKERS.some((marker) => trimmedLower.endsWith(marker))) return true
  if (INTERIOR_QUESTION_MARKERS.some((marker) => trimmedLower.includes(marker))) return true
  if (LEADING_QUESTION_MARKERS.some((marker) => trimmedLower.startsWith(marker))) return true
  // The remaining markers are terminal punctuation, handled below.
  // Interior markers still count when the clause is punctuated as a question; that check is the
  // terminal-mark test below.
  const trimmed = trimmedLower
  if (trimmed.endsWith('？') || trimmed.endsWith('?')) return true
  return REFUSAL_MARKERS.some((marker) => lower.startsWith(marker))
}

/**
 * Whether the text immediately before a match is a negation.
 *
 * This is the force-keep question, and it is a different question from
 * {@link isNonConsentClause}: "密码不要记住" is a refusal whose negation sits in the middle,
 * not at the start, so a clause-start check would read it as consent. The test is what
 * precedes the trigger phrase, not how the clause begins.
 *
 * @param text Full clause text.
 * @param matchIndex Index where the trigger phrase starts.
 * @returns `true` when the prefix ends with a negation word.
 */
export function hasNegatedPrefix(text: string, matchIndex: number): boolean {
  const prefix = text.slice(0, Math.max(0, matchIndex)).toLowerCase().trimEnd()
  if (prefix === '') return false
  return REFUSAL_MARKERS.some((marker) => prefix.endsWith(marker))
}

/**
 * Whether a quote is immediately followed by a negation inside its clause.
 *
 * Covers "你说的「决定删除该列」我不要" — the consent word is quoted and then rejected, so a
 * clause-start check sees only "你说的" and reads it as agreement.
 *
 * @param clause Clause containing the quote.
 * @param quote The quote, already known to appear in `clause`.
 * @returns `true` when a negation follows the quote within the same clause.
 */
export function isNegatedAfter(clause: string, quote: string): boolean {
  const lower = clause.toLowerCase()
  const at = lower.indexOf(quote.toLowerCase())
  if (at < 0) return false
  const tail = lower.slice(at + quote.length)
  return REFUSAL_MARKERS.some((marker) => {
    const nearest = tail.indexOf(marker)
    return nearest >= 0 && nearest <= 6
  })
}

/**
 * Whether any trigger word appears in a non-negated position.
 *
 * This is the force-keep question: "记住这个" asks to remember, "不要记住" does not. The
 * check is on what precedes each match (`hasNegatedPrefix`), so a negation later in the
 * sentence cannot cancel an earlier instruction and vice versa.
 *
 * @param text User text for one turn.
 * @param words Configured trigger words.
 * @returns `true` when at least one trigger appears un-negated.
 */
export function hasAffirmativeTrigger(
  text: string,
  words: readonly string[] | undefined,
): boolean {
  const lower = text.toLowerCase()
  // A question is not an instruction. "需要记住这个吗" contains a trigger word but asks, it does
  // not ask to remember — treating it as one opens the assistant turn on a question, which is the
  // incident shape with the roles reversed.
  if (lower.includes('？') || lower.includes('?')) return false
  if (QUESTION_MARKERS.some((marker) => lower.includes(marker))) return false
  for (const word of words ?? []) {
    const needle = word.trim().toLowerCase()
    if (needle === '') continue
    let from = 0
    for (;;) {
      const at = lower.indexOf(needle, from)
      if (at < 0) break
      if (!hasNegatedPrefix(lower, at)) return true
      from = at + needle.length
    }
  }
  return false
}

/**
 * Every sentence the quoted range of `text` touches.
 *
 * A quote may be a fragment of one sentence, and it may span several — measured on the
 * production store, 30% of stored quotes run past 100 characters with a hard cap of 200, so
 * spanning is the normal case rather than the exception. Judging only "the sentence that
 * contains it" is undefined for those, which is why this returns all of them.
 *
 * @param text Full message text.
 * @param quote Quote to locate; must already be known to appear in `text`.
 * @returns Sentences overlapping the quote, or every sentence when the quote is not found.
 */
export function sentencesSpanning(text: string, quote: string): string[] {
  const sentences = splitSentences(text)
  // Every sentence that contains the quote, found by asking each one rather than by locating the
  // first occurrence in the whole text. The offset walk this replaces compared ranges against a
  // single `indexOf`, so in "shall we use journald? fine, use journald." it matched the question
  // and stopped, and the sentence that actually settled the matter was never examined.
  const needle = quote.toLowerCase()
  const hits = sentences.filter((sentence) => sentence.toLowerCase().includes(needle))
  return hits.length > 0 ? hits : sentences
}

/**
 * Why one candidate was rejected, for tests and logs.
 *
 * @param candidate Extracted candidate.
 * @param messages Messages actually sent to the extractor.
 * @returns A rejection reason, or `null` when the candidate is admitted.
 */
export function admissionRefusal(
  candidate: Candidate,
  messages: readonly ExtractionTurn[],
  options: { explicitlyRequested?: boolean } = {},
): string | null {
  const quote = (candidate.grounding ?? '').trim()
  // Decisions are the authority-bearing kind. Missing evidence is never repaired,
  // inferred from the summary, or demoted to a fact: it is dropped.
  if (!hasDecisionEvidence(candidate.kind, candidate)) return 'decision has no evidence'
  // An empty quote satisfies `String.includes('')` for every message — the one way this
  // check could be trivially defeated, and a branch the parser genuinely produces.
  if (quote === '') return 'no grounding'
  // Second line of defence: a quote from host scaffolding can never become a memory, whatever the
  // collector did or did not filter.
  if (isScaffoldingQuote(quote)) return 'quoted host scaffolding'
  const lower = quote.toLowerCase()
  // Every message that contains the quote, not just the first. Taking the first made the verdict a
  // function of message order: "the assistant proposes X, then the user agrees" is the most common
  // shape of a real decision, and `find` returns the assistant's message in it.
  const hits = messages.filter(
    (message) => typeof message.text === 'string' && message.text.toLowerCase().includes(lower),
  )
  if (hits.length === 0) return 'grounding not in the input'
  if (candidate.kind === 'decision') {
    const evidence = resolveEvidence(candidate)
    // A real quote inside invented context is still not original evidence. The
    // complete decision evidence span must also have been shown to the model.
    if (
      evidence !== undefined &&
      !messages.some(
        (message) =>
          typeof message.text === 'string' &&
          message.text.toLowerCase().includes(evidence.text.toLowerCase()),
      )
    ) {
      return 'decision evidence not in the input'
    }
  }
  const userHits = hits.filter((message) => message.role === 'user')
  const assistantHits = hits.filter((message) => message.role === 'assistant')
  // When the operator lets the extractor see assistant turns, those turns may only support the
  // kinds that describe the conversation. A fact, a preference and a decision all claim something
  // about the real world, and the assistant's own reasoning cannot establish that — which is the
  // incident, one layer down.
  // An explicit "remember this" is the user authorising the assistant turn as a source, so the
  // restriction lifts: without that, asking to remember a finding could never store it.
  // A reality claim may rest on the user's words even when the assistant said them too — the
  // question is whether the person endorsed the claim, not whether the model spoke first.
  // `forceKeep` is the owner saying "remember this", which authorises treating the assistant turn
  // as a source — for a fact. It cannot authorise a `decision`: that kind means the owner settled
  // something, and a request to remember is not a choice.
  const exempt = options.explicitlyRequested === true && candidate.kind !== 'decision'
  if (
    !exempt &&
    REALITY_KINDS.has(candidate.kind) &&
    userHits.length === 0 &&
    assistantHits.length > 0
  ) {
    return `a ${candidate.kind} cannot rest on the assistant's own words`
  }
  // The refusal check applies to every kind that claims something about reality, not only to
  // `decision`. "I do not want journald" was refused as a decision and admitted as a `preference`
  // reading "the user prefers journald" — the same sentence, the opposite meaning, and the
  // inverse claim is the more durable one. `event` and `pattern` are exempt because recording
  // that a refusal happened is itself true.
  if (!REFUSAL_SENSITIVE_KINDS.has(candidate.kind)) return null
  // Run the refusal check on the user's own message, not on whichever message came first: if the
  // assistant proposed the thing and the user answered "I do not want that", the sentence that
  // matters is the user's. The last user hit wins — a later "yes" overrides an earlier "no", and a
  // later "no" withdraws an earlier "yes".
  const deciding = userHits.at(-1)
  if (deciding === undefined) return null
  // The sentence that carries the quote is the one that decides. Taking the first offending
  // sentence across the spanning set refused "shall we use journald? fine, use journald." on its
  // question, even though the sentence after it settles the matter.
  const carrying = sentencesSpanning(deciding.text, quote)
  const offender = carrying.length === 0 ? [] : [carrying[carrying.length - 1]]
  const offending = offender.find(
    (sentence) => isNonConsentClause(sentence) || isNegatedAfter(sentence, quote) || isNegatedBeforeQuote(sentence, quote),
  )
  if (offending !== undefined) return `refused: "${offending.slice(0, 40)}"`
  // v0.8.1 (design §6.2): a span whose every sentence is a question is still a
  // question. A statement after it is what settles the matter and passes.
  if (carrying.length > 0 && carrying.every(isQuestionClause)) {
    return `refused: "${carrying[carrying.length - 1]!.slice(0, 40)}"`
  }
  return null
}

/**
 * Scaffolding the host injects as ordinary user text.
 *
 * The collector filters these by `source.kind` now, which is the real fix. This list is the second
 * line: if a host ever delivers scaffolding without a producer tag, a quote from it still cannot
 * become a memory. Measured on a live store before the fix, these phrases accounted for 14 junk
 * memories and one active `decision` written from a skill description.
 *
 * Only templates that are unambiguously machine-generated belong here. A phrase that a person could
 * plausibly type does not — rejecting those would lose real memories, which is worse than keeping
 * noise.
 */
const SCAFFOLDING_PHRASES: readonly string[] = [
  // The skill catalogue is the producer that actually wrote junk here: one skill description
  // became an active decision and four became preferences. These openers come from its entries
  // and are not phrasing a person would type at the start of a sentence about their own world.
  // Two words, not one: "Use when possible, not always" is a sentence a person writes, while
  // "Use when the user…" is how every skill description opens.
  'use when the ',
  'use when you ',
  'use when a ',
  'use when writing ',
  'use when designing ',
  'use when creating ',
  'use when changing ',
  'use when executing ',
  'use when completing ',
  'use when receiving ',
  'use when encountering ',
  'use when starting ',
  'use when asked ',
  'use when a task ',
  // The two shapes the first pass missed: one skill opens with an emphatic instruction, one with
  // a gerund after "about to". Measured against the four rows the catalogue actually produced.
  'use when about to ',
  'you must use this ',
  'you must use this before',
  'use only when ',
  'use on windows for ',
  'mandatory: execute first',
  'time sampled while preparing turn',
  'browser time zone for this request',
  'elapsed since the preceding',
  'the elapsed time between steps',
  'elapsed time between preceding step context',
  'current runtime context. this snapshot supersedes',
]

/**
 * Whether a quote is host scaffolding rather than something a person wrote.
 *
 * @param quote Verbatim quote from the candidate.
 * @returns `true` when the quote opens with a known template.
 */
export function isScaffoldingQuote(quote: string): boolean {
  const lower = quote.trim().toLowerCase()
  if (lower === '') return false
  // `startsWith`, not `includes`: a person discussing this plugin can legitimately write "the
  // Browser time zone for this request is wrong" — rejecting that would lose a real memory to
  // protect against a template nobody types by accident. The quote has to *be* the template.
  return SCAFFOLDING_PHRASES.some((phrase) => lower.startsWith(phrase))
}

/**
 * Kinds whose whole point is that the statement holds in the real world.
 *
 * A `fact` asserts something about the environment, a `preference` about how the user wants work
 * done, a `decision` that something was settled. All three are claims about reality, so a
 * statement offered only inside a hypothesis cannot honestly wear them.
 */
const REALITY_KINDS: ReadonlySet<string> = new Set([
  'fact',
  'preference',
  'decision',
  // A lesson is a rule derived from a mistake, so it claims the same authority as a fact.
  // An assistant-authored lesson is the incident shape exactly.
  'lesson',
])

/**
 * Kinds whose text is a statement of what the user wants or settled.
 *
 * The refusal check applies to these because the inverse of a refusal is a claim of the same
 * shape and the same durability: "I do not want journald" admitted as "the user prefers journald"
 * is the same sentence meaning the opposite. A `fact` and a `lesson` are excluded — a question can
 * state a constraint that belongs in a fact, and refusing it would lose real knowledge.
 */
const REFUSAL_SENSITIVE_KINDS: ReadonlySet<string> = new Set(['decision', 'preference'])

/**
 * Drop candidates that describe a hypothetical as though it were real.
 *
 * A user writing "假如我是架构师，我会把日志放 journald" has said something real about a world that
 * does not exist. Stored as a `preference` it becomes indistinguishable from one that does, and
 * the next turn reads it back as fact — the same shape as the incident, except the words are the
 * user's own, so a grounding check cannot tell them apart.
 *
 * `event` and `pattern` are exempt: recording "the user explored a hypothetical about logging" is
 * a true statement about the conversation, and refusing it would lose the only useful thing here.
 *
 * @param candidates Candidates that already passed admission.
 * @returns Candidates whose subject is real.
 */
export function withoutConstructedReality(candidates: readonly Candidate[]): Candidate[] {
  return candidates.filter(
    (candidate) => candidate.register !== 'constructed' || !REALITY_KINDS.has(candidate.kind),
  )
}

/**
 * Drop every candidate whose quote cannot be found in the text the model was given.
 *
 * @param candidates Candidates from the extractor.
 * @param messages The exact messages sent to the extractor, after redaction.
 * @returns Candidates that survive admission.
 */
export function admitByGrounding(
  candidates: readonly Candidate[],
  messages: readonly ExtractionTurn[],
  options: { explicitlyRequested?: boolean } = {},
): Candidate[] {
  const kept: Candidate[] = []
  for (const candidate of candidates) {
    if (admissionRefusal(candidate, messages, options) !== null) continue
    const speaker = speakerOf(candidate, messages)
    kept.push({ ...candidate, ...(speaker === undefined ? {} : { basis: speaker }) })
  }
  return kept
}

/**
 * Whose message the candidate's quote was found in.
 *
 * The user's word wins when both contain it: a reality claim is the person endorsing it, and the
 * model repeating it afterwards changes nothing.
 *
 * @param candidate Candidate that already passed admission.
 * @param messages The exact messages sent to the extractor.
 * @returns `user`, `assistant`, or `undefined` when the quote is in neither.
 */
export function speakerOf(
  candidate: Candidate,
  messages: readonly ExtractionTurn[],
): 'user' | 'assistant' | undefined {
  const quote = typeof candidate.grounding === 'string' ? candidate.grounding.trim() : ''
  if (quote === '') return undefined
  const lower = quote.toLowerCase()
  const hits = messages.filter(
    (message) => typeof message.text === 'string' && message.text.toLowerCase().includes(lower),
  )
  if (hits.some((message) => message.role === 'user')) return 'user'
  if (hits.some((message) => message.role === 'assistant')) return 'assistant'
  return undefined
}
