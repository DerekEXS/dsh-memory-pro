/**
 * Two-layer memory primitives (v0.8.0 design §9).
 *
 * SQLite remains the source of truth. This module deliberately has no storage
 * side effects: it creates stable DEC/EVD identifiers, normalises original
 * evidence, builds provenance, and produces auditable summary revisions for the
 * write pipeline in `index.ts` to persist.
 */
import { createHash } from 'node:crypto'
import { newId } from '../util/ids.ts'

/** Stable summary identifier of an important decision. */
export type DecisionId = `DEC-${string}`

/** Stable identifier of an original evidence span. */
export type EvidenceId = `EVD-${string}`

/** Original source text plus the short verbatim quote used for admission. */
export interface OriginalEvidence {
  /** Immutable source evidence, stored in `l2` by the integration layer. */
  text: string
  /** Immutable short verbatim quote, stored in `provenance.grounding`. */
  quote: string
}

/** Model-facing evidence object. Both fields must be copied verbatim. */
export interface EvidenceInput {
  text?: string
  quote?: string
}

/** Legacy and current fields from which evidence can be resolved. */
export interface EvidenceFields {
  evidence?: EvidenceInput
  l2?: string | null
  grounding?: string | null
}

/** Summary fields that may be versioned without changing original evidence. */
export interface MemorySummary {
  l0: string
  l1: string
  tags: readonly string[]
}

/** Provenance fields used by the evidence/summary boundary. */
export interface MemoryProvenance {
  [key: string]: unknown
  evidenceId?: EvidenceId
  decisionId?: DecisionId
  summaryRevision?: number
  summaryOf?: EvidenceId
  summaryModel?: string
  summaryUpdatedAt?: number
  summaryPreviousHash?: string
  needsReview?: boolean
  grounding?: string
  speaker?: 'user' | 'assistant'
}

/** Input accepted by {@link buildMemoryProvenance}. */
export interface BuildMemoryProvenanceInput {
  evidence?: EvidenceInput
  l2?: string | null
  grounding?: string | null
  evidenceId?: EvidenceId
  decisionId?: DecisionId
  summaryRevision?: number
  summaryOf?: EvidenceId
  summaryModel?: string
  summaryUpdatedAt?: number
  summaryPreviousHash?: string
  needsReview?: boolean
  sessionId?: string
  messageIds?: readonly string[]
  speaker?: 'user' | 'assistant'
  [key: string]: unknown
}

/** A stored or candidate memory needed to revise only its summary layer. */
export interface SummaryRevisionSource extends MemorySummary {
  l2?: string | null
  provenance?: unknown
  evidence?: EvidenceInput
  grounding?: string | null
}

/** Input accepted by {@link reviseMemorySummary}. */
export interface ReviseMemorySummaryInput {
  current: SummaryRevisionSource
  next: MemorySummary
  summaryModel: string
  updatedAt?: number
  needsReview?: boolean
}

/** Result consumed by the store's summary-only update path. */
export interface SummaryRevisionResult extends MemorySummary {
  provenance: MemoryProvenance
}

/** Input accepted by {@link buildEvidenceSnippet}. */
export interface EvidenceSnippetInput {
  evidence: EvidenceInput
  evidenceId?: EvidenceId
  decisionId?: DecisionId
  maxChars?: number
}

/** Bounded search result derived from original evidence. */
export interface EvidenceSnippet {
  evidenceId?: EvidenceId
  decisionId?: DecisionId
  snippet: string
}

/** Generate the one-to-one identifiers assigned to an important decision. */
export function createDecisionEvidenceIds(now: number = Date.now()): {
  decisionId: DecisionId
  evidenceId: EvidenceId
} {
  return { decisionId: `DEC-${newId(now)}`, evidenceId: `EVD-${newId(now)}` }
}

/** Generate an optional evidence identifier for an ordinary memory. */
export function createEvidenceId(now: number = Date.now()): EvidenceId {
  return `EVD-${newId(now)}`
}

/** Whether a value is a stored DEC identifier. */
export function isDecisionId(value: unknown): value is DecisionId {
  return typeof value === 'string' && /^DEC-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
}

/** Whether a value is a stored EVD identifier. */
export function isEvidenceId(value: unknown): value is EvidenceId {
  return typeof value === 'string' && /^EVD-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
}

/** Resolve current evidence fields, accepting the pre-v0.8 l2/grounding shape. */
export function resolveEvidence(fields: EvidenceFields): OriginalEvidence | undefined {
  const text = fields.evidence?.text?.trim() || fields.l2?.trim() || ''
  const quote =
    fields.evidence?.quote?.trim() ||
    fields.grounding?.trim() ||
    fields.evidence?.text?.trim() ||
    fields.l2?.trim() ||
    ''
  if (text === '' && quote === '') return undefined
  return { text: text || quote, quote: quote || text }
}

/** Whether a decision has both immutable source text and an admission quote. */
export function hasDecisionEvidence(
  kind: string,
  fields: EvidenceFields,
): boolean {
  if (kind !== 'decision') return true
  const evidence = resolveEvidence(fields)
  return evidence !== undefined && evidence.text !== '' && evidence.quote !== ''
}

/** Decode provenance defensively; corrupt or non-object values become empty. */
export function provenanceRecord(value: unknown): MemoryProvenance {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as MemoryProvenance) }
    : {}
}

/**
 * Build provenance for a new memory without copying the full evidence body.
 *
 * `l2` remains the body container and `grounding` remains the immutable quote.
 * Revision metadata starts at 1 only when evidence exists; legacy evidence-less
 * rows are not made to look versioned or verified.
 */
export function buildMemoryProvenance(
  input: BuildMemoryProvenanceInput = {},
): MemoryProvenance {
  const {
    evidence: _evidence,
    l2: _l2,
    grounding: _grounding,
    evidenceId,
    decisionId,
    summaryRevision,
    summaryOf,
    summaryModel,
    summaryUpdatedAt,
    summaryPreviousHash,
    needsReview,
    ...rest
  } = input
  const resolved = resolveEvidence(input)
  if (evidenceId !== undefined && !isEvidenceId(evidenceId)) {
    throw new Error('evidenceId must be an EVD UUID v7 identifier')
  }
  if (decisionId !== undefined && !isDecisionId(decisionId)) {
    throw new Error('decisionId must be a DEC UUID v7 identifier')
  }
  if (decisionId !== undefined && evidenceId === undefined) {
    throw new Error('a decisionId requires exactly one evidenceId')
  }
  if (decisionId !== undefined && resolved === undefined) {
    throw new Error('a decisionId requires original evidence')
  }
  if (summaryOf !== undefined && summaryOf !== evidenceId) {
    throw new Error('summaryOf must match evidenceId')
  }
  const provenance: MemoryProvenance = { ...rest }

  if (evidenceId !== undefined) provenance.evidenceId = evidenceId
  if (decisionId !== undefined) provenance.decisionId = decisionId
  if (resolved !== undefined) {
    provenance.grounding = resolved.quote
    provenance.summaryRevision =
      summaryRevision === undefined ? 1 : validateRevision(summaryRevision)
    provenance.summaryOf = summaryOf ?? evidenceId
    provenance.summaryUpdatedAt = summaryUpdatedAt ?? Date.now()
    provenance.needsReview = needsReview ?? false
    if (summaryModel !== undefined) provenance.summaryModel = summaryModel
    if (summaryPreviousHash !== undefined) provenance.summaryPreviousHash = summaryPreviousHash
  } else {
    if (summaryRevision !== undefined) provenance.summaryRevision = validateRevision(summaryRevision)
    if (summaryOf !== undefined) provenance.summaryOf = summaryOf
    if (summaryModel !== undefined) provenance.summaryModel = summaryModel
    if (summaryUpdatedAt !== undefined) provenance.summaryUpdatedAt = summaryUpdatedAt
    if (summaryPreviousHash !== undefined) provenance.summaryPreviousHash = summaryPreviousHash
    if (needsReview !== undefined) provenance.needsReview = needsReview
  }
  return provenance
}

/** Hash the versioned summary layer; original evidence is intentionally excluded. */
export function hashMemorySummary(summary: MemorySummary): string {
  const canonical = JSON.stringify({
    l0: summary.l0,
    l1: summary.l1,
    tags: [...summary.tags],
  })
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
}

/**
 * Produce a summary-only revision and its audit metadata.
 *
 * The return value has no `l2`, `grounding`, or evidence-body patch, so callers
 * cannot accidentally overwrite original evidence through this helper. A
 * revision requires an evidenceId and at least one immutable evidence field.
 */
export function reviseMemorySummary(
  input: ReviseMemorySummaryInput,
): SummaryRevisionResult {
  const previous = provenanceRecord(input.current.provenance)
  if (!isEvidenceId(previous.evidenceId)) {
    throw new Error('summary revision requires provenance.evidenceId')
  }
  const evidence = resolveEvidence({
    ...input.current,
    grounding: input.current.grounding ?? previous.grounding,
  })
  if (evidence === undefined || (evidence.text === '' && evidence.quote === '')) {
    throw new Error('summary revision requires immutable original evidence')
  }
  if (typeof input.summaryModel !== 'string' || input.summaryModel.trim() === '') {
    throw new Error('summary revision requires summaryModel')
  }
  const provenance: MemoryProvenance = {
    ...previous,
    summaryRevision: validateRevision((previous.summaryRevision ?? 0) + 1),
    summaryOf: previous.summaryOf ?? previous.evidenceId,
    summaryModel: input.summaryModel.trim(),
    summaryUpdatedAt: input.updatedAt ?? Date.now(),
    summaryPreviousHash: hashMemorySummary(input.current),
    needsReview: input.needsReview ?? previous.needsReview ?? false,
  }
  return {
    l0: input.next.l0,
    l1: input.next.l1,
    tags: [...input.next.tags],
    provenance,
  }
}

/**
 * Guard summary update paths that also receive a full row patch.
 *
 * @throws {Error} when any immutable evidence field or DEC/EVD link changes.
 */
export function assertImmutableEvidence(
  current: SummaryRevisionSource,
  next: SummaryRevisionSource,
): void {
  const before = provenanceRecord(current.provenance)
  const after = provenanceRecord(next.provenance)
  const currentEvidence = resolveEvidence(current)
  const nextEvidence = resolveEvidence(next)
  if (currentEvidence?.text !== nextEvidence?.text || currentEvidence?.quote !== nextEvidence?.quote) {
    throw new Error('original evidence is immutable')
  }
  if (before.grounding !== after.grounding) {
    throw new Error('original evidence is immutable')
  }
  if (before.evidenceId !== after.evidenceId || before.decisionId !== after.decisionId) {
    throw new Error('decision/evidence identifiers are immutable')
  }
}

/** Return a bounded quote/excerpt for search results, never the full body by default. */
export function buildEvidenceSnippet(input: EvidenceSnippetInput): EvidenceSnippet {
  const evidence = resolveEvidence({ evidence: input.evidence })
  const requested = input.maxChars ?? 200
  const maxChars = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 200
  const source = evidence?.quote || evidence?.text || ''
  const snippet = source.length <= maxChars ? source : truncateUtf16(source, maxChars)
  return {
    ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
    snippet,
  }
}

/** Truncate without leaving half of a surrogate pair in a search snippet. */
function truncateUtf16(text: string, max: number): string {
  if (max <= 0) return ''
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

/** Validate a positive revision number. */
function validateRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('summaryRevision must be a positive safe integer')
  }
  return value
}
