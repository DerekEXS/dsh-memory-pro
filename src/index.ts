import type { Context } from '@deepseek-ai/cordis'
// Type-only side effect: pulls the `systemPrompt` service declaration into this
// program so `ctx.systemPrompt.section` is checked against the host contract.
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { DatabaseSync } from 'node:sqlite'
import type { PluginConfig } from './config.ts'
import { MEMORY_USAGE_TEXT, createInjector } from './inject.ts'
import { createEmbedder, type Embedder } from './model/embedding.ts'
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
 * Open the shared memory database, register the memory tools, the static memory
 * usage section and the L1 injection hook, and tear everything down when the
 * plugin fiber unloads.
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
