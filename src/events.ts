/**
 * Turn assembly and the debounced extraction queue (design §8.1, M3).
 *
 * `agent/turn-stopping` fires once per finished turn, but a session produces
 * many turns per minute and a user/assistant exchange usually spans a couple of
 * them. Extraction is therefore decoupled into two pieces:
 *
 * 1. {@link createTurnCollector} turns one live `agent/turn-stopping` payload
 *    into a self-contained {@link TurnPayload}: the last user message and every
 *    assistant message after it, their ids (provenance) and the session scope
 *    hint. Reading the session is defensive by design — a foreign payload or an
 *    unreadable session must never disturb the turn boundary.
 * 2. {@link createTurnQueue} merges repeated pushes of the same session and
 *    only calls the extractor after a quiet period, so a burst of turns costs
 *    one model call instead of one per turn. Delivery failures are contained:
 *    an extraction that throws is reported and forgotten, never propagated into
 *    the agent loop.
 *
 * The queue and collector know nothing about the model, the database or the
 * DSH context; `src/index.ts` wires their output into the extractor and the
 * store. That keeps the timing rules testable with a fake scheduler and no
 * network.
 */
// Type-only side effect: pulls the `agent/turn-stopping` declaration into this
// program so `src/index.ts` can register the handler against the real payload.
import type {} from '@deepseek-ai/dsh-agent'
import { MEMORY_CONTEXT_KIND } from './constants.ts'
import { hasAffirmativeTrigger } from './model/admission.ts'
import { buildExtractionUserText, type ExtractionTurn } from './model/prompts.ts'
import { normalizeProjectKey } from './util/project-key.ts'

/** One finished turn, ready to be extracted. */
export interface TurnPayload {
  /** Session the turn belongs to; also the debounce key. */
  sessionId: string
  /** Labelled text of the turn, as handed to the extractor. */
  text: string
  /**
   * The messages that actually reached the extractor, after the role filter and the length
   * budget.
   *
   * Admission compares a candidate's quote against this. A quote from a message the budget
   * dropped cannot have been copied from what the model saw, so it must not pass.
   */
  messages: ExtractionTurn[]
  /** Ids of the messages the text came from, in conversation order. */
  messageIds: string[]
  /** DSH agent id, carried into provenance when known. */
  agentId?: string
  /** Scope the turn belongs to; the extraction pipeline derives storage scope from it. */
  scopeHint?: 'user' | 'project'
  /** Project key (session cwd) for a `project`-scoped turn. */
  projectKey?: string
  /**
   * Set when a trigger word (an explicit "remember this") appeared in the turn
   * text: the write path then keeps every candidate of the turn regardless of
   * the extractor's own `keep` verdict.
   */
  forceKeep?: boolean
}

/** The timer functions the queue uses; injectable for deterministic tests. */
export interface TurnQueueScheduler {
  /** Arm one timer; the return value is only passed back to `clearTimeout`. */
  setTimeout: typeof setTimeout
  /** Cancel one timer armed by the matching `setTimeout`. */
  clearTimeout: typeof clearTimeout
}

/** Options accepted by {@link createTurnQueue}. */
export interface TurnQueueOptions {
  /** Quiet period before one session's merged payload is delivered. */
  debounceMs: number
  /** Extract one merged payload; a throw or rejection is contained. */
  onFlush: (payload: TurnPayload) => Promise<void> | void
  /** Timer implementation; defaults to the global `setTimeout`/`clearTimeout`. */
  scheduler?: TurnQueueScheduler
  /** Observe a failed `onFlush` (log, health page); defaults to silence. */
  onError?: (error: unknown, payload: TurnPayload) => void
}

/** Debounced, per-session turn buffer. */
export interface TurnQueue {
  /** Merge one payload into its session's pending entry and (re)arm the timer. */
  push(payload: TurnPayload): void
  /**
   * Deliver one session's pending payload immediately.
   *
   * @param sessionId Session to flush; omitted or `undefined` flushes all.
   */
  flush(sessionId?: string): void
  /** Deliver every pending payload immediately. */
  flushAll(): void
  /** Cancel every timer and drop pending payloads; later pushes are ignored. */
  stop(): void
  /** Number of sessions with a pending payload. */
  size(): number
}

/** One session's buffered turn and its armed timer. */
interface PendingTurn {
  payload: TurnPayload
  timer?: ReturnType<typeof setTimeout>
}

/** Trim a value into a non-empty string, or return `undefined`. */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/** Whether a value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Copy a pushed payload so the queue owns it.
 *
 * The caller may reuse its arrays; the queue merges into its own copy, so
 * aliasing would let one turn mutate another's provenance.
 *
 * @param payload Caller payload.
 * @returns A detached, normalized payload, or `undefined` when unusable.
 */
/** Deduplication key of one extracted message. */
function messageKey(message: ExtractionTurn): string {
  return message.id === undefined || message.id === ''
    ? `${message.role}\u0000${message.text}`
    : `id\u0000${message.id}`
}

/**
 * Copy the messages of a queued payload.
 *
 * @param messages Payload messages, possibly absent on an older entry.
 * @returns A fresh array; empty when there is nothing to copy.
 */
function detachMessages(messages: ExtractionTurn[] | undefined): ExtractionTurn[] {
  const out: ExtractionTurn[] = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const text = typeof message.text === 'string' ? message.text.trim() : ''
    if (text === '') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const id = nonEmptyString(message.id)
    out.push({ role, text, ...(id === undefined ? {} : { id }) })
  }
  return out
}

/**
 * Merge two message lists, first occurrence winning and order preserved.
 *
 * Anonymous messages deduplicate on role and text; messages with an id deduplicate on the id
 * alone, so a re-collected message replaces nothing and a genuinely new one is appended.
 *
 * @param into Earlier list.
 * @param next Later list.
 * @returns Merged list.
 */
function mergeMessages(
  into: ExtractionTurn[] | undefined,
  next: ExtractionTurn[] | undefined,
): ExtractionTurn[] {
  const out = detachMessages(into)
  const seen = new Set(out.map(messageKey))
  for (const message of detachMessages(next)) {
    const key = messageKey(message)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(message)
  }
  return out
}
function detachPayload(payload: TurnPayload): TurnPayload | undefined {
  if (!isRecord(payload)) return undefined
  const sessionId = nonEmptyString(payload.sessionId)
  if (sessionId === undefined) return undefined
  const messageIds: string[] = []
  for (const id of Array.isArray(payload.messageIds) ? payload.messageIds : []) {
    const value = nonEmptyString(id)
    if (value !== undefined && !messageIds.includes(value)) messageIds.push(value)
  }
  const detached: TurnPayload = {
    sessionId,
    text: typeof payload.text === 'string' ? payload.text.trim() : '',
    messages: detachMessages(payload.messages),
    messageIds,
  }
  if (payload.scopeHint === 'user' || payload.scopeHint === 'project') {
    detached.scopeHint = payload.scopeHint
  }
  const agentId = nonEmptyString(payload.agentId)
  if (agentId !== undefined) detached.agentId = agentId
  const projectKey = nonEmptyString(payload.projectKey)
  if (projectKey !== undefined) detached.projectKey = projectKey
  if (payload.forceKeep === true) detached.forceKeep = true
  return detached
}

/**
 * Merge one turn into an existing pending payload.
 *
 * Text accumulates in arrival order; ids are unioned (a payload may repeat an
 * id already counted); the newest non-empty scope, project key and agent id
 * win, because they describe the session at the moment of the last turn.
 *
 * @param into Pending payload owned by the queue.
 * @param next Detached payload of the newest turn.
 */
function mergeInto(into: TurnPayload, next: TurnPayload): void {
  if (next.text !== '') {
    into.text = into.text === '' ? next.text : `${into.text}\n\n${next.text}`
  }
  for (const id of next.messageIds) {
    if (!into.messageIds.includes(id)) into.messageIds.push(id)
  }
  if (next.scopeHint !== undefined) into.scopeHint = next.scopeHint
  if (next.projectKey !== undefined) into.projectKey = next.projectKey
  if (next.agentId !== undefined) into.agentId = next.agentId
  // Merge the per-message set as well as the assembled text: the flush path rebuilds the
  // extractor input from `messages`, so a merge that only concatenated `text` would silently
  // drop the later turn's user message. Admission would then compare quotes against a set that
  // no longer contains what the user just said.
  into.messages = mergeMessages(into.messages, next.messages)
  if (next.forceKeep === true) into.forceKeep = true
}

/**
 * Build the debounced extraction queue.
 *
 * Each push restarts that session's timer (a true debounce: a burst of turns
 * produces one delivery), different sessions never merge, and `flush`/`stop`
 * give the caller deterministic control at unload or in tests. A throwing
 * `onFlush` is reported through `onError` and the queue keeps serving later
 * sessions.
 *
 * @param options Debounce window, delivery callback and optional scheduler.
 * @returns The queue facade.
 */
export function createTurnQueue(options: TurnQueueOptions): TurnQueue {
  const scheduler: TurnQueueScheduler = options.scheduler ?? {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  const delay =
    typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs)
      ? Math.max(0, Math.floor(options.debounceMs))
      : 0
  const pending = new Map<string, PendingTurn>()
  /** Sessions whose delivery is still running. */
  const running = new Set<string>()
  /** Payloads that arrived while their session was busy; at most one per session. */
  const parked = new Map<string, TurnPayload>()
  let stopped = false

  /** Report one delivery failure without letting it escape the queue. */
  function report(error: unknown, payload: TurnPayload): void {
    try {
      options.onError?.(error, payload)
    } catch {
      // A broken error reporter must not become the failure.
    }
  }

  /** Deliver one payload through `onFlush`, containing sync and async throws. */
  function deliver(payload: TurnPayload): void {
    // One delivery per session at a time. Two flushes of one session would both find the turn
    // unrecorded — the pipeline's "already extracted" check runs before an await — and both would
    // write it. A parked payload is delivered when the running one settles; by then the turn is
    // recorded and the pipeline skips it.
    if (running.has(payload.sessionId)) {
      parked.set(payload.sessionId, payload)
      return
    }
    let result: Promise<void> | void
    try {
      result = options.onFlush(payload)
    } catch (error) {
      report(error, payload)
      return
    }
    if (result === undefined || result === null || typeof result.then !== 'function') return
    running.add(payload.sessionId)
    const done = (): void => {
      running.delete(payload.sessionId)
      const next = parked.get(payload.sessionId)
      if (next === undefined) return
      parked.delete(payload.sessionId)
      deliver(next)
    }
    void result.then(done, (error: unknown) => {
      report(error, payload)
      done()
    })
  }

  /** Arm a fresh timer for one session. */
  function schedule(sessionId: string): ReturnType<typeof setTimeout> {
    return scheduler.setTimeout(() => {
      const entry = pending.get(sessionId)
      if (entry === undefined) return
      pending.delete(sessionId)
      deliver(entry.payload)
    }, delay)
  }

  /** Cancel one pending entry's timer without forgetting the entry. */
  function disarm(entry: PendingTurn): void {
    if (entry.timer === undefined) return
    scheduler.clearTimeout(entry.timer)
    entry.timer = undefined
  }

  function push(payload: TurnPayload): void {
    if (stopped) return
    const detached = detachPayload(payload)
    if (detached === undefined) return
    const existing = pending.get(detached.sessionId)
    if (existing !== undefined) {
      disarm(existing)
      mergeInto(existing.payload, detached)
      existing.timer = schedule(detached.sessionId)
      return
    }
    const entry: PendingTurn = { payload: detached }
    entry.timer = schedule(detached.sessionId)
    pending.set(detached.sessionId, entry)
  }

  function flushAll(): void {
    if (stopped) return
    for (const sessionId of [...pending.keys()]) flush(sessionId)
  }

  function flush(sessionId?: string): void {
    if (stopped) return
    if (sessionId === undefined) {
      flushAll()
      return
    }
    const entry = pending.get(sessionId)
    if (entry === undefined) return
    pending.delete(sessionId)
    disarm(entry)
    deliver(entry.payload)
  }

  function stop(): void {
    stopped = true
    for (const entry of pending.values()) disarm(entry)
    pending.clear()
    parked.clear()
  }

  return {
    push,
    flush,
    flushAll,
    stop,
    size: () => pending.size,
  }
}

/** One derived message as the collector consumes it. */
export interface CollectedMessage {
  /** DSH message role; only `user` and `assistant` become extraction text. */
  role: string
  /**
   * Joined visible text of the message, without reasoning or tool blocks.
   * Empty when a user turn carried only an image or a file.
   */
  text: string
  /** Stable message id, used for provenance. */
  id?: string
}

/** Everything one collector reads. */
export interface TurnCollectorDeps {
  /** Queue the assembled payload is pushed into. */
  queue: TurnQueue
  /** `false` keeps the listener registered but makes it a no-op. */
  enabled: boolean
  /** Minimum number of user/assistant messages a turn must carry. */
  minNewMessages: number
  /** Read the agent's derived session history; injected for tests. */
  getMessages(agent: unknown): CollectedMessage[]
  /** Character budget of the assembled text; infinite when omitted. */
  maxChars?: number
  /** Literal phrases that force a turn's candidates to be kept. */
  triggerWords?: readonly string[]
  /**
   * Whether the assistant's own turns may be fed to the extractor.
   *
   * Off by default. When on, those turns are available as evidence, but an admission guard still
   * restricts them to kinds that describe the conversation rather than the world.
   */
  captureAssistant?: boolean
}

/** Structural slice of the live DSH session the collector reads. */
interface SessionLike {
  id?: unknown
  header?: {
    id?: unknown
    cwd?: unknown
    delegationDepth?: unknown
  } | null
  deriveMessages?: () => unknown
}

/** Structural slice of the live DSH agent the collector reads. */
interface AgentLike {
  id?: unknown
  session?: SessionLike | null
}

/** Read the agent out of a turn-stopping payload, tolerating foreign shapes. */
function agentOf(payload: unknown): AgentLike | undefined {
  try {
    if (payload === null || typeof payload !== 'object') return undefined
    const agent = (payload as { agent?: unknown }).agent
    return agent !== null && typeof agent === 'object' ? (agent as AgentLike) : undefined
  } catch {
    return undefined
  }
}

/** Read the session out of an agent, tolerating foreign shapes. */
function sessionOf(agent: AgentLike): SessionLike | undefined {
  try {
    const session = agent.session
    return session !== null && typeof session === 'object' ? session : undefined
  } catch {
    return undefined
  }
}

/** Join the visible text blocks of one message, skipping reasoning and tools. */
function messageText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') {
      parts.push(candidate.text)
    }
  }
  return parts.join('\n')
}

/**
 * Default message reader: flatten the agent's derived session history.
 *
 * Only user and assistant messages are returned. Tool results are dropped
 * because they are often huge and describe what the assistant already saw, and
 * injected memory blocks are dropped because they are memories the plugin wrote
 * earlier — feeding them back would either duplicate themselves or let one bad
 * injection poison new extraction. `text` may be empty: a user message carrying
 * only an image or a file has no visible text, but the collector needs to see it
 * to recognize that this turn has nothing to extract. Any unreadable session
 * yields `[]` instead of throwing into the turn boundary.
 *
 * @param agent Live agent or structural test double.
 * @returns User and assistant messages in conversation order.
 */
export function readAgentMessages(agent: unknown): CollectedMessage[] {
  try {
    if (agent === null || typeof agent !== 'object') return []
    const session = sessionOf(agent as AgentLike)
    if (session === undefined || typeof session.deriveMessages !== 'function') return []
    const raw = session.deriveMessages.call(session)
    if (!Array.isArray(raw)) return []
    const messages: CollectedMessage[] = []
    for (const value of raw) {
      if (value === null || typeof value !== 'object') continue
      const message = value as {
        role?: unknown
        id?: unknown
        content?: unknown
        source?: { kind?: unknown }
      }
      const role = message.role
      if (role !== 'user' && role !== 'assistant') continue
      // The host delivers its own scaffolding as `role: 'user'` messages: timestamps, the skill
      // catalogue, runtime context, subagent notices, compaction checkpoints. Measured on a live
      // session log, many user-role messages were host scaffolding rather than person-authored text — the
      // rest were producers, each tagging itself in `source.kind`.
      //
      // Filtering by role alone therefore fed the extractor the host's own text, and because that
      // text arrived as the user's, it passed both the quote check and the "only user turns"
      // assumption. One skill description became an active `decision`.
      //
      // A message without a source is accepted: test doubles and older hosts do not set one, and
      // rejecting those would silently discard everything rather than filtering scaffolding.
      // The producer tag names the producer, not the role: a typed message carries
      // `kind: 'user'`, a model reply carries `kind: 'model'`.
      const expectedSource = role === 'assistant' ? 'model' : 'user'
      // Defensive per message, like the rest of this reader: a null or non-object `source` must
      // degrade to "no tag" for *this* message. Reading `.kind` off it would throw, and the
      // function-level catch would then return zero messages — losing the whole turn, including
      // the genuine user message in it, over one malformed producer.
      const sourceKind =
        message.source === null || typeof message.source !== 'object'
          ? undefined
          : (message.source as { kind?: unknown }).kind
      if (sourceKind !== undefined && sourceKind !== expectedSource) continue
      const text = messageText(message.content).trim()
      const id = nonEmptyString(message.id)
      messages.push(id === undefined ? { role, text } : { role, text, id })
    }
    return messages
  } catch {
    return []
  }
}

/**
 * Build the `agent/turn-stopping` collector.
 *
 * @param deps Queue, switch, threshold and message reader.
 * @returns The handler registered by `src/index.ts`.
 */
export function createTurnCollector(deps: TurnCollectorDeps): {
  handleTurnStopping(payload: unknown): void
} {
  const threshold =
    typeof deps.minNewMessages === 'number' && Number.isFinite(deps.minNewMessages)
      ? Math.max(1, Math.floor(deps.minNewMessages))
      : 1
  const maxChars = typeof deps.maxChars === 'number' ? deps.maxChars : Number.POSITIVE_INFINITY

  function handleTurnStopping(payload: unknown): void {
    if (deps.enabled === false) return
    try {
      const agent = agentOf(payload)
      if (agent === undefined) return
      const session = sessionOf(agent)
      const sessionId =
        nonEmptyString(session?.id) ?? nonEmptyString(session?.header?.id) ?? undefined
      if (sessionId === undefined) return

      const messages = deps.getMessages(agent)
      if (!Array.isArray(messages)) return

      // The turn starts at the last user message: anything before it belongs to
      // a previous exchange that either was already extracted or is irrelevant.
      let start = -1
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === 'user') {
          start = index
          break
        }
      }
      if (start < 0) return

      // A user turn that carried only an image or a file has no visible text:
      // there is nothing to extract, and falling back to an earlier user message
      // would re-extract the previous exchange under this turn's provenance.
      const newestUser = messages[start]
      if (typeof newestUser?.text !== 'string' || newestUser.text.trim() === '') return

      const turns: ExtractionTurn[] = []
      const messageIds: string[] = []
      for (let index = start; index < messages.length; index += 1) {
        const message = messages[index]
        if (message === null || typeof message !== 'object') continue
        const role = message.role
        if (role !== 'user' && role !== 'assistant') continue
        const text = typeof message.text === 'string' ? message.text.trim() : ''
        if (text === '') continue
        const id = nonEmptyString(message.id)
        turns.push({ role, text, ...(id === undefined ? {} : { id }) })
        if (id !== undefined && !messageIds.includes(id)) messageIds.push(id)
      }
      if (turns.length < threshold) return

      // What the extractor is fed, and what admission compares against, is the same set:
      // the user's own messages, plus this turn's assistant messages only when the user
      // asked to remember them. The assistant's reasoning is context, not a knowledge
      // source — that is the whole fix, and it is decided here rather than reconstructed
      // later from labels inside a single blob of text.
      const turnUserText = turns
        .filter((turn) => turn.role === 'user')
        .map((turn) => turn.text)
        .join('\n')
      // Decided per turn, not per queue entry: a payload may merge several turns during the
      // debounce window, and "记住这个" in an earlier turn must not open the assistant's
      // input for a later one.
      const keepOpen = hasAffirmativeTrigger(turnUserText, deps.triggerWords)
      // `captureAssistant` is off by default: the assistant's replies are context, not a knowledge
      // source. When the operator turns it on, those turns become available as evidence, and the
      // admission guard still restricts them to kinds that describe the conversation.
      const includeAssistant = keepOpen || deps.captureAssistant === true
      const included = includeAssistant ? turns : turns.filter((turn) => turn.role === 'user')
      const built = buildExtractionUserText({ turns: included, maxChars })
      const text = built.text.trim()
      if (text === '') return
      const forceKeep = keepOpen

      const header = session?.header
      const agentId = nonEmptyString(agent.id)
      // The header cwd is the platform's native spelling; the turn carries the
      // canonical project key so extraction, injection and retrieval all address
      // the same project (R14a).
      const rawCwd = nonEmptyString(header?.cwd)
      let projectKey: string | undefined
      if (rawCwd !== undefined) {
        try {
          projectKey = normalizeProjectKey(rawCwd)
        } catch {
          projectKey = undefined
        }
      }
      deps.queue.push({
        sessionId,
        text,
        messages: built.turns,
        messageIds,
        scopeHint: projectKey === undefined ? 'user' : 'project',
        ...(agentId === undefined ? {} : { agentId }),
        ...(projectKey === undefined ? {} : { projectKey }),
        ...(forceKeep ? { forceKeep: true } : {}),
      })
    } catch {
      // Never let one unreadable payload disturb the turn boundary.
    }
  }

  return { handleTurnStopping }
}
