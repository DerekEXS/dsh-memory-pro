/**
 * LLM extraction of memory candidates from one conversation fragment
 * (design §8.1, M3).
 *
 * The module owns exactly one job: turn a JSON response from a model into a
 * validated, bounded list of {@link Candidate}s. Transport, routing, prompting
 * and persistence live elsewhere, so the same parser serves the session-model
 * fallback (`ctx.llm`) and a dedicated provider adapter.
 *
 * Two design decisions are deliberate:
 *
 * 1. **Malformed output is an error, not an empty list.** A response that is
 *    not JSON, or does not carry the documented shape, throws
 *    {@link ExtractionError}. Returning `[]` would make a broken prompt look
 *    like "nothing worth remembering" and hide the failure from the operator;
 *    the caller logs the error and the turn stays untouched.
 * 2. **Every field is bounded before it reaches storage.** The model can emit
 *    arbitrarily long summaries, scores outside `[0, 1]` and duplicate tags;
 *    `l0`/`l1`/`l2`, the score clamp, tag deduplication and the candidate cap
 *    are applied here so downstream code (dedupe, admission, injection) can
 *    trust the shape it receives.
 */
import { estimateTokens } from '../util/token.ts'
import {
  createDecisionEvidenceIds,
  resolveEvidence,
  type DecisionId,
  type EvidenceId,
  type EvidenceInput,
} from './evidence.ts'
import { buildExtractionSystemPrompt } from './prompts.ts'

/** The six memory kinds extraction may produce (design §6). */
export const EXTRACTED_MEMORY_KINDS = [
  'fact',
  'preference',
  'decision',
  'event',
  'lesson',
  'pattern',
] as const

/** One memory kind an extraction response may carry. */
export type MemoryKind = (typeof EXTRACTED_MEMORY_KINDS)[number]

/** One validated memory candidate. */
export interface Candidate {
  /** Memory kind; always one of the six extracted kinds. */
  kind: MemoryKind
  /** One-line summary (≤ {@link MAX_L0_CHARS} characters). */
  l0: string
  /** Structured overview (≤ {@link MAX_L1_CHARS} characters). */
  l1: string
  /** Optional full detail (≤ {@link MAX_L2_CHARS} characters). */
  l2?: string
  /** Original evidence separated from the versioned summary layer. */
  evidence?: EvidenceInput
  /** Stable DEC identifier; assigned to important decisions with evidence. */
  decisionId?: DecisionId
  /** Stable EVD identifier; one-to-one with an important decision's DEC id. */
  evidenceId?: EvidenceId
  /** Usefulness in `[0, 1]`. */
  importance: number
  /** Certainty in `[0, 1]`. */
  confidence: number
  /** At most {@link MAX_TAGS} short, deduplicated keywords. */
  tags: string[]
  /**
   * The extractor's own verdict: `false` marks conversational noise or content
   * that only matters inside the current conversation. An independent field from
   * `kind`; a missing value defaults to `true`.
   */
  keep: boolean
  /** Short verbatim quote from the transcript that supports the memory. */
  grounding?: string
  /**
   * Whose words the grounding rests on: `user` or `assistant`.
   *
   * Set by admission, which is the only place that has the messages. NULL means no verdict — a
   * candidate whose grounding was rejected never reaches storage anyway.
   */
  basis?: 'user' | 'assistant'
  /**
   * Whether the statement is offered as real, or only inside a hypothesis, fiction or roleplay.
   *
   * A user writing "假如我是架构师，我会把日志放 journald" states a preference about a world that
   * does not exist. Stored as a `preference` it becomes indistinguishable from a real one, and
   * the next turn reads it back as fact — the same shape as the incident, with the user's own
   * words rather than the assistant's.
   *
   * Measured from the extractor, so it is a label rather than a structural fact.
   * `withoutConstructedReality` in `admission.ts` acts on it, but a model that omits the field is
   * treated as `real` — so this is defence in depth, not a guarantee.
   */
  register?: 'real' | 'constructed'
}

/** Input of one extraction. */
export interface ExtractInput {
  /** Conversation fragment assembled by the caller. */
  text: string
  /** Session the fragment came from; carried into provenance by the caller. */
  sessionId?: string
  /** Message ids of the fragment, used for the minimum-turn gate and provenance. */
  messageIds?: string[]
}

/**
 * One-shot JSON producer.
 *
 * Implementations must resolve with the raw model text; parsing and validation
 * belong to {@link parseCandidates}. A signal, when supplied, should cancel the
 * underlying model call.
 */
export interface LlmJsonGenerator {
  generate(request: {
    system: string
    user: string
    signal?: AbortSignal
  }): Promise<string>
}

/** Dependencies of {@link createExtractor}. */
export interface ExtractorDeps {
  /** Model caller; normally the `ctx.llm` fallback of `src/index.ts`. */
  generate: LlmJsonGenerator
  /** Extraction tuning resolved from the plugin configuration. */
  config: {
    /** `false` disables extraction without unregistering the pipeline. */
    enabled: boolean
    /** Minimum message count of a fragment that may reach the model. */
    minNewMessages: number
    /** Approximate token budget of the user text. */
    maxInputTokens: number
    /** Maximum candidates kept from one response. */
    maxCandidates: number
  }
}

/** Failure classes of {@link parseCandidates}. */
export type ExtractionErrorCode = 'invalid-json' | 'invalid-shape'

/**
 * A model response the extractor cannot use.
 *
 * The message is built from the failure code plus a short, fixed reason because
 * it is what the host logs: a raw parser message can quote the model output, and
 * a log line is the last place a credential from the conversation should appear.
 * Parser diagnostics that may quote the response live in
 * {@link ExtractionError.detail}, which callers must never log.
 */
export class ExtractionError extends Error {
  /** Failure class of this response. */
  readonly code: ExtractionErrorCode

  /**
   * Parser diagnostics for local debugging (for example the underlying
   * `JSON.parse` message). May quote the model output, so never log it.
   */
  readonly detail?: string

  /**
   * @param code Failure class.
   * @param reason Short, fixed description; the code is prepended to the message.
   * @param options Optional underlying cause and non-logged diagnostics.
   */
  constructor(
    code: ExtractionErrorCode,
    reason: string,
    options: { cause?: unknown; detail?: string } = {},
  ) {
    super(`${code}: ${reason}`, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ExtractionError'
    this.code = code
    this.detail = options.detail
  }
}

/** Character cap of `l0` in the system prompt and in the parser. */
export const MAX_L0_CHARS = 200

/** Character cap of `l1` in the system prompt and in the parser. */
export const MAX_L1_CHARS = 800

/** Character cap of `l2`; a safety bound, not a target. */
export const MAX_L2_CHARS = 4000

/** Maximum number of tags kept per candidate. */
export const MAX_TAGS = 6

/** Character cap of one tag. */
export const MAX_TAG_CHARS = 40

/** Character cap of `grounding`. */
export const MAX_GROUNDING_CHARS = 200

/** Character cap of immutable `evidence.text`; mirrors the `l2` storage bound. */
export const MAX_EVIDENCE_CHARS = MAX_L2_CHARS

/** Score used when the model omits or mis-types a number. */
const DEFAULT_SCORE = 0.5

/** Message returned for a response that carries no JSON object at all. */
const NO_JSON_MESSAGE = 'extraction response contained no JSON object'

/** Message returned for a response whose JSON object cannot be parsed. */
const INVALID_JSON_MESSAGE = 'extraction response was not valid JSON'

/** Describe an arbitrary thrown value for the non-logged `detail` field. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a JSON value is a plain object (not an array or null). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Hard-truncate a text to `max` UTF-16 code units.
 *
 * The cut never splits a surrogate pair: a lone high surrogate would be an
 * invalid character in the prompt and inside the stored memory.
 */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

/** Clamp a model-supplied score into `[0, 1]`, defaulting unusable values. */
function clampScore(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SCORE
  return Math.min(1, Math.max(0, value))
}

/**
 * Index of the `}` that closes the object opened at `start`, if any.
 *
 * String contents and escapes are tracked so braces inside a quoted summary
 * (including an escaped quote) never unbalance the scan. Model prose after the
 * object may itself contain a `}`, which is why the closing index cannot be
 * found with `lastIndexOf`.
 *
 * @param text Raw model output.
 * @param start Index of the opening `{`.
 * @returns Index of the matching `}`, or `undefined` when the object is open.
 */
function balancedEndOf(text: string, start: number): number | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return undefined
}

/** Extract the JSON object from noisy model output. */
function jsonObjectOf(raw: string): unknown {
  const text = typeof raw === 'string' ? raw : ''
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first < 0 || last < first) throw new ExtractionError('invalid-json', NO_JSON_MESSAGE)

  // Prefer the wide slice (it also covers a `{` in leading prose) and fall back
  // to the first balanced span, which is what survives trailing prose carrying
  // its own `}`.
  const spans: Array<readonly [number, number]> = [[first, last]]
  const balanced = balancedEndOf(text, first)
  if (balanced !== undefined && balanced !== last) spans.push([first, balanced])

  let failure: unknown
  for (const [start, end] of spans) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as unknown
    } catch (error) {
      failure = error
    }
  }
  throw new ExtractionError('invalid-json', INVALID_JSON_MESSAGE, {
    cause: failure,
    detail: failure === undefined ? undefined : describe(failure),
  })
}

/**
 * Read the model's `kind` field.
 *
 * @param value Raw field.
 * @param index Position of the candidate, for the error message.
 * @returns The validated kind.
 */
function kindOf(value: unknown, index: number): MemoryKind {
  if (typeof value === 'string' && (EXTRACTED_MEMORY_KINDS as readonly string[]).includes(value)) {
    return value as MemoryKind
  }
  throw new ExtractionError(
    'invalid-shape',
    `memories[${index}].kind must be one of ${EXTRACTED_MEMORY_KINDS.join(', ')}`,
  )
}

/**
 * Read and trim one required text field.
 *
 * @param value Raw field.
 * @param name Field name used in the error message.
 * @param index Position of the candidate.
 * @returns The trimmed text.
 */
function requiredTextOf(value: unknown, name: string, index: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ExtractionError(
      'invalid-shape',
      `memories[${index}].${name} must be a non-empty string`,
    )
  }
  return value.trim()
}

/** Normalize the optional tag list: strings only, trimmed, deduped, bounded. */
function tagsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const tags: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const tag = truncate(entry.trim(), MAX_TAG_CHARS)
    if (tag === '') continue
    // Deduplicate after truncation: two long tags that converge on the same
    // 40-character prefix are the same tag to every consumer.
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

/**
 * Validate and normalize one `memories[]` entry.
 *
 * Identity fields (`kind`, `l0`, `l1`) are strict: a response that cannot name
 * what it remembered is not usable. Optional fields are tolerant: a missing
 * score falls back to the neutral value, a wrongly typed tag is dropped, and
 * empty optional text is treated as absent.
 *
 * @param value Raw entry.
 * @param index Position of the entry, for the error message.
 * @returns The normalized candidate.
 */
function candidateOf(value: unknown, index: number): Candidate {
  if (!isRecord(value)) {
    throw new ExtractionError('invalid-shape', `memories[${index}] must be an object`)
  }
  const candidate: Candidate = {
    kind: kindOf(value.kind, index),
    l0: truncate(requiredTextOf(value.l0, 'l0', index), MAX_L0_CHARS),
    l1: truncate(requiredTextOf(value.l1, 'l1', index), MAX_L1_CHARS),
    importance: clampScore(value.importance),
    confidence: clampScore(value.confidence),
    tags: tagsOf(value.tags),
    // No warning channel here (ExtractionError.detail is never logged), so a
    // missing or mis-typed value simply defaults to admitting the candidate.
    keep: typeof value.keep === 'boolean' ? value.keep : true,
  }

  const l2 = typeof value.l2 === 'string' ? value.l2.trim() : ''
  if (l2 !== '') candidate.l2 = truncate(l2, MAX_L2_CHARS)

  const rawEvidence = isRecord(value.evidence)
    ? {
        ...(typeof value.evidence.text === 'string' ? { text: value.evidence.text } : {}),
        ...(typeof value.evidence.quote === 'string' ? { quote: value.evidence.quote } : {}),
      }
    : undefined
  const resolved = resolveEvidence({
    ...(rawEvidence === undefined ? {} : { evidence: rawEvidence }),
    ...(l2 === '' ? {} : { l2 }),
    ...(typeof value.grounding === 'string' ? { grounding: value.grounding } : {}),
  })
  if (resolved !== undefined) {
    candidate.evidence = {
      text: truncate(resolved.text, MAX_EVIDENCE_CHARS),
      quote: truncate(resolved.quote, MAX_GROUNDING_CHARS),
    }
    candidate.grounding = candidate.evidence.quote
    // Evidence is also the immutable l2 body. Legacy l2 remains authoritative
    // when supplied; a legacy quote-only candidate retains that minimal body.
    if (l2 === '') candidate.l2 = candidate.evidence.text
  }

  // The model never invents identifiers. Important decisions admitted by the
  // parser receive a fresh one-to-one DEC/EVD pair; evidence-less decisions are
  // left unnumbered and are conservatively rejected by admission.
  if (candidate.kind === 'decision' && candidate.keep && candidate.evidence !== undefined) {
    Object.assign(candidate, createDecisionEvidenceIds())
  }

  // Absent means the model did not classify the register. Treated as `real`, matching the
  // behaviour before the field existed, so an older model cannot silently drop everything.
  if (value.register === 'constructed') candidate.register = 'constructed'
  else candidate.register = 'real'

  return candidate
}

/**
 * Resolve the candidate cap; a non-finite value means "no cap".
 *
 * @param maxCandidates Caller-supplied cap.
 * @returns A non-negative integer or `Infinity`.
 */
function candidateLimitOf(maxCandidates: number | undefined): number {
  if (typeof maxCandidates !== 'number' || !Number.isFinite(maxCandidates)) {
    return Number.POSITIVE_INFINITY
  }
  return Math.max(0, Math.floor(maxCandidates))
}

/**
 * Parse and normalize a raw extraction response.
 *
 * Markdown fences and surrounding prose are tolerated: the parser first tries
 * the whole first-`{`-to-last-`}` slice and then the first balanced object, so a
 * trailing explanation that contains a `}` does not corrupt the payload.
 * Everything after that is strict: an absent `memories` array, an unknown kind,
 * or a missing summary throws {@link ExtractionError} rather than silently
 * dropping content. Every entry is validated before the cap is applied, so a
 * malformed entry the cap would have dropped still rejects the response.
 *
 * @param raw Raw model text.
 * @param maxCandidates Maximum candidates to keep; omitted means no cap.
 * @returns Validated candidates in response order, deduplicated by `l0`.
 * @throws {ExtractionError} `invalid-json` or `invalid-shape`.
 */
export function parseCandidates(raw: string, maxCandidates?: number): Candidate[] {
  const limit = candidateLimitOf(maxCandidates)

  const payload = jsonObjectOf(raw)
  if (!isRecord(payload) || !Array.isArray(payload.memories)) {
    throw new ExtractionError(
      'invalid-shape',
      'extraction response must be a JSON object with a "memories" array',
    )
  }

  // Validate the whole response first: silently ignoring an entry past the cap
  // would hide a broken prompt behind a plausible-looking partial result.
  const validated: Candidate[] = []
  for (let index = 0; index < payload.memories.length; index += 1) {
    validated.push(candidateOf(payload.memories[index], index))
  }
  // A zero cap is an explicit opt-out: the response is still validated above,
  // but no candidate is returned.
  if (limit === 0) return []

  const candidates: Candidate[] = []
  const seen = new Set<string>()
  for (const candidate of validated) {
    // `l0` is the identity of a candidate here: the LLM often repeats the same
    // statement in two kinds, and storing both would only create dedupe work.
    const key = candidate.l0.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(candidate)
    if (candidates.length >= limit) break
  }
  return candidates
}

/**
 * Keep the newest part of a text that fits an approximate token budget.
 *
 * Binary search over the start offset: {@link estimateTokens} never grows when
 * characters are removed from the front, so the fit is monotone. The returned
 * suffix never exceeds the budget and is a contiguous tail of the input, so the
 * model still sees the end of the conversation (the part carrying conclusions
 * and corrections) rather than its beginning.
 *
 * @param text Conversation fragment.
 * @param maxInputTokens Approximate budget; non-positive or non-finite disables it.
 * @returns The fragment itself when it fits, otherwise a tail suffix.
 */
function boundUserText(text: string, maxInputTokens: number): string {
  if (
    typeof maxInputTokens !== 'number' ||
    !Number.isFinite(maxInputTokens) ||
    maxInputTokens <= 0
  ) {
    return text
  }
  if (estimateTokens(text) <= maxInputTokens) return text

  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (estimateTokens(text.slice(middle)) <= maxInputTokens) high = middle
    else low = middle + 1
  }
  // Never start on the low half of a surrogate pair: a lone surrogate would be
  // a broken character in the prompt and in the model's reply.
  const code = text.charCodeAt(low)
  const start = low > 0 && code >= 0xdc00 && code <= 0xdfff ? low + 1 : low
  return text.slice(start)
}

/**
 * Build the extractor.
 *
 * Construction performs no I/O and resolves no provider; the generator is only
 * called by {@link Extractor.extract}.
 *
 * @param deps Generator and resolved extraction tuning.
 * @returns The extractor facade.
 */
export function createExtractor(deps: ExtractorDeps): {
  extract(input: ExtractInput, opts?: { signal?: AbortSignal }): Promise<Candidate[]>
} {
  const minNewMessages =
    typeof deps.config.minNewMessages === 'number' && Number.isFinite(deps.config.minNewMessages)
      ? Math.max(0, Math.floor(deps.config.minNewMessages))
      : 0

  async function extract(
    input: ExtractInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<Candidate[]> {
    if (deps.config.enabled === false) return []
    // A configured cap of zero is an explicit opt-out: there is nothing a model
    // call could contribute.
    if (candidateLimitOf(deps.config.maxCandidates) === 0) return []
    const text = typeof input?.text === 'string' ? input.text.trim() : ''
    if (text === '') return []

    // The caller (the turn collector) already gates on message count; this is a
    // second, cheap guard for direct callers that supply the ids they used.
    const messageIds = Array.isArray(input.messageIds)
      ? input.messageIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : []
    if (minNewMessages > 0 && messageIds.length > 0 && messageIds.length < minNewMessages) {
      return []
    }

    const request: { system: string; user: string; signal?: AbortSignal } = {
      system: buildExtractionSystemPrompt(deps.config.maxCandidates),
      user: boundUserText(text, deps.config.maxInputTokens),
    }
    if (opts.signal !== undefined) request.signal = opts.signal

    const response = await deps.generate.generate(request)
    try {
      return parseCandidates(response, deps.config.maxCandidates)
    } catch (error) {
      if (!(error instanceof ExtractionError) || error.code !== 'invalid-json') throw error
      // One repair attempt: a provider can occasionally wrap the JSON in prose
      // or truncate it; a stricter second ask is cheaper than losing the turn.
      const repaired = await deps.generate.generate({
        system: `${request.system}\n\nIMPORTANT: the previous answer was not valid JSON. Return ONLY one JSON object with a "memories" array, no prose and no markdown fences.`,
        user: request.user,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      return parseCandidates(repaired, deps.config.maxCandidates)
    }
  }

  return { extract }
}
