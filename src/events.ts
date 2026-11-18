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
import { buildExtractionUserText, type ExtractionTurn } from './model/prompts.ts'
import { normalizeProjectKey } from './util/project-key.ts'

/** One finished turn, ready to be extracted. */
export interface TurnPayload {
  /** Session the turn belongs to; also the debounce key. */
  sessionId: string
  /** Labelled user/assistant text of the turn. */
  text: string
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
    try {
      const result = options.onFlush(payload)
      if (result !== undefined && result !== null && typeof result.then === 'function') {
        void result.catch((error: unknown) => {
          report(error, payload)
        })
      }
    } catch (error) {
      report(error, payload)
    }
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
      if (message.source?.kind === MEMORY_CONTEXT_KIND) continue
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
        turns.push({ role, text })
        const id = nonEmptyString(message.id)
        if (id !== undefined && !messageIds.includes(id)) messageIds.push(id)
      }
      if (turns.length < threshold) return

      const text = buildExtractionUserText({ turns, maxChars }).trim()
      if (text === '') return

      // Only the user's own words may force a write: an assistant's "已记住" or
      // a sentence starting with "Note that" is not an explicit instruction to
      // remember. The extraction text itself still carries every role.
      const userText = turns
        .filter((turn) => turn.role === 'user')
        .map((turn) => turn.text)
        .join('\n')
        .toLowerCase()
      const forceKeep = (deps.triggerWords ?? []).some(
        (word) => word.trim() !== '' && userText.includes(word.toLowerCase()),
      )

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
