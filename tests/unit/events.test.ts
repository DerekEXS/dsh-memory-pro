import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createTurnCollector,
  createTurnQueue,
  readAgentMessages,
  type TurnPayload,
  type TurnQueue,
} from '../../src/events.ts'

/** Timer handle of the fake scheduler; opaque to the queue. */
type FakeHandle = ReturnType<typeof setTimeout>

/** A `setTimeout`/`clearTimeout` pair a test controls explicitly. */
interface FakeScheduler {
  readonly setTimeout: typeof setTimeout
  readonly clearTimeout: typeof clearTimeout
  /** Number of armed timers. */
  readonly pendingCount: number
  /** Handles cleared so far, in order. */
  readonly cleared: readonly FakeHandle[]
  /** Fire every armed timer once, in arming order. */
  runAll(): void
}

/**
 * Build a scheduler whose timers only run when the test says so.
 *
 * @returns The scheduler and its observable timer bookkeeping.
 */
function createFakeScheduler(): FakeScheduler {
  let nextId = 1
  const timers = new Map<number, () => void>()
  const cleared: FakeHandle[] = []

  const setTimeoutFake = ((callback: () => void) => {
    const id = nextId
    nextId += 1
    timers.set(id, callback)
    return id as unknown as FakeHandle
  }) as unknown as typeof setTimeout

  const clearTimeoutFake = ((handle: FakeHandle) => {
    const id = handle as unknown as number
    cleared.push(handle)
    timers.delete(id)
  }) as unknown as typeof clearTimeout

  return {
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    get pendingCount() {
      return timers.size
    },
    get cleared() {
      return cleared
    },
    runAll() {
      const callbacks = [...timers.values()]
      timers.clear()
      for (const callback of callbacks) callback()
    },
  }
}

/** Collect flushed payloads and expose the scheduler the queue uses. */
function setupQueue(options: {
  debounceMs?: number
  onFlush?: (payload: TurnPayload) => Promise<void> | void
  onError?: (error: unknown, payload: TurnPayload) => void
} = {}): {
  queue: TurnQueue
  scheduler: FakeScheduler
  flushes: TurnPayload[]
} {
  const scheduler = createFakeScheduler()
  const flushes: TurnPayload[] = []
  const queue = createTurnQueue({
    debounceMs: options.debounceMs ?? 3000,
    onFlush: options.onFlush ?? ((payload) => {
      flushes.push(payload)
    }),
    onError: options.onError,
    scheduler,
  })
  return { queue, scheduler, flushes }
}

/** A queue stand-in that records what a collector pushes. */
function recordingQueue(): TurnQueue & { readonly pushes: TurnPayload[] } {
  const pushes: TurnPayload[] = []
  const queue = {
    push(payload: TurnPayload) {
      pushes.push(payload)
    },
    flush() {},
    flushAll() {},
    stop() {},
    size: () => pushes.length,
  }
  return Object.assign(queue, { pushes })
}

test('queue merges repeated pushes of one session into one flush', () => {
  const { queue, scheduler, flushes } = setupQueue()

  queue.push({ sessionId: 's1', text: 'first', messages: [], messageIds: ['m1'], scopeHint: 'user' })
  assert.equal(scheduler.pendingCount, 1)
  queue.push({
    sessionId: 's1',
    text: 'second',
    messages: [],
    messageIds: ['m2', 'm1'],
    scopeHint: 'project',
    projectKey: 'E:/repo',
  })
  assert.equal(scheduler.pendingCount, 1, 'the debounce timer is reset, not duplicated')
  assert.equal(scheduler.cleared.length, 1)
  assert.equal(queue.size(), 1)

  scheduler.runAll()

  assert.equal(flushes.length, 1)
  assert.equal(flushes[0].text, 'first\n\nsecond')
  assert.deepEqual(flushes[0].messageIds, ['m1', 'm2'])
  assert.equal(flushes[0].scopeHint, 'project')
  assert.equal(flushes[0].projectKey, 'E:/repo')
  assert.equal(queue.size(), 0)
})

test('a debounce merge keeps the trigger-word bypass of a later turn', () => {
  const { queue, scheduler, flushes } = setupQueue()

  queue.push({ sessionId: 's1', text: 'first', messages: [], messageIds: ['m1'] })
  queue.push({ sessionId: 's1', text: 'second', messages: [], messageIds: ['m2'], forceKeep: true })

  scheduler.runAll()

  assert.equal(flushes.length, 1)
  assert.equal(flushes[0].text, 'first\n\nsecond')
  assert.equal(
    flushes[0].forceKeep,
    true,
    'forceKeep survives both payload detachment and the debounce merge',
  )
})

test('queue flushes each session separately', () => {
  const { queue, scheduler, flushes } = setupQueue()

  queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: ['m1'] })
  queue.push({ sessionId: 's2', text: 'two', messages: [], messageIds: ['m2'] })
  assert.equal(scheduler.pendingCount, 2)

  scheduler.runAll()

  assert.deepEqual(
    flushes.map((payload) => payload.sessionId),
    ['s1', 's2'],
  )
  assert.deepEqual(
    flushes.map((payload) => payload.text),
    ['one', 'two'],
  )
})

test('flush(sessionId) fires immediately and cancels its timer', () => {
  const { queue, scheduler, flushes } = setupQueue()

  queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: [] })
  queue.flush('s1')

  assert.equal(flushes.length, 1, 'the flush is synchronous')
  assert.equal(scheduler.pendingCount, 0)
  assert.equal(scheduler.cleared.length, 1)

  scheduler.runAll()
  assert.equal(flushes.length, 1, 'the cancelled timer never fires')
  assert.equal(queue.size(), 0)
})

test('flush() and flushAll() drain every pending session', () => {
  const first = setupQueue()
  first.queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: [] })
  first.queue.push({ sessionId: 's2', text: 'two', messages: [], messageIds: [] })
  first.queue.flush()
  assert.equal(first.flushes.length, 2)
  assert.equal(first.scheduler.pendingCount, 0)

  const second = setupQueue()
  second.queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: [] })
  second.queue.push({ sessionId: 's2', text: 'two', messages: [], messageIds: [] })
  second.queue.flushAll()
  assert.equal(second.flushes.length, 2)
  assert.equal(second.scheduler.pendingCount, 0)
})

test('flush of an unknown session is a no-op', () => {
  const { queue, scheduler, flushes } = setupQueue()
  queue.flush('missing')
  assert.equal(flushes.length, 0)
  assert.equal(scheduler.pendingCount, 0)
})

test('stop() clears every timer and drops pending work', () => {
  const { queue, scheduler, flushes } = setupQueue()

  queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: [] })
  queue.push({ sessionId: 's2', text: 'two', messages: [], messageIds: [] })
  queue.stop()

  assert.equal(scheduler.pendingCount, 0)
  assert.equal(queue.size(), 0)
  scheduler.runAll()
  assert.equal(flushes.length, 0)
})

test('a throwing onFlush is reported and does not break later flushes', () => {
  let call = 0
  const errors: unknown[] = []
  const { queue, scheduler, flushes } = setupQueue({
    onError: (error) => {
      errors.push(error)
    },
    onFlush: (payload) => {
      call += 1
      if (call === 1) throw new Error('boom')
      flushes.push(payload)
    },
  })

  queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: [] })
  queue.push({ sessionId: 's2', text: 'two', messages: [], messageIds: [] })
  scheduler.runAll()

  assert.equal(call, 2, 'both flushes were attempted')
  assert.equal(errors.length, 1)
  assert.equal(flushes.length, 1, 'the healthy flush still ran')
  assert.equal(queue.size(), 0)

  queue.push({ sessionId: 's3', text: 'three', messages: [], messageIds: [] })
  scheduler.runAll()
  assert.equal(call, 3)
  assert.equal(flushes.length, 2)
})

test('a rejecting async onFlush is contained', async () => {
  const errors: unknown[] = []
  const delivered: string[] = []
  const queue = createTurnQueue({
    debounceMs: 0,
    onFlush: async (payload) => {
      if (payload.sessionId === 's1') throw new Error('async boom')
      delivered.push(payload.sessionId)
    },
    onError: (error) => {
      errors.push(error)
    },
  })
  try {
    queue.push({ sessionId: 's1', text: 'one', messages: [], messageIds: [] })
    queue.push({ sessionId: 's2', text: 'two', messages: [], messageIds: [] })
    await new Promise((resolve) => setTimeout(resolve, 30))
  } finally {
    queue.stop()
  }

  assert.equal(errors.length, 1)
  assert.deepEqual(delivered, ['s2'])
})

/** Structural fake of the live DSH agent/session the collector reads. */
interface FakeAgent {
  id: string
  session: {
    id?: string
    header: { id?: string; delegationDepth?: number; cwd?: string }
    deriveMessages(): unknown[]
  }
}

/**
 * Build a fake agent around raw derived-message values.
 *
 * @param options Session identity, header fields and the derived history.
 * @returns A structurally valid agent test double.
 */
function fakeAgent(
  options: {
    sessionId?: string
    headerId?: string
    delegationDepth?: number
    cwd?: string
    messages?: unknown[]
  } = {},
): FakeAgent {
  const header: FakeAgent['session']['header'] = {}
  if (options.headerId !== undefined) header.id = options.headerId
  if (options.delegationDepth !== undefined) header.delegationDepth = options.delegationDepth
  if (options.cwd !== undefined) header.cwd = options.cwd
  const session: FakeAgent['session'] = {
    header,
    deriveMessages: () => options.messages ?? [],
  }
  if (options.sessionId !== undefined) session.id = options.sessionId
  return { id: 'agent-1', session }
}

/** One derived message as the session class returns it. */
function message(role: string, text: string, id: string, source?: { kind: string }): unknown {
  return { id, role, content: [{ type: 'text', text }], ...(source === undefined ? {} : { source }) }
}

test('collector builds this turn from the last user message onward', () => {
  const queue = recordingQueue()
  const messages = [
    { role: 'user', text: 'first', id: 'm1' },
    { role: 'assistant', text: 'answer one', id: 'm2' },
    { role: 'user', text: 'second', id: 'm3' },
    { role: 'assistant', text: 'answer two', id: 'm4' },
    { role: 'tool', text: 'large tool output', id: 'm5' },
  ]
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    getMessages: () => messages,
  })

  collector.handleTurnStopping({ agent: fakeAgent({ sessionId: 'session-1' }), turn: 1 })

  assert.equal(queue.pushes.length, 1)
  const payload = queue.pushes[0]
  assert.equal(payload.sessionId, 'session-1')
  // v0.5.1: the extractor is fed the user's own turn only. The assistant's answer is\n    // context, not a knowledge source — that is the whole fix.\n    assert.equal(payload.text, '[user] second')\n    assert.deepEqual(payload.messages.map((m) => m.role), ['user'])
  assert.deepEqual(payload.messageIds, ['m3', 'm4'])
  assert.equal(payload.scopeHint, 'user')
  assert.equal(payload.agentId, 'agent-1')
  assert.equal(payload.projectKey, undefined)
})

test('collector marks a delegated session as project scope', () => {
  const queue = recordingQueue()
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    getMessages: () => [
      { role: 'user', text: 'do the task', id: 'm1' },
      { role: 'assistant', text: 'done', id: 'm2' },
    ],
  })

  collector.handleTurnStopping({
    agent: fakeAgent({ sessionId: 'child-1', delegationDepth: 1, cwd: 'E:\\repo' }),
    turn: 2,
  })

  assert.equal(queue.pushes.length, 1)
  assert.equal(queue.pushes[0].scopeHint, 'project')
  assert.equal(
    queue.pushes[0].projectKey,
    'e:/repo',
    'the header cwd is canonicalized before it reaches extraction (R14a)',
  )
})

test('a main session with a cwd writes project-scoped memories', () => {
  const queue = recordingQueue()
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    getMessages: () => [
      { role: 'user', text: 'decide this', id: 'm1' },
      { role: 'assistant', text: 'decided', id: 'm2' },
    ],
  })

  collector.handleTurnStopping({
    agent: fakeAgent({ sessionId: 'main-1', cwd: 'E:\\repo' }),
    turn: 1,
  })

  assert.equal(queue.pushes[0].scopeHint, 'project', '主会话有 cwd 就是项目作用域')
  assert.equal(queue.pushes[0].projectKey, 'e:/repo')
})

test('collector derives the same project key from every cwd spelling', () => {
  const spellings = ['E:\\repo', 'E:/repo/', 'e://repo//']
  for (const cwd of spellings) {
    const queue = recordingQueue()
    const collector = createTurnCollector({
      queue,
      enabled: true,
      minNewMessages: 2,
      getMessages: () => [
        { role: 'user', text: 'do the task', id: 'm1' },
        { role: 'assistant', text: 'done', id: 'm2' },
      ],
    })
    collector.handleTurnStopping({
      agent: fakeAgent({ sessionId: 'child-1', delegationDepth: 1, cwd }),
      turn: 2,
    })
    assert.equal(queue.pushes[0].projectKey, 'e:/repo', `spelling ${cwd}`)
  }
})

test('collector falls back to the session header id', () => {
  const queue = recordingQueue()
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    getMessages: () => [
      { role: 'user', text: 'hello', id: 'm1' },
      { role: 'assistant', text: 'hi', id: 'm2' },
    ],
  })

  collector.handleTurnStopping({ agent: fakeAgent({ headerId: 'header-1' }), turn: 1 })

  assert.equal(queue.pushes.length, 1)
  assert.equal(queue.pushes[0].sessionId, 'header-1')
})

test('collector does not push below minNewMessages', () => {
  const queue = recordingQueue()
  const messages = [{ role: 'user', text: 'only the prompt', id: 'm1' }]
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    getMessages: () => messages,
  })

  collector.handleTurnStopping({ agent: fakeAgent({ sessionId: 's1' }), turn: 1 })
  assert.equal(queue.pushes.length, 0)

  const permissive = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 1,
    getMessages: () => messages,
  })
  permissive.handleTurnStopping({ agent: fakeAgent({ sessionId: 's1' }), turn: 1 })
  assert.equal(queue.pushes.length, 1, 'one message passes a threshold of one')
})

test('collector does nothing when disabled or given a foreign payload', () => {
  const queue = recordingQueue()
  const disabled = createTurnCollector({
    queue,
    enabled: false,
    minNewMessages: 1,
    getMessages: () => [
      { role: 'user', text: 'hello', id: 'm1' },
      { role: 'assistant', text: 'hi', id: 'm2' },
    ],
  })
  disabled.handleTurnStopping({ agent: fakeAgent({ sessionId: 's1' }), turn: 1 })
  assert.equal(queue.pushes.length, 0)

  const enabled = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 1,
    getMessages: () => [],
  })
  enabled.handleTurnStopping(null)
  enabled.handleTurnStopping({})
  enabled.handleTurnStopping({ agent: null })
  assert.equal(queue.pushes.length, 0)
})

test('collector truncates the collected text to maxChars', () => {
  const queue = recordingQueue()
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    maxChars: 25,
    getMessages: () => [
      { role: 'user', text: 'u'.repeat(100), id: 'm1' },
      { role: 'assistant', text: 'a'.repeat(100), id: 'm2' },
    ],
  })

  collector.handleTurnStopping({ agent: fakeAgent({ sessionId: 's1' }), turn: 1 })

  assert.equal(queue.pushes.length, 1)
  assert.ok(queue.pushes[0].text.length <= 25)
})

test('a text-less user turn is skipped and the next turn starts after it', () => {
  const queue = recordingQueue()
  const messages: unknown[] = [
    message('user', 'first prompt', 'u1'),
    message('assistant', 'answer one', 'a1'),
    // An image-only turn: a real user message whose visible text is empty.
    { id: 'u2', role: 'user', content: [{ type: 'image', attachment: 'sha256:abc' }] },
    message('assistant', 'answer two', 'a2'),
  ]
  const agent = fakeAgent({ sessionId: 's1', messages })
  const collector = createTurnCollector({
    queue,
    enabled: true,
    minNewMessages: 2,
    getMessages: readAgentMessages,
  })

  collector.handleTurnStopping({ agent, turn: 2 })
  assert.equal(queue.pushes.length, 0, 'an image-only turn carries no text to extract')

  messages.push(
    message('user', 'next prompt', 'u3'),
    message('assistant', 'next answer', 'a3'),
  )
  collector.handleTurnStopping({ agent, turn: 3 })

  assert.equal(queue.pushes.length, 1)
  // v0.5.1: only the user's message reaches the extractor by default.\n    assert.equal(queue.pushes[0].text, '[user] next prompt')\n    assert.deepEqual(queue.pushes[0].messages.map((m) => m.role), ['user'])
  assert.deepEqual(
    queue.pushes[0].messageIds,
    ['u3', 'a3'],
    'the previous exchange is not re-extracted under the text-less turn',
  )
})

test('readAgentMessages keeps a text-less user message as the turn boundary', () => {
  const agent = fakeAgent({
    sessionId: 's1',
    messages: [
      message('user', 'first prompt', 'u1'),
      message('assistant', 'answer one', 'a1'),
      // An image-only user message: no visible text blocks.
      { id: 'u2', role: 'user', content: [{ type: 'image', attachment: 'sha256:abc' }] },
      message('assistant', 'answer two', 'a2'),
    ],
  })

  assert.deepEqual(readAgentMessages(agent), [
    { role: 'user', text: 'first prompt', id: 'u1' },
    { role: 'assistant', text: 'answer one', id: 'a1' },
    { role: 'user', text: '', id: 'u2' },
    { role: 'assistant', text: 'answer two', id: 'a2' },
  ])
})

test('readAgentMessages joins text blocks and skips injected and tool messages', () => {
  const agent = fakeAgent({
    sessionId: 's1',
    messages: [
      message('user', 'first prompt', 'm1'),
      message('assistant', 'model answer', 'm2'),
      message('tool', 'tool output', 'm3'),
      message('user', 'injected block', 'm4', { kind: 'memory-context' }),
      {
        id: 'm5',
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'hidden reasoning' },
          { type: 'text', text: 'visible answer' },
        ],
      },
    ],
  })

  const messages = readAgentMessages(agent)

  assert.deepEqual(
    messages.map((entry) => ({ role: entry.role, text: entry.text, id: entry.id })),
    [
      { role: 'user', text: 'first prompt', id: 'm1' },
      { role: 'assistant', text: 'model answer', id: 'm2' },
      { role: 'assistant', text: 'visible answer', id: 'm5' },
    ],
  )
})

test('readAgentMessages tolerates a session that cannot be read', () => {
  assert.deepEqual(readAgentMessages(null), [])
  assert.deepEqual(readAgentMessages({}), [])
  assert.deepEqual(readAgentMessages({ session: {} }), [])
})

test('only messages the user actually sent reach the extractor', () => {
  // The host delivers its scaffolding as role:'user' with a producer tag: measured on a live
  // session, many user-role messages were host scaffolding rather than person-authored text. Filtering by
  // role alone fed the extractor the host's own text, and one skill description became an
  // active decision.
  const message = (role: string, kind: string | undefined, text: string) => ({
    id: `m-${kind ?? 'none'}`,
    role,
    ...(kind === undefined ? {} : { source: { kind } }),
    content: [{ type: 'text', text }],
  })
  const agent = {
    session: {
      id: 'session-x',
      header: {},
      deriveMessages: () => [
        message('user', 'user', '就按 B 来'),
        message('user', 'time-context', 'Time sampled while preparing turn 1'),
        message('user', 'skill-catalog', 'Use when starting any conversation'),
        message('user', 'runtime-context', 'Current working directory'),
        message('user', 'subagent-settled', 'Subagent finished'),
        message('user', 'agent-message', 'teammate says hi'),
        message('assistant', 'model', 'Understood'),
        message('user', undefined, 'no source at all'),
      ],
    },
  }

  const collected = readAgentMessages(agent)
  const texts = collected.map((m) => m.text)
  assert.deepEqual(
    texts,
    ['就按 B 来', 'Understood', 'no source at all'],
    'only the real user turn, the assistant turn, and the sourceless fallback survive',
  )
})

test('every producer tag except user is filtered out', () => {
  // These producer tags were observed in a
  // session log. Only `user` is a person.
  const tags = [
    'time-context', 'subagent-settled', 'memory-context', 'agent-message', 'runtime-context',
    'skill-catalog', 'agent-instructions', 'compact-checkpoint', 'tool-jobs', 'user-approval',
    'model-selection', 'system-prompt',
  ]
  const agent = {
    session: {
      id: 's',
      header: {},
      deriveMessages: () => [
        ...tags.map((kind) => ({
          id: 'x-' + kind,
          role: 'user',
          source: { kind },
          content: [{ type: 'text', text: 'scaffolding ' + kind }],
        })),
        { id: 'real', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'real' }] },
      ],
    },
  }
  assert.deepEqual(readAgentMessages(agent).map((m) => m.text), ['real'])
})

test('a malformed source cannot empty the whole turn', () => {
  // Reading .kind off null would throw, and the function-level catch would then return zero
  // messages — losing the genuine user message over one bad producer.
  const agent = {
    session: {
      id: 's',
      header: {},
      deriveMessages: () => [
        { id: 'bad', role: 'user', source: null, content: [{ type: 'text', text: 'from null source' }] },
        { id: 'odd', role: 'user', source: {}, content: [{ type: 'text', text: 'from sourceless object' }] },
        { id: 'real', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'real' }] },
      ],
    },
  }
  const texts = readAgentMessages(agent).map((m) => m.text)
  assert.equal(texts.includes('real'), true, 'the real message survives')
  assert.equal(texts.includes('from null source'), true, 'a null source degrades to no tag')
})

test('an assistant turn is only accepted with its own source kind', () => {
  const agent = {
    session: {
      id: 'session-y',
      header: {},
      deriveMessages: () => [
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'real reply' }], source: { kind: 'model' } },
        { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'wrong tag' }], source: { kind: 'user' } },
      ],
    },
  }
  assert.deepEqual(readAgentMessages(agent).map((m) => m.text), ['real reply'])
})

test('queue does not deliver a second payload for one session while the first runs', async () => {
  // Delivery used to be fire-and-forget. The "already extracted" checks in the pipeline happen
  // before an await, so two flushes of one session both passed them and both wrote the turn.
  // A session's deliveries now run one at a time, and the second one sees the record.
  const deliveries: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { queue, scheduler } = setupQueue({
    onFlush: async (payload) => {
      deliveries.push(payload.text)
      if (deliveries.length === 1) await gate
    },
  })

  queue.push({ sessionId: 's1', text: 'first', messages: [], messageIds: ['m1'], scopeHint: 'user' })
  scheduler.runAll()
  queue.push({ sessionId: 's1', text: 'second', messages: [], messageIds: ['m2'], scopeHint: 'user' })
  scheduler.runAll()

  assert.deepEqual(deliveries, ['first'], 'the second payload waits for the first to settle')
  release()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(deliveries, ['first', 'second'], 'and then runs on its own')
})
