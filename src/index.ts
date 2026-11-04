import type { Context } from '@deepseek-ai/cordis'
// Type-only side effect: pulls the `systemPrompt` service declaration into this
// program so `ctx.systemPrompt.section` is checked against the host contract.
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { DatabaseSync } from 'node:sqlite'
import type { PluginConfig } from './config.ts'
import { createTurnCollector, createTurnQueue, readAgentMessages, type TurnPayload } from './events.ts'
import { MEMORY_USAGE_TEXT, createInjector } from './inject.ts'
import { createEmbedder, type Embedder } from './model/embedding.ts'
import { createExtractor, type Candidate, type LlmJsonGenerator } from './model/extractor.ts'
import { createReranker } from './model/rerank.ts'
import {
  createPipeline,
  type PipelineConfig,
  type SearchInput,
  type SearchOutput,
} from './retrieval/pipeline.ts'
import { createBruteForceIndex, type VectorIndex } from './retrieval/vectors.ts'
import { openDb, resolveDataDir } from './store/db.ts'
import { searchFts } from './store/fts.ts'
import { saveMemory } from './store/memories.ts'
import { registerMemoryTools } from './tools.ts'

/** Plugin name shown by the Harness. */
export const name = 'dsh-memory-pro'

/** Services this plugin needs before `apply` runs. */
export const inject = ['tools', 'systemPrompt']

export { Config } from './config.ts'

/**
 * Build the API-key resolver handed to the model adapters.
 *
 * The DSH credential store is asked first and the environment second, and the
 * resolved key only ever travels into the adapter's `Authorization` header: it
 * is never returned by a tool, written to the database or logged. A credential
 * store that throws falls through to the environment instead of failing a
 * search; the adapters turn a missing key into a `not-configured` degradation.
 *
 * @param ctx Plugin context, which may provide the `credentials` service.
 * @returns A resolver usable as `getApiKey` by both adapters.
 */
function createKeyResolver(ctx: Context): (ref: string) => Promise<string | undefined> {
  return async (ref: string) => {
    // A minimal host (or a test context) may not expose `get` at all.
    const credentials =
      typeof ctx.get === 'function'
        ? (ctx.get('credentials') as { get?: (name: string) => unknown } | undefined)
        : undefined
    if (credentials !== undefined && typeof credentials.get === 'function') {
      try {
        const stored = await credentials.get(ref)
        if (typeof stored === 'string' && stored.trim() !== '') return stored
      } catch {
        // An unavailable credential store is not fatal; try the environment.
      }
    }
    const fromEnv = process.env[ref]
    return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : undefined
  }
}

/**
 * Translate the plugin configuration into the pipeline's resolved tuning.
 *
 * @param config Validated plugin configuration.
 * @returns Retrieval tuning shared by every search of this plugin instance.
 */
function pipelineConfigOf(config: PluginConfig): PipelineConfig {
  return {
    threshold: config.tiers.l3FallbackThreshold,
    topK: config.retrieval.topK,
    candidateLimit: config.retrieval.candidateLimit,
    decayHalfLifeDays: config.retrieval.decayHalfLifeDays,
    importanceWeight: config.retrieval.importanceWeight,
    mmrLambda: config.retrieval.mmrLambda,
    minVectorSimilarity: config.retrieval.minVectorSimilarity,
    blendWeight: config.rerank.blendWeight,
    hitDedupWindowMinutes: config.tiers.hitDedupWindowMinutes,
  }
}

/**
 * Whether embedding carries enough configuration for a request to be attempted.
 *
 * Provider reachability is not part of this check — it cannot be known without
 * a network call — so statistics report configuration presence only.
 *
 * @param config Validated plugin configuration.
 * @returns `true` when embedding is enabled and its endpoint/model are set.
 */
function isEmbeddingConfigured(config: PluginConfig): boolean {
  return (
    config.embedding.enabled &&
    config.embedding.baseURL.trim() !== '' &&
    config.embedding.model.trim() !== ''
  )
}

/**
 * Whether reranking carries enough configuration for a request to be attempted.
 *
 * TEI identifies its model itself and therefore does not require a model name,
 * which mirrors the adapter's own configuration check.
 *
 * @param config Validated plugin configuration.
 * @returns `true` when rerank is enabled and its endpoint is set.
 */
function isRerankConfigured(config: PluginConfig): boolean {
  return (
    config.rerank.enabled &&
    config.rerank.baseURL.trim() !== '' &&
    (config.rerank.protocol === 'tei' || config.rerank.model.trim() !== '')
  )
}

/** Lazily constructed shared retrieval state for one plugin instance. */
interface RetrievalRuntime {
  /** The search path handed to `memory_search`. */
  pipeline: ReturnType<typeof createPipeline>
  /** Query embedder; `null` when embedding is disabled. */
  embedder: Embedder | null
  /** Vector index shared by search and L1 injection. */
  vectorIndex: VectorIndex
}

/**
 * Create the retrieval runtime on first use.
 *
 * Client construction never performs I/O or fails on missing configuration:
 * provider problems surface from the first search as a degradation. The vector
 * index is created for the embedder's signature when one exists, so vectors
 * produced by a different model are skipped instead of compared; the same
 * signature reaches the pipeline so MMR never measures distances across vector
 * spaces either. The embedder and index are also handed to L1 injection, so
 * both features rank against the same vector space.
 *
 * @param db Open memory database.
 * @param config Validated plugin configuration.
 * @param ctx Plugin context used to resolve credentials lazily.
 * @returns The pipeline, embedder and vector index every reader shares.
 */
function createRetrievalRuntime(
  db: DatabaseSync,
  config: PluginConfig,
  ctx: Context,
): RetrievalRuntime {
  const getApiKey = createKeyResolver(ctx)
  const embedder = config.embedding.enabled
    ? createEmbedder(config.embedding, { getApiKey })
    : null
  const reranker = config.rerank.enabled
    ? createReranker(config.rerank, { getApiKey })
    : null
  const vectorIndex =
    embedder === null
      ? createBruteForceIndex()
      : createBruteForceIndex({ signature: embedder.signature })

  const pipeline = createPipeline(
    {
      db,
      embedder,
      vectorIndex,
      reranker,
      searchFts,
      signature: embedder?.signature,
    },
    pipelineConfigOf(config),
  )

  return { pipeline, embedder, vectorIndex }
}

/**
 * One resolved provider/model route for an auxiliary extraction call.
 *
 * Both halves are required: the harness selects an adapter by provider route
 * and the adapter interprets the model id, so a half-configured pair cannot be
 * dispatched.
 */
interface ModelRoute {
  /** Registered provider route. */
  provider: string
  /** Model id understood by that provider. */
  model: string
}

/** Structural view of the host's default-model service (`agentDefaultModel`). */
interface DefaultModelService {
  /** Detached default selection for a newly created agent, when supported. */
  currentSelection?: () => unknown
}

/** Structural view of the parts of `ctx.llm` this module calls. */
interface LlmService {
  /** Stream one model call; the real service is `LlmRuntime.stream`. */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/**
 * Read a `{ provider, model }` pair out of an unknown value.
 *
 * @param value Candidate selection, e.g. `agentDefaultModel.currentSelection()`.
 * @returns The route, or `undefined` when either half is missing.
 */
function routeOf(value: unknown): ModelRoute | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as { provider?: unknown; model?: unknown }
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  return provider === '' || model === '' ? undefined : { provider, model }
}

/**
 * Resolve the route of one extraction call.
 *
 * `extraction.model: 'session'` (the default) follows the harness-wide default
 * selection exposed by `agentDefaultModel.currentSelection()`; the selection is
 * read on every call because the user may switch models between turns. A
 * concrete model name instead pairs with `extraction.provider`, so a dedicated
 * extraction route can differ from the conversation model. Nothing is cached:
 * a missing service or an unset pair resolves to `undefined` and the caller
 * degrades with a logged `not-configured` error instead of failing plugin load.
 *
 * @param ctx Plugin context, which may expose `agentDefaultModel`.
 * @param extraction Validated extraction configuration.
 * @returns The route to call, or `undefined` when the plugin is not configured.
 */
function resolveExtractionRoute(
  ctx: Context,
  extraction: PluginConfig['extraction'],
): ModelRoute | undefined {
  const configuredModel = extraction.model.trim()
  if (configuredModel === '' || configuredModel === 'session') {
    try {
      const service =
        typeof ctx.get === 'function'
          ? (ctx.get('agentDefaultModel') as DefaultModelService | undefined)
          : undefined
      if (service !== undefined && typeof service.currentSelection === 'function') {
        return routeOf(service.currentSelection())
      }
    } catch {
      // An unavailable default-model service is the same as no selection.
    }
    return undefined
  }
  const provider = extraction.provider.trim()
  return provider === '' ? undefined : { provider, model: configuredModel }
}

/**
 * Log one extraction failure without ever throwing.
 *
 * Extraction runs beside the conversation: an unconfigured model, a provider
 * error, a malformed response or a closed database must cost a log line and
 * nothing else. The logger itself is treated as optional so a minimal host (or
 * a test context) cannot turn a degradation into an exception.
 *
 * Only the error message is logged. An {@link ExtractionError} message is a
 * stable code plus a short reason; its `detail` field may quote the model output
 * and is deliberately never read here.
 *
 * @param ctx Plugin context, whose `logger` may be absent.
 * @param message Credential-free description of what failed.
 * @param error Underlying failure; only its message is logged.
 */
function warnExtraction(ctx: Context, message: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error)
  try {
    const logger = (ctx as unknown as { logger?: { warn?: (text: string) => void } }).logger
    logger?.warn?.(`${message}: ${reason}`)
  } catch {
    // Logging must never become the failure it reports.
  }
}

/**
 * Build the JSON generator used by the extractor.
 *
 * The call is a hand-built one-shot: a system prompt, one user message holding
 * the transcript fragment, `temperature` from configuration and the caller's
 * cancellation signal. Chunks are accumulated from `text-delta` only; a
 * terminal `error`/`aborted` finish becomes a thrown error, so the extractor
 * never parses a partial response as if it were complete.
 *
 * `GenerateOptions` has no thinking toggle; `extraction.thinking` therefore
 * belongs to a dedicated provider adapter, not to this route.
 *
 * @param ctx Plugin context, which may expose `llm`.
 * @param extraction Validated extraction configuration.
 * @returns A generator suitable for {@link createExtractor}.
 */
function createLlmGenerator(
  ctx: Context,
  extraction: PluginConfig['extraction'],
): LlmJsonGenerator {
  return {
    async generate(request): Promise<string> {
      const route = resolveExtractionRoute(ctx, extraction)
      if (route === undefined) {
        throw new Error(
          'memory extraction model is not configured: set extraction.provider and extraction.model, or run with a configured default model',
        )
      }
      const llm =
        typeof ctx.get === 'function' ? (ctx.get('llm') as LlmService | undefined) : undefined
      if (llm === undefined || typeof llm.stream !== 'function') {
        throw new Error('memory extraction requires the DSH llm service, which is not mounted')
      }

      const options: GenerateOptions = {
        provider: route.provider,
        model: route.model,
        system: request.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
        temperature: extraction.temperature,
      }
      if (request.signal !== undefined) options.signal = request.signal

      let text = ''
      let failure: string | undefined
      for await (const chunk of llm.stream(options)) {
        if (chunk.type === 'text-delta') {
          text += chunk.text
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error') failure = chunk.reason.failure.message
          else if (chunk.reason.kind === 'aborted') failure = 'the model call was aborted'
        }
      }
      if (failure !== undefined) throw new Error(`memory extraction model call failed: ${failure}`)
      if (text.trim() === '') throw new Error('memory extraction model returned no text')
      return text
    },
  }
}

/**
 * Persist the candidates of one finished turn.
 *
 * This is the temporary M3 write path: candidates are stored directly with
 * their provenance, and T10 replaces it with the dedupe/merge/admission
 * pipeline. A project-scoped turn is stored under the session cwd; a delegated
 * turn without a usable cwd falls back to `user` scope rather than failing.
 * Every candidate is written independently so one bad row cannot cost the
 * others, and every failure is logged only.
 *
 * @param db Open memory database.
 * @param ctx Plugin context, for the logger.
 * @param payload The flushed turn payload.
 * @param candidates Validated candidates from the extractor.
 */
function persistCandidates(
  db: DatabaseSync,
  ctx: Context,
  payload: TurnPayload,
  candidates: readonly Candidate[],
): void {
  const projectKey =
    payload.scopeHint === 'project' && payload.projectKey !== undefined
      ? payload.projectKey
      : undefined
  for (const candidate of candidates) {
    try {
      saveMemory(db, {
        scope: projectKey === undefined ? 'user' : 'project',
        kind: candidate.kind,
        l0: candidate.l0,
        l1: candidate.l1,
        ...(candidate.l2 === undefined ? {} : { l2: candidate.l2 }),
        ...(projectKey === undefined ? {} : { projectKey }),
        tags: candidate.tags,
        importance: candidate.importance,
        confidence: candidate.confidence,
        // T10 owns dedupe/admission; the provenance carries what the review UI
        // needs to jump back to the source messages. `grounding` is kept when the
        // model quoted a source line, so an audit view can show the evidence
        // without re-running extraction.
        provenance: {
          sessionId: payload.sessionId,
          messageIds: payload.messageIds,
          ...(candidate.grounding === undefined ? {} : { grounding: candidate.grounding }),
        },
      })
    } catch (error) {
      warnExtraction(ctx, 'failed to store an extracted memory', error)
    }
  }
}

/**
 * Open the shared memory database, register the memory tools, the static memory
 * usage section, the L1 injection hook and the extraction pipeline, and tear
 * everything down when the plugin fiber unloads.
 *
 * The embedding/rerank clients and the retrieval runtime are created lazily on
 * the first search or the first eligible user turn: a plugin load never resolves
 * credentials, touches a provider or fails because a provider is missing.
 *
 * @param ctx Plugin context (must provide `ctx.tools` and `ctx.systemPrompt`).
 * @param config Validated plugin configuration.
 */
export function apply(ctx: Context, config: PluginConfig): void {
  const db = openDb(resolveDataDir(config.dataDir))

  let runtime: RetrievalRuntime | null = null
  const retrieval = (): RetrievalRuntime => (runtime ??= createRetrievalRuntime(db, config, ctx))
  const search = (input: SearchInput): Promise<SearchOutput> => retrieval().pipeline.search(input)

  const injector = createInjector(
    {
      db,
      // Resolved lazily so loading the plugin never builds an embedder, and so
      // both features rank over the same vector space once one is built.
      vectorRuntime: () => {
        const shared = retrieval()
        return { embedder: shared.embedder, vectorIndex: shared.vectorIndex }
      },
    },
    config.injection,
  )

  ctx.effect(() => () => {
    runtime = null
    db.close()
  }, 'dsh-memory-pro: close memory database')

  // The host owns the listener's lifetime once the fiber unloads; keeping the
  // disposer in an effect makes that explicit (R11).
  ctx.effect(
    () => ctx.on('agent/pre-step', injector.handlePreStep),
    'dsh-memory-pro: inject l1 memories',
  )

  // Extraction (M3): collect the last exchange of a finished turn, debounce it
  // per session, ask the configured model for JSON candidates and store them.
  // The write path is deliberately temporary until T10 adds dedupe/admission,
  // and every failure below degrades to one log line so a turn never suffers.
  if (config.extraction.enabled) {
    const extraction = config.extraction
    const extractor = createExtractor({
      generate: createLlmGenerator(ctx, extraction),
      config: extraction,
    })
    const flushTurn = async (payload: TurnPayload): Promise<void> => {
      try {
        const candidates = await extractor.extract({
          text: payload.text,
          sessionId: payload.sessionId,
          messageIds: payload.messageIds,
        })
        persistCandidates(db, ctx, payload, candidates)
      } catch (error) {
        warnExtraction(ctx, 'memory extraction failed', error)
      }
    }
    const queue = createTurnQueue({
      debounceMs: extraction.debounceMs,
      onFlush: flushTurn,
      onError: (error) => {
        warnExtraction(ctx, 'memory extraction delivery failed', error)
      },
    })
    const collector = createTurnCollector({
      queue,
      enabled: true,
      minNewMessages: extraction.minNewMessages,
      // The extractor enforces the token budget; this only bounds the string
      // the collector assembles before it reaches the model. Four UTF-16 code
      // units per token is the Latin upper bound (CJK costs about one token per
      // character), and the extractor trims whatever is still over budget.
      maxChars: Math.max(1, extraction.maxInputTokens * 4),
      getMessages: readAgentMessages,
    })

    ctx.effect(
      () => ctx.on('agent/turn-stopping', collector.handleTurnStopping),
      'dsh-memory-pro: extract memories from finished turns',
    )
    ctx.effect(() => () => queue.stop(), 'dsh-memory-pro: stop the extraction queue')
  }

  // Static usage instructions only: they describe the tools and the untrusted
  // contract of the injected block, so they need no agent or session and stay
  // valid across compaction (R11 item 1).
  ctx.systemPrompt.section({
    name: 'memory:usage',
    order: config.injection.order,
    interpolate: false,
    text: MEMORY_USAGE_TEXT,
  })

  registerMemoryTools(ctx, db, {
    search: { search },
    providers: {
      embeddingConfigured: isEmbeddingConfigured(config),
      rerankConfigured: isRerankConfigured(config),
    },
  })
}
