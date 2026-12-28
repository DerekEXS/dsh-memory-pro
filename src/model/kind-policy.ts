/**
 * Which lifecycle operations each memory kind permits.
 *
 * A memory store has to answer two different questions, and answering them with one rule is
 * where this system went wrong twice:
 *
 * - **What happened?** A decision, an incident, a completed migration. These are events. They
 *   are true because they occurred, and a later edit cannot make them untrue — rewriting one
 *   destroys the record of what was believed at the time.
 * - **What is true now?** A preference, a project fact, a working path. These change, and the
 *   change itself is the information.
 *
 * MERGE rewrites the target's text in place, so applying it to the first class silently
 * rewrites history. That is exactly how the incident propagated: a fabricated `decision` was
 * merged into, and its rewritten text kept the old row's authority (`cross-audit` F1).
 *
 * SUPERSEDE is different: it appends a new row and marks the old one as replaced, keeping the
 * whole chain readable. That is legitimate for both classes — a reversal is a new event.
 */
import type { MemoryKind } from '../store/memories.ts'

/** How one kind may be consolidated. */
export interface KindPolicy {
  /**
   * Whether MERGE may rewrite an existing row of this kind.
   *
   * `false` means a duplicate must become its own row instead: two rows saying similar things
   * is recoverable, while one row whose text no longer matches what was recorded is not.
   */
  mergeable: boolean
  /**
   * Whether SUPERSEDE may replace a row of this kind.
   *
   * Always allowed today — a reversal is itself an event, and supersede preserves the chain.
   */
  supersedable: boolean
}

/** Kinds that record something that happened. */
const APPEND_ONLY: ReadonlySet<MemoryKind> = new Set<MemoryKind>(['decision', 'event'])

/**
 * Resolve the consolidation policy of one kind.
 *
 * @param kind Memory kind, or any string from an older document.
 * @returns The policy; unknown kinds are treated as mergeable, which is the old behaviour.
 */
export function kindPolicyOf(kind: string): KindPolicy {
  const known = APPEND_ONLY as ReadonlySet<string>
  if (known.has(kind)) return { mergeable: false, supersedable: true }
  return { mergeable: true, supersedable: true }
}

/**
 * Whether a MERGE into `targetKind` is allowed.
 *
 * @param targetKind The row the merge would rewrite.
 * @returns `true` when merging is permitted.
 */
export function canMergeInto(targetKind: string): boolean {
  return kindPolicyOf(targetKind).mergeable
}