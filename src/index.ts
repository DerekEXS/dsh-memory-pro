import type { Context } from '@deepseek-ai/cordis'
// Type-only side effect: pulls the `systemPrompt` service declaration into this
// program so `ctx.systemPrompt.section` is checked against the host contract.
import type {} from '@deepseek-ai/dsh-system-prompt'
// Type-only side effect: declares the host `approval` service that `vault_reveal`
// asks on every call. The package is a host-provided peer, never a runtime import.
import type {} from '@deepseek-ai/dsh-user-approval'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PluginConfig } from './config.ts'
import type { DreamStats } from './dream/mechanical.ts'
import { createDreamRunner, createDreamScheduler, type DreamTimer } from './dream/scheduler.ts'
import { runSemantic, type SemanticConfig, type SemanticStats } from './dream/semantic.ts'
import {
  createTurnCollector,
  createTurnQueue,
  isForceKeepCandidate,
  readAgentMessages,
  type TurnPayload,
} from './events.ts'
import { MEMORY_USAGE_TEXT, createInjector, isSubagent, type PreStepDecision } from './inject.ts'
import { createEmbedder, type Embedder } from './model/embedding.ts'
import { admitByGrounding, withoutConstructedReality } from './model/admission.ts'
import { canMergeInto } from './model/kind-policy.ts'
import { buildExtractionUserText, type ExtractionTurn } from './model/prompts.ts'
import { decideAdmission, decideDedup, type CandidateRef, type DedupDecision } from './model/dedupe.ts'
import { createExtractor, MAX_TAG_CHARS, MAX_TAGS, type Candidate, type LlmJsonGenerator } from './model/extractor.ts'
import {
  buildMemoryProvenance,
  createDecisionEvidenceIds,
  createEvidenceId,
  resolveEvidence,
} from './model/evidence.ts'
import { createReranker } from './model/rerank.ts'
import { renderProjectBlock, type ProjectBlock } from './project/block.ts'
import {
  PROJECT_INDEX_KIND,
  readProjectRoots,
  refreshProjects,
  registerProjectRoot,
  syncProjectIndex,
  type ProjectSyncStats,
} from './project/index.ts'
import { scanProject } from './project/scan.ts'
import {
  createBruteforceColdIndex,
  createLazyColdIndex,
  readColdIndexSeed,
  type ColdVectorIndex,
} from './retrieval/cold-index.ts'
import { createColdIndex, isLanceDbInstalled } from './retrieval/lancedb-index.ts'
import {
  createPipeline,
  type PipelineConfig,
  type SearchInput,
  type SearchOutput,
} from './retrieval/pipeline.ts'
import { createBruteForceIndex, encodeVector, type VectorIndex } from './retrieval/vectors.ts'
import { recordAudit } from './store/audit.ts'
import { openDb, resolveDataDir } from './store/db.ts'
import { searchFts } from './store/fts.ts'
import { loadMemoriesByIds } from './store/hits.ts'
import {
  hasExtractedTurn,
  recordEmptyExtraction,
  recordExtractedTurn,
  setWatermark,
  watermarkOf,
} from './store/turns.ts'
import {
  addMemoryLink,
  applyMerge,
  archiveMemory,
  clearMemoryVector,
  getMemory,
  saveMemory,
  saveMemoryWithVector,
  setMemoryVector,
  type MemoryRow,
  type MemoryScope,
  type SaveMemoryInput,
} from './store/memories.ts'
import { countVaultEntries, listVaultEntries } from './store/vault.ts'
import { createMemoryTools, type VaultToolsOptions } from './tools.ts'
import { createMemoryRemote, type VaultSession, type VaultStatusView } from './remote.ts'
import { applySettingsOverrides, readSettingsOverrides } from './remote.ts'
import { applyRevivals } from './tiers.ts'
import { normalizeProjectKey } from './util/project-key.ts'
import {
  REDACTED_PREFIX,
  isExplicitSecretPattern,
  redactSecrets,
  replaceSecrets,
  scanSecrets,
  type AutoCaptureHook,
} from './util/redact.ts'
import { createRuntimeLogger, type RuntimeLogger } from './util/log.ts'
import { refreshThreadDigest } from './thread.ts'
import { nowMs } from './util/time.ts'
import type { ScryptParams } from './vault/crypto.ts'
import { createVault, VAULT_KEY_FILE, VaultError, writeKeyAvailableInKeyFile, type Vault, type VaultConfig } from './vault/keyguard.ts'
import {
  createAutoCapture,
  fingerprintVaultSecret,
  type VaultApproval,
  type VaultRuntime,
} from './vault/use.ts'

/** Plugin name shown by the Harness. */
export const name = 'dsh-memory-pro'

/** Services this plugin needs before `apply` runs. */
export const inject = ['tools', 'systemPrompt', 'skills']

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
export function createKeyResolver(ctx: Context): (ref: string) => Promise<string | undefined> {
  return async (ref: string) => {
    // The host service is `resolve(ref)` returning `{ value, source }`; older
    // minimal hosts exposed `get(ref)`. Accept both shapes before the ambient
    // environment fallback, so a credential saved in DSH reaches the adapter.
    const credentials =
      typeof ctx.get === 'function'
        ? (ctx.get('credentials') as
            | {
                resolve?: (name: string) => unknown
                get?: (name: string) => unknown
              }
            | undefined)
        : undefined
    if (credentials !== undefined) {
      try {
        const resolved =
          typeof credentials.resolve === 'function'
            ? await credentials.resolve(ref)
            : typeof credentials.get === 'function'
              ? await credentials.get(ref)
              : undefined
        const value =
          typeof resolved === 'string'
            ? resolved
            : resolved !== null && typeof resolved === 'object'
              ? (resolved as { value?: unknown }).value
              : undefined
        if (typeof value === 'string' && value.trim() !== '') return value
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

/** Whether the resolved access block differs from the trusted desktop defaults. */
function hasCustomAccess(config: PluginConfig): boolean {
  const access = config.access
  const fullScopes = (values: readonly string[]): boolean => {
    const set = new Set(values)
    return set.size === values.length && ['global', 'user', 'project'].every((scope) => set.has(scope))
  }
  return (
    !fullScopes(access.readScopes) ||
    !fullScopes(access.writeScopes) ||
    !access.allowDelete ||
    !access.allowUpdate ||
    !access.allowImport ||
    !access.allowExport
  )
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

/**
 * Register the `memory-recall` skill that tells the agent when and how to search
 * long-term memory.
 *
 * The skill is the discoverable half of recall: most memories (every `broad` row)
 * have no automatic injection channel, so without something in the catalog the
 * agent never learns that searching is the way to reach them. It ships inside the
 * package and is registered on the skill registry; failures are logged and
 * swallowed because a missing skill must not cost the plugin its other services.
 *
 * @param ctx Plugin context carrying the `skills` service.
 * @param config Resolved plugin configuration.
 */
function registerMemoryRecallSkill(ctx: Context, config: PluginConfig): void {
  try {
    const registry =
      typeof ctx.get === 'function'
        ? (ctx.get('skills') as
            | { register(skill: Record<string, unknown>): unknown }
            | undefined)
        : undefined
    if (registry === undefined || typeof registry.register !== 'function') return
    const dir = fileURLToPath(new URL('../skills/memory-recall', import.meta.url))
    const skillFile = join(dir, 'SKILL.md')
    let raw: string
    try {
      raw = readFileSync(skillFile, 'utf8')
    } catch {
      return
    }
    const parsed = parseSkillMarkdown(raw)
    if (parsed === undefined) return
    const provider = 'dsh-memory-pro'
    ctx.effect(() =>
      (registry.register as (skill: Record<string, unknown>) => () => void).call(registry, {
        name: parsed.name,
        description: parsed.description,
        invocation: 'model',
        source: 'bundle',
        provider,
        resourceBase: { kind: 'directory', path: dir },
        path: skillFile,
        content: parsed.body,
      }),
    )
  } catch (error) {
    ctx.logger?.warn?.(
      `memory recall skill not registered: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Read the frontmatter fields the skill registry requires.
 *
 * @param raw Skill file contents.
 * @returns Name, description and body, or `undefined` when the block is unusable.
 */
function parseSkillMarkdown(raw: string): { name: string; description: string; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (match === null) return undefined
  const fields: Record<string, string> = {}
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if (pair === null) continue
    fields[pair[1]!] = pair[2]!.trim().replace(/^["']|["']$/g, '')
  }
  const name = fields['name']
  const description = fields['description']
  if (name === undefined || name === '' || description === undefined || description === '') {
    return undefined
  }
  return { name, description, body: (match[2] ?? '').trim() }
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
 * @param coldIndex Optional L3 vector mirror (Task 19/M8); omitted when the
 *   feature is disabled.
 * @returns The pipeline, embedder and vector index every reader shares.
 */
function createRetrievalRuntime(
  db: DatabaseSync,
  config: PluginConfig,
  ctx: Context,
  coldIndex?: ColdVectorIndex,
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
      ...(coldIndex === undefined ? {} : { coldIndex }),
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
 * Log one extraction degradation without ever throwing.
 *
 * Extraction runs beside the conversation: an unconfigured model, a provider
 * error, a malformed response or a closed database must cost a log line and
 * nothing else. The logger itself is treated as optional so a minimal host (or
 * a test context) cannot turn a degradation into an exception.
 *
 * The whole line is scanned before it is logged. Only the error message is used
 * (never an {@link ExtractionError} `detail`, which may quote the model output),
 * and even that message can echo a value on a transport failure, so it goes
 * through {@link redactSecrets} like every other sink.
 *
 * @param ctx Plugin context, whose `logger` may be absent.
 * @param message Credential-free description of what failed.
 * @param error Underlying failure; only its message is logged. Omit it for a
 *   degradation the caller already describes in `message`.
 */
function warnExtraction(ctx: Context, message: string, error?: unknown): void {
  const detail =
    error === undefined ? '' : `: ${error instanceof Error ? error.message : String(error)}`
  const line = redactSecrets(`${message}${detail}`)
  try {
    const logger = (ctx as unknown as { logger?: { warn?: (text: string) => void } }).logger
    logger?.warn?.(line)
  } catch {
    // Logging must never become the failure it reports.
  }
  pluginLogger?.warn(line)
}

/** Rolling per-plugin log; installed by {@link apply}, absent before it runs. */
let pluginLogger: RuntimeLogger | undefined

/**
 * Structural view of one host slash-command registration (design §7 UI, M4).
 *
 * The commands service belongs to the interactive host and is not one of this
 * plugin's required injections, so it is discovered through `ctx.get` and its
 * shape is declared locally; a DSH build without it simply has no `/memory`.
 */
interface CommandInvocation {
  /** Everything the user typed after `/memory`. */
  rawInput?: string
  /** Agent that issued the command; `/memory project` reads its session cwd. */
  agent?: unknown
}

/** What a command handler returns to the adapter. */
interface CommandResult {
  /** `success` renders as a confirmation, `error` as a failure. */
  kind: 'success' | 'error'
  /** Text the adapter shows outside model history. */
  text: string
}

/** One slash command definition. */
interface CommandDefinition {
  /** Lowercase command name without the slash. */
  name: string
  /** Discovery description. */
  description: string
  /** Optional input hint. */
  input?: { hint?: string }
  /** Runs against the receiving agent; no model message is created. */
  handler(invocation: CommandInvocation): CommandResult | Promise<CommandResult>
}

/** The subset of the host `commands` service this plugin uses. */
interface CommandService {
  register(definition: CommandDefinition): () => void
}

/** Structural view of the host timer service (`ctx.std.timer`). */
interface HostTimerService {
  setTimeout?: (callback: () => void, delay: number) => unknown
}

/**
 * Resolve the host command service without requiring it.
 *
 * @param ctx Plugin context.
 * @returns The service when the host mounted one, otherwise `undefined`.
 */
function commandServiceOf(ctx: Context): CommandService | undefined {
  try {
    const service =
      typeof ctx.get === 'function'
        ? (ctx.get('commands') as CommandService | undefined)
        : undefined
    if (service !== undefined && typeof service.register === 'function') return service
  } catch {
    // A missing commands service is the same as no interactive UI.
  }
  return undefined
}

/**
 * Adapt the host timer service to the `setTimeout`/`clearTimeout` pair the
 * dream scheduler expects.
 *
 * `ctx.std.timer.setTimeout` returns a disposer rather than a Node handle, which is
 * actually better here: clearing a timer means calling its disposer, and the
 * fiber disposed it automatically if the plugin unloads first.
 *
 * @param ctx Plugin context.
 * @returns A timer pair, or `undefined` when the host has no timer service.
 */
function hostTimerOf(ctx: Context): DreamTimer | undefined {
  let service: HostTimerService | undefined
  try {
    service = typeof ctx.get === 'function' ? (ctx.get('std:timer') as HostTimerService | undefined) : undefined
  } catch {
    return undefined
  }
  if (service === undefined || service === null || typeof service.setTimeout !== 'function') {
    return undefined
  }
  const host = service
  return {
    setTimeout: ((callback: () => void, delay: number) =>
      host.setTimeout!(callback, Math.min(delay, 2_147_483_647))) as unknown as typeof setTimeout,
    clearTimeout: ((handle: unknown) => {
      if (typeof handle === 'function') (handle as () => void)()
      else if (handle !== undefined && handle !== null) clearTimeout(handle as NodeJS.Timeout)
    }) as unknown as typeof clearTimeout,
  }
}

/**
 * Coerce a SQLite counter to a number.
 *
 * @param value Raw column value.
 * @returns The numeric value, or `0`.
 */
function countOf(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * One-line store summary printed by `/memory` (design §7.3 report surface).
 *
 * @param db Open memory database.
 * @returns Active memory totals by tier plus the latest dream run.
 */
function memorySummary(db: DatabaseSync): string {
  const tiers: Record<number, number> = { 1: 0, 2: 0, 3: 0 }
  let total = 0
  for (const row of db
    .prepare(
      `SELECT tier AS tier, COUNT(*) AS total
         FROM memories
        WHERE status = 'active'
        GROUP BY tier`,
    )
    .all()) {
    const count = countOf(row.total)
    total += count
    tiers[countOf(row.tier)] = count
  }

  const last = db
    .prepare('SELECT started_at, trigger FROM dream_runs ORDER BY id DESC LIMIT 1')
    .get()
  const lastDream =
    last === undefined
      ? 'no dream runs yet'
      : `last dream ${new Date(countOf(last.started_at)).toISOString()} (${String(last.trigger)})`

  return `memories: ${total} active (L1 ${tiers[1]}, L2 ${tiers[2]}, L3 ${tiers[3]}) · ${lastDream}`
}

/**
 * One-line dream report printed by `/memory dream`.
 *
 * @param stats Report returned by the mechanical run.
 * @param trigger Trigger name for the header.
 * @returns A compact human-readable summary.
 */
function dreamSummary(stats: DreamStats, trigger: string): string {
  const warnings =
    stats.warnings.length === 0 ? '' : ` · warnings: ${stats.warnings.join('; ')}`
  return `dream (${trigger}) at ${new Date(stats.ranAt).toISOString()}: ${stats.tierChanges} tier change(s), ${stats.forgotten} forgotten, ${stats.hitsPruned} hit(s) pruned, ${
    stats.vacuumed ? 'vacuumed' : 'no vacuum'
  }${warnings}`
}

/**
 * One-line project-index report printed by `/memory project`.
 *
 * @param projectKey Normalized project key that was refreshed.
 * @param stats Sync statistics of the refresh.
 * @returns A compact human-readable summary.
 */
function projectSummary(projectKey: string, stats: ProjectSyncStats): string {
  const notes: string[] = []
  if (stats.truncated) notes.push('scan truncated at project.maxFiles')
  notes.push(...stats.warnings)
  const suffix = notes.length === 0 ? '' : ` · ${notes.join(' · ')}`
  return (
    `project index ${projectKey}: added ${stats.added}, updated ${stats.updated}, ` +
    `removed ${stats.removed}, unchanged ${stats.unchanged} · ` +
    `skipped ${stats.skipped.binary} binary, ${stats.skipped.tooLarge} too large, ` +
    `${stats.skipped.ignored} ignored${suffix}`
  )
}

/**
 * Session cwd of a live agent or structural test double, when readable.
 *
 * @param agent Agent-like value; any shape may arrive from the host or a test.
 * @returns The trimmed cwd, or `undefined`.
 */
function agentCwdOf(agent: unknown): string | undefined {
  try {
    const cwd = (
      agent as { session?: { header?: { cwd?: unknown } | null } | null } | null
    )?.session?.header?.cwd
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the agent out of an `agent/pre-step` payload.
 *
 * @param payload Waterfall payload.
 * @returns The live agent, or `undefined` for a foreign payload.
 */
function payloadAgentOf(payload: unknown): unknown {
  try {
    if (payload === null || typeof payload !== 'object') return undefined
    return (payload as { agent?: unknown }).agent
  } catch {
    return undefined
  }
}

/**
 * Build the JSON generator used by extraction and dedupe.
 *
 * The call is a hand-built one-shot: a system prompt, one user message holding
 * the transcript fragment (or the dedupe payload), `temperature` from
 * configuration and the caller's cancellation signal. Chunks are accumulated
 * from `text-delta` only; a terminal `error`/`aborted` finish becomes a thrown
 * error, so the caller never parses a partial response as if it were complete.
 *
 * `GenerateOptions` has no thinking toggle; `extraction.thinking` therefore
 * belongs to a dedicated provider adapter, not to this route.
 *
 * @param ctx Plugin context, which may expose `llm`.
 * @param extraction Validated extraction configuration.
 * @returns A generator suitable for {@link createExtractor} and `decideDedup`.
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
        // Without an explicit cap the provider may use a small default and
        // truncate the JSON mid-object (`invalid-json`). The extractor itself
        // bounds the input; the answer is at most `maxCandidates` short rows.
        maxTokens: 8192,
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

/** Similarity primitives shared with retrieval. */
interface SimilarityRuntime {
  /** Embedder whose vectors are stored next to memories. */
  embedder: Embedder
  /** Index over the same vector space, used for the dedupe prefilter. */
  vectorIndex: VectorIndex
}

/** One candidate whose dedupe decision has been resolved. */
interface PreparedWrite {
  /** Candidate that passed admission. */
  candidate: Candidate
  /** Action to apply, already validated against the store. */
  decision: DedupDecision
  /** Candidate embedding, when the embedder produced one. */
  vector: Float32Array | undefined
  /** Existing row a `MERGE`/`SUPERSEDE` targets, when it still exists. */
  target: MemoryRow | undefined
  /** Writer source for a newly created row. */
  writeSource?: string
}

/** Everything one extracted batch needs to be written. */
interface PersistDeps {
  /** Open memory database. */
  db: DatabaseSync
  /** Plugin context, for logging and lifecycle. */
  ctx: Context
  /** The flushed turn, for scope and provenance. */
  payload: TurnPayload
  /** Candidates returned by the extractor. */
  candidates: readonly Candidate[]
  /**
   * The messages the model actually saw, after redaction.
   *
   * Admission compares a candidate's quote against these, not against the unredacted
   * originals: a quote containing a secret would otherwise be rejected even though the model
   * was shown the placeholder.
   */
  admittedMessages: readonly ExtractionTurn[]
  /** Resolved extraction tuning. */
  extraction: PluginConfig['extraction']
  /** Similarity search, or `null` when embedding is unavailable. */
  similarity: SimilarityRuntime | null
  /** Generator used for dedupe decisions (the extraction route). */
  generate: LlmJsonGenerator
  /** Writer source recorded on new rows; empty preserves the store default. */
  writeSource?: string
  /** v0.2 write policy: ACP workers may only add project-scoped memories. */
  writePolicy?: { projectOnly: boolean }
  /**
   * Turn identity, recorded in the same transaction as the rows it describes.
   *
   * `undefined` when the host supplies no user message id: idempotence is then off for the turn
   * rather than falling back to a hash of the text.
   */
  turnKey?: string
}

/** Audit actor recorded for every automatic write. */
const AUDIT_ACTOR = 'extraction'

/**
 * Hard cap on the similar memories one candidate is compared with.
 *
 * `extraction.dedupTopK` is a preference, not a promise: the value bounds both
 * the prompt size and the bound-parameter count of the id lookup, so a
 * misconfigured large value cannot break a turn.
 */
const MAX_DEDUP_TOP_K = 10

/**
 * Resolve the memory scope of one flushed turn.
 *
 * A project-scoped turn needs a usable key; anything else falls back to `user`
 * scope rather than failing, which is the contract the collector has always had.
 *
 * @param payload The flushed turn payload.
 * @returns The scope and (for a project) its key.
 */
function scopeOf(payload: TurnPayload): { scope: MemoryScope; projectKey: string | undefined } {
  if (payload.scopeHint !== 'project' || payload.projectKey === undefined) {
    return { scope: 'user', projectKey: undefined }
  }
  try {
    return { scope: 'project', projectKey: normalizeProjectKey(payload.projectKey) }
  } catch {
    // A turn's key is derived from a readable cwd by the collector; anything
    // unreadable still must not lose the turn, so it degrades to user scope.
    return { scope: 'user', projectKey: undefined }
  }
}

/**
 * Build the provenance of a newly created memory.
 *
 * @param candidate Candidate that produced the memory.
 * @param payload The flushed turn.
 * @returns The provenance object stored in the JSON column.
 */
function provenanceOf(candidate: Candidate, payload: TurnPayload): Record<string, unknown> {
  const decisionIds = candidate.kind === 'decision' ? createDecisionEvidenceIds() : undefined
  const evidenceId = candidate.evidenceId ?? decisionIds?.evidenceId ?? createEvidenceId()
  return buildMemoryProvenance({
    sessionId: payload.sessionId,
    messageIds: payload.messageIds,
    evidence: candidate.evidence,
    l2: candidate.l2,
    grounding: candidate.grounding,
    evidenceId,
    ...(candidate.kind === 'decision'
      ? { decisionId: candidate.decisionId ?? decisionIds?.decisionId }
      : {}),
    ...(candidate.basis === undefined ? {} : { speaker: candidate.basis }),
    summaryUpdatedAt: nowMs(),
  })
}

/**
 * Identity of the turn an extraction covers: the last user message in it.
 *
 * The collector reads a turn from its last user message onwards, so that id is what distinguishes
 * one extraction from the next. Turn-stopping fires repeatedly within a turn and the assistant
 * tail grows each time, which is how one sentence was extracted four times.
 *
 * @param payload The flushed turn.
 * @returns The message id, or `undefined` when the host supplied none.
 */
function turnKeysOf(payload: TurnPayload): string[] {
  const keys: string[] = []
  for (const message of payload.messages) {
    if (message.role !== 'user' || typeof message.id !== 'string' || message.id === '') continue
    if (!keys.includes(message.id)) keys.push(message.id)
  }
  return keys
}

function turnKeyOf(payload: TurnPayload): string | undefined {
  return turnKeysOf(payload).at(-1)
}

/** Drop already-claimed turns from a merged payload while preserving causal order. */
export function filterUnclaimedTurns(db: DatabaseSync, payload: TurnPayload): TurnPayload | undefined {
  const watermark = watermarkOf(db, payload.sessionId)
  const userIds = payload.messages.flatMap((message) =>
    message.role === 'user' && typeof message.id === 'string' && message.id !== '' ? [message.id] : [],
  )
  const claimed = new Set(userIds.filter((id) => hasExtractedTurn(db, id) || watermark === id))
  const messages: ExtractionTurn[] = []
  let include = false
  let hasUser = false
  for (const message of payload.messages) {
    if (message.role === 'user') {
      const id = typeof message.id === 'string' ? message.id : ''
      include = id === '' || !claimed.has(id)
      if (include) hasUser = true
    }
    if (include) messages.push(message)
  }
  if (!hasUser) return undefined
  const ranges = userIds.flatMap((id, index) => {
    const start = payload.messageIds.indexOf(id)
    if (start < 0) return []
    const next = userIds[index + 1]
    const end = next === undefined ? payload.messageIds.length : payload.messageIds.indexOf(next)
    return [{ id, start, end: end < 0 ? payload.messageIds.length : end }]
  })
  const messageIds = ranges
    .filter((range) => !claimed.has(range.id))
    .flatMap((range) => payload.messageIds.slice(range.start, range.end))
  const forceKeepMessageIds = payload.forceKeepMessageIds?.filter((id) => messageIds.includes(id))
  return {
    ...payload,
    text: messages.filter((message) => message.role === 'user').map((message) => message.text).join('\n'),
    messages,
    messageIds,
    thresholdMessageIds: [...payload.messageIds],
    ...(forceKeepMessageIds === undefined ? {} : { forceKeepMessageIds }),
  }
}

/**
 * Build the insert input of one candidate.
 *
 * @param candidate Candidate to store.
 * @param payload The flushed turn, for provenance.
 * @param scope Resolved memory scope.
 * @param projectKey Resolved project key, for a project-scoped turn.
 * @returns The fields handed to the store.
 */
function memoryInputOf(
  candidate: Candidate,
  payload: TurnPayload,
  scope: MemoryScope,
  projectKey: string | undefined,
  source: string | undefined,
): SaveMemoryInput {
  const evidence = resolveEvidence(candidate)
  return {
    scope,
    kind: candidate.kind,
    l0: candidate.l0,
    l1: candidate.l1,
    ...(evidence === undefined ? {} : { l2: evidence.text }),
    ...(projectKey === undefined ? {} : { projectKey }),
    tags: candidate.tags,
    importance: candidate.importance,
    confidence: candidate.confidence,
    provenance: provenanceOf(candidate, payload),
    ...(candidate.basis === undefined ? {} : { basis: candidate.basis }),
    ...(scope === 'project' ? { role: 'project' as const } : {}),
    ...(source === undefined || source.trim() === '' ? {} : { source: source.trim() }),
    // Semantic summaries and their original evidence are both searchable;
    // automatic injection still renders only the summary fields.
    indexBody: true,
  }
}

/**
 * Insert one candidate, with its embedding when one was computed.
 *
 * @param db Open database.
 * @param write Resolved candidate.
 * @param payload The flushed turn.
 * @param scope Resolved memory scope.
 * @param projectKey Resolved project key.
 * @param signature Embedding signature of the stored vector.
 * @returns The new memory id.
 */
function createMemoryRow(
  db: DatabaseSync,
  write: PreparedWrite,
  payload: TurnPayload,
  scope: MemoryScope,
  projectKey: string | undefined,
  signature: string,
): string {
  const input = memoryInputOf(write.candidate, payload, scope, projectKey, write.writeSource)
  if (write.vector === undefined) return saveMemory(db, input)
  return saveMemoryWithVector(db, input, encodeVector(write.vector), signature)
}

/**
 * Keep only the similar memories at or above the configured prefilter threshold.
 *
 * A hit whose row disappeared between the vector scan and this load is dropped;
 * the remaining refs are what the model may target. Their text is redacted on
 * the way out: a row can predate this pipeline (or come from `memory_save`), so
 * the dedupe prompt must never be the place a stored secret reaches a model.
 *
 * @param db Open database.
 * @param hits Vector hits, best first.
 * @param threshold Cosine similarity below which a hit is ignored.
 * @returns Similar memories with their redacted text and score.
 */
function similarRefsOf(
  db: DatabaseSync,
  hits: readonly { id: string; score: number }[],
  threshold: number,
): CandidateRef[] {
  const accepted = hits.filter((hit) => hit.score >= threshold)
  if (accepted.length === 0) return []
  const rows = loadMemoriesByIds(
    db,
    accepted.map((hit) => hit.id),
  )
  const byId = new Map(rows.map((row) => [row.id, row]))
  const refs: CandidateRef[] = []
  for (const hit of accepted) {
    const row = byId.get(hit.id)
    if (row === undefined) continue
    refs.push({
      id: row.id,
      l0: redactSecrets(row.l0),
      l1: redactSecrets(row.l1),
      score: hit.score,
    })
  }
  return refs
}

/**
 * Union the tag sets of a merge into one bounded list.
 *
 * The stored tags come first, then the model's merged set and finally the
 * candidate's own tags: a merge never silently drops a keyword, and the bounds
 * are the extractor's (at most six tags, forty characters each).
 *
 * @param existing Tags of the memory being merged into.
 * @param decided Tags returned by the dedupe model, when any.
 * @param candidate Tags of the incoming candidate.
 * @returns Deduplicated, bounded tags.
 */
function mergedTagsOf(
  existing: readonly string[],
  decided: readonly string[] | undefined,
  candidate: readonly string[],
): string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  for (const entry of [...existing, ...(decided ?? []), ...candidate]) {
    if (typeof entry !== 'string') continue
    const tag = entry.trim().slice(0, MAX_TAG_CHARS)
    if (tag === '') continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

/**
 * Build the audit detail object of one write decision.
 *
 * Only ids and the model's reason travel here: the candidate text and the
 * conversation never do, so the table cannot accumulate secrets. The reason is
 * model output, though, and it can restate a credential it read from a stored
 * memory, so it is redacted before it is written.
 *
 * @param decision Applied decision.
 * @param targetId Target memory, when the action had one.
 * @param triggerWord Whether the batch was forced by an explicit trigger word.
 * @returns A small JSON-serialisable detail object.
 */
function auditDetail(
  decision: DedupDecision,
  targetId?: string,
  triggerWord = false,
): Record<string, unknown> {
  const detail: Record<string, unknown> = { source: 'extraction' }
  if (targetId !== undefined) detail.targetId = targetId
  if (decision.reason !== undefined) detail.reason = redactSecrets(decision.reason)
  // A separate key on purpose: `reason` carries the dedupe decision's own text.
  if (triggerWord) detail.triggerWord = true
  return detail
}

/**
 * Degrade a decision whose target is gone to a plain creation.
 *
 * A decision is made before the write transaction opens, so another process can
 * archive or delete the target in between. Creating the memory is the only safe
 * action left: skipping would lose the candidate and merging into a missing row
 * would throw.
 *
 * A `project_index` row is never a merge or supersede target: it is a pointer
 * to a file that the project refresh owns, and rewriting it from extracted
 * conversation text would silently replace the project knowledge index.
 *
 * @param decision Resolved decision.
 * @param target Loaded target row, when one was found.
 * @returns The decision to apply and its usable target.
 */
export function usableDecision(
  decision: DedupDecision,
  target: MemoryRow | undefined,
): { decision: DedupDecision; target: MemoryRow | undefined } {
  if (decision.action === 'CREATE') return { decision, target: undefined }
  if (target === undefined || target.status !== 'active') {
    return {
      decision: { action: 'CREATE', reason: 'the target memory is no longer available' },
      target: undefined,
    }
  }
  if (target.kind === PROJECT_INDEX_KIND) {
    return {
      decision: { action: 'CREATE', reason: 'a project index row is not a merge target' },
      target: undefined,
    }
  }
  // MERGE rewrites the target's text in place. For a kind that records what happened — a
  // decision, an incident — that silently rewrites history, and it is how the fabricated
  // decision propagated: the rewritten text kept the old row's authority. Two rows saying
  // similar things is recoverable; one row whose text no longer matches the record is not.
  //
  // SUPERSEDE stays allowed for these kinds: it appends a new row and marks the old one as
  // replaced, so a reversal is itself recorded rather than overwritten.
  if (decision.action === 'MERGE' && !canMergeInto(target.kind)) {
    return {
      decision: {
        action: 'CREATE',
        reason: `${target.kind} records an event; merging would rewrite it`,
      },
      target: undefined,
    }
  }
  return { decision, target }
}

/**
 * Apply one resolved decision inside the batch transaction.
 *
 * @param db Open database with the batch transaction open.
 * @param write Resolved candidate and decision.
 * @param payload The flushed turn, for provenance.
 * @param scope Resolved memory scope.
 * @param projectKey Resolved project key.
 * @param signature Embedding signature used for stored vectors.
 * @param now Shared event time of the batch.
 */
function applyPreparedWrite(
  db: DatabaseSync,
  write: PreparedWrite,
  payload: TurnPayload,
  scope: MemoryScope,
  projectKey: string | undefined,
  signature: string,
  now: number,
): void {
  const { candidate, decision, target } = write
  const forceKeep = isForceKeepCandidate(payload, candidate.grounding, payload.messages)

  if (decision.action === 'CREATE') {
    const id = createMemoryRow(db, write, payload, scope, projectKey, signature)
    recordAudit(db, {
      actor: AUDIT_ACTOR,
      action: 'create',
      memoryId: id,
      detail: auditDetail(decision, undefined, forceKeep),
      at: now,
    })
    return
  }

  if (decision.action === 'SKIP') {
    recordAudit(db, {
      actor: AUDIT_ACTOR,
      action: 'skip',
      memoryId: decision.targetId ?? null,
      detail: auditDetail(decision, decision.targetId, forceKeep),
      at: now,
    })
    return
  }

  if (target === undefined) {
    // Defensive: `usableDecision` converts this case before the transaction, so
    // it can only happen if the row vanished while the transaction was open.
    const id = createMemoryRow(db, write, payload, scope, projectKey, signature)
    recordAudit(db, {
      actor: AUDIT_ACTOR,
      action: 'create',
      memoryId: id,
      detail: {
        source: 'extraction',
        reason: 'the target memory is no longer available',
        ...(forceKeep ? { triggerWord: true } : {}),
      },
      at: now,
    })
    return
  }

  if (target.kind === PROJECT_INDEX_KIND) {
    // Defensive twin of `usableDecision`: a merge/supersede must never rewrite
    // or archive a project pointer, so the candidate becomes a new row instead.
    const id = createMemoryRow(db, write, payload, scope, projectKey, signature)
    recordAudit(db, {
      actor: AUDIT_ACTOR,
      action: 'create',
      memoryId: id,
      detail: {
        source: 'extraction',
        reason: 'a project index row is not a merge target',
        ...(forceKeep ? { triggerWord: true } : {}),
      },
      at: now,
    })
    return
  }

  if (decision.action === 'MERGE') {
    const applied = applyMerge(db, target.id, {
      l0: decision.mergedL0 ?? candidate.l0,
      l1: decision.mergedL1 ?? candidate.l1,
      // Original evidence on the target is immutable. A merge versions only
      // the summary layer; incoming quotes remain append-only provenance.
      tags: mergedTagsOf(target.tags, decision.tags, candidate.tags),
      importance: Math.max(target.importance, candidate.importance),
      provenanceAppend: {
        ...(candidate.basis === undefined ? {} : { speaker: candidate.basis }),
        sessionId: payload.sessionId,
        messageIds: payload.messageIds,
        ...(candidate.grounding === undefined ? {} : { grounding: candidate.grounding }),
      },
      updatedAt: now,
    })
    if (!applied) {
      const id = createMemoryRow(db, write, payload, scope, projectKey, signature)
      recordAudit(db, {
        actor: AUDIT_ACTOR,
        action: 'create',
        memoryId: id,
        detail: {
          source: 'extraction',
          reason: 'the target memory is no longer available',
          ...(forceKeep ? { triggerWord: true } : {}),
        },
        at: now,
      })
      return
    }
    // The stored vector described the text before the merge. Replace it with
    // the final summary's embedding, or clear it when no embedding is available;
    // leaving the old vector beside new text is never a valid state.
    if (write.vector !== undefined) {
      setMemoryVector(db, target.id, encodeVector(write.vector), signature)
    } else {
      clearMemoryVector(db, target.id)
    }
    recordAudit(db, {
      actor: AUDIT_ACTOR,
      action: 'merge',
      memoryId: target.id,
      detail: auditDetail(decision, target.id, forceKeep),
      at: now,
    })
    return
  }

  // SUPERSEDE: create the replacement first, then retire the old row.
  //
  // The order matters. Archiving first means a failure in `createMemoryRow` leaves the store
  // with the old memory gone and no replacement — the batch transaction rolls back, but the
  // window exists, and the reverse order needs no window at all. The chain is written after
  // both rows exist, so a link can never point at a row that was never created.
  const createdId = createMemoryRow(db, write, payload, scope, projectKey, signature)
  archiveMemory(db, target.id, now)
  addMemoryLink(db, target.id, createdId, 'superseded_by', now)
  recordAudit(db, {
    actor: AUDIT_ACTOR,
    action: 'supersede',
    memoryId: createdId,
    detail: auditDetail(decision, target.id, forceKeep),
    at: now,
  })
}

/**
 * Claim one turn inside the caller's open `BEGIN IMMEDIATE` transaction.
 *
 * The insert is deliberately the first write of an extraction transaction. A
 * conflict means another process already committed this turn, so the caller
 * must commit no memory rows and skip the batch.
 */
function claimTurns(db: DatabaseSync, turnKeys: readonly string[], sessionId: string, at: number): boolean {
  for (const turnKey of turnKeys) {
    if (!recordExtractedTurn(db, turnKey, sessionId, at)) return false
  }
  return true
}

/**
 * Record a successful turn watermark inside the transaction that claimed it.
 */
function markTurnExtracted(
  db: DatabaseSync,
  turnKey: string | undefined,
  sessionId: string,
  at: number = nowMs(),
): void {
  if (turnKey === undefined) return
  setWatermark(db, sessionId, turnKey, at)
}

/**
 * Commit a legitimate empty extraction atomically with its turn claim.
 *
 * A conflict is a successful no-op: another process completed the same turn.
 * Unexpected failures roll back both tables so the turn remains retryable.
 */
function completeEmptyExtraction(
  db: DatabaseSync,
  turnKeys: readonly string[],
  sessionId: string,
): boolean {
  return recordEmptyExtraction(db, { sessionId, turnKeys, at: nowMs() })
}

/**
 * Write one prepared batch inside a single `BEGIN IMMEDIATE` transaction.
 *
 * Every memory, vector, link and audit row of the batch commits together or not
 * at all, so a failure halfway through cannot leave a half-written turn behind.
 * A rollback failure is deliberately swallowed: it only means there was no
 * transaction left, and the original error is the one worth reporting.
 *
 * @param db Open database.
 * @param prepared Resolved writes in candidate order.
 * @param payload The flushed turn.
 * @param scope Resolved memory scope.
 * @param projectKey Resolved project key.
 * @param signature Embedding signature used for stored vectors.
 * @param turnKey Turn identity to record with the batch, if the host supplied one.
 */
function applyPreparedWrites(
  db: DatabaseSync,
  prepared: readonly PreparedWrite[],
  payload: TurnPayload,
  scope: MemoryScope,
  projectKey: string | undefined,
  signature: string,
  turnKey: string | undefined,
): void {
  const now = nowMs()
  db.exec('BEGIN IMMEDIATE')
  try {
    const turnKeys = turnKeysOf(payload)
    if (!claimTurns(db, turnKeys, payload.sessionId, now)) {
      db.exec('ROLLBACK')
      return
    }
    for (const write of prepared) {
      applyPreparedWrite(db, write, payload, scope, projectKey, signature, now)
    }
    markTurnExtracted(db, turnKey, payload.sessionId, now)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original failure is the one to report.
    }
    throw error
  }
}

/**
 * Run the admission/dedupe/write pipeline of one finished turn.
 *
 * Order matters and mirrors design §8.1: the caller has already replaced
 * secrets, the extractor has returned candidates, admission drops the weak ones,
 * every admitted candidate is embedded and compared with the same scope, the
 * dedupe model classifies it, and only then does one transaction write the
 * whole batch. Similarity and model failures degrade instead of failing: a
 * candidate with no embedding is created, and a dedupe failure falls back to
 * the similarity decision. Both degradations are reported once per batch as a
 * value-free count, never with the model output or the transport error.
 *
 * @param deps Database, turn, candidates, tuning and resolved dependencies.
 * @throws {Error} when a batch write fails; the transaction is rolled back first.
 */
async function persistCandidates(deps: PersistDeps): Promise<void> {
  const { db, ctx, payload, candidates, admittedMessages, extraction, similarity, generate } = deps
  // A trigger word outranks the extractor's own noise verdict only for the
  // message range that authorized it. The mapped copy is used for admission;
  // `memoryInputOf` builds the stored input field by field, so `keep` never
  // leaks into the store.
  // Every candidate must quote something the model was actually given. The collector already
  // filtered by `role`, so this is not a speaker question any more — it is "did you copy this
  // from the input", and a quote invented or carried over from another turn fails here.
  //
  // Demotion is gone on purpose. v0.5.0 turned an unattributable `decision` into a `fact`
  // and the same sentence was injected verbatim, which changed the label and nothing else.
  // Grounding answers whether the model saw these words; the register answers whether the
  // model was told they describe reality. A hypothetical wearing `preference` reads back as
  // fact, and no quote check can tell it apart — the words really were the user's.
  const grounded = withoutConstructedReality(
    candidates.flatMap((candidate) =>
      admitByGrounding([candidate], admittedMessages, {
        explicitlyRequested: isForceKeepCandidate(
          payload,
          candidate.grounding,
          admittedMessages,
        ),
      }),
    ),
  )
  // Force-keep is turn/message scoped. A merged batch cannot let one turn's
  // explicit "remember this" authorize another turn's candidates.
  const considered = grounded.map((candidate) =>
    isForceKeepCandidate(payload, candidate.grounding, deps.admittedMessages)
      ? { ...candidate, keep: true, importance: Math.max(candidate.importance, 0.7) }
      : candidate,
  )
  const admitted = considered.filter((candidate) =>
    decideAdmission(candidate, extraction.admission),
  )
  if (admitted.length === 0) {
    // A response of `{"memories":[]}` means "nothing worth remembering", not a failure. The
    // claim and watermark commit together so retries cannot re-call the model for this turn.
    completeEmptyExtraction(db, turnKeysOf(payload), payload.sessionId)
    return
  }

  const { scope, projectKey } = scopeOf(payload)
  if (deps.writePolicy?.projectOnly === true && scope !== 'project') {
    completeEmptyExtraction(db, turnKeysOf(payload), payload.sessionId)
    return
  }
  const topK =
    typeof extraction.dedupTopK === 'number' && Number.isFinite(extraction.dedupTopK)
      ? Math.min(MAX_DEDUP_TOP_K, Math.max(0, Math.floor(extraction.dedupTopK)))
      : 0

  const prepared: PreparedWrite[] = []
  let similarityFailure: unknown
  let dedupeFallbacks = 0
  for (const candidate of admitted) {
    let vector: Float32Array | undefined
    let similar: CandidateRef[] = []
    if (similarity !== null) {
      try {
        const values = await similarity.embedder.embedOne(
          `${candidate.l0}\n${candidate.l1}`,
          { inputType: 'document' },
        )
        vector = new Float32Array(values)
        // `dedupTopK = 0` is a way to turn the similarity check off, not a way
        // to skip the embedding: the vector is what makes the row retrievable.
        if (topK > 0) {
          const result = similarity.vectorIndex.search(
            db,
            vector,
            {
              status: 'active',
              scopes: [scope],
              ...(projectKey === undefined ? {} : { projectKey }),
            },
            topK,
          )
          similar = similarRefsOf(db, result.hits, extraction.dedupThreshold)
        }
      } catch (error) {
        // One bad embedding call must not cost the candidate: it is stored
        // without a vector and without a similarity check.
        if (similarityFailure === undefined) similarityFailure = error
        vector = undefined
        similar = []
      }
    }

    const decided = await decideDedup({
      generate,
      similar,
      candidate: { kind: candidate.kind, l0: candidate.l0, l1: candidate.l1 },
      onFallback: () => {
        dedupeFallbacks += 1
      },
    })
    const target =
      decided.action === 'CREATE' || decided.targetId === undefined
        ? undefined
        : getMemory(db, decided.targetId)
    const resolved = usableDecision(decided, target)
    if (resolved.decision.action === 'MERGE') {
      // The target vector must describe the final merged summary, not the
      // incoming candidate. A failed re-embed is represented by `undefined` and
      // clears the old vector inside the write transaction.
      vector = undefined
      if (similarity !== null) {
        try {
          const values = await similarity.embedder.embedOne(
            `${resolved.decision.mergedL0 ?? candidate.l0}\n${resolved.decision.mergedL1 ?? candidate.l1}`,
            { inputType: 'document' },
          )
          vector = new Float32Array(values)
        } catch (error) {
          if (similarityFailure === undefined) similarityFailure = error
        }
      }
    }
    prepared.push({
      candidate,
      decision: resolved.decision,
      vector,
      target: resolved.target,
      writeSource: deps.writeSource,
    })
  }

  if (similarityFailure !== undefined) {
    warnExtraction(
      ctx,
      'memory dedupe similarity degraded; candidates are written without vector search',
      similarityFailure,
    )
  }

  if (dedupeFallbacks > 0) {
    // The fallback can decide SKIP, so a model outage silently drops a
    // high-similarity candidate. Counting it here is the only observability:
    // the model output and the transport error are never logged.
    warnExtraction(
      ctx,
      `memory dedupe model degraded; ${dedupeFallbacks} candidate${
        dedupeFallbacks === 1 ? '' : 's'
      } fell back to the similarity threshold`,
    )
  }

  applyPreparedWrites(
    db,
    prepared,
    payload,
    scope,
    projectKey,
    similarity?.embedder.signature ?? '',
    deps.turnKey,
  )
}

/**
 * Optional dependencies of one plugin instance, supplied by later milestones.
 *
 * The vault keeps its own runtime and automatic capture; `autoCaptureHook` exists
 * for tests (and any future host) that want to replace the capture hook. The
 * hook is only used when `vault.enabled` and `vault.autoCapture` are both on, and
 * a failing hook still degrades to redaction (one value-free warning per turn).
 */
export interface ApplyDeps {
  /** Vault capture used to store detected secrets before extraction sees them. */
  autoCaptureHook?: AutoCaptureHook
  /**
   * Vault runtime built by the host (T16 after unlock, or a test double). Omitted
   * means the plugin creates its own lazy keyguard-backed runtime, which starts
   * locked (R16a).
   */
  vaultRuntime?: VaultRuntime
  /** Fetch implementation for `vault_use`; tests inject a fake. */
  vaultFetchImpl?: typeof fetch
  /** Test-only scrypt cost override for keyguard init/unlock and vault export/import. */
  vaultScrypt?: Pick<ScryptParams, 'N' | 'r' | 'p'>
  /** Test-only project scanner seam; production uses the real bounded scanner. */
  projectScan?: typeof scanProject
  /**
   * Timer primitives for the dream scheduler. Production resolves the host
   * timer service (`ctx.timer`); tests inject a fake timer or omit both, in
   * which case the daily/idle schedule stays off and manual dream runs still
   * work.
   */
  schedulerTimer?: DreamTimer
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
 * @param deps Optional injected dependencies; production loads without any.
 */
export function apply(ctx: Context, config: PluginConfig, deps: ApplyDeps = {}): void {
  // `dataDir` is not settings-mutable (no MUTABLE_FIELDS path), so these paths stay pre-override.
  const dataDir = resolveDataDir(config.dataDir)
  const db = openDb(dataDir)
  pluginLogger = createRuntimeLogger({ dir: join(dataDir, 'logs') })
  pluginLogger.info('plugin starting', { dataDir })
  const lockPath = join(dataDir, 'memory.lock')
  /** Set once unload begins; background schedulers refuse new work after this. */
  let stopping = false
  const stopController = new AbortController()
  const projectStopController = new AbortController()
  const DRAIN_TIMEOUT_MS = 5_000
  let activeCalls = 0
  let callsDrained: Promise<void> = Promise.resolve()
  let resolveCallsDrained: (() => void) | undefined
  const startCall = (): void => {
    activeCalls += 1
    if (activeCalls === 1) {
      callsDrained = new Promise((resolve) => {
        resolveCallsDrained = resolve
      })
    }
  }
  const endCall = (): void => {
    activeCalls -= 1
    if (activeCalls === 0) {
      resolveCallsDrained?.()
      resolveCallsDrained = undefined
    }
  }
  const waitForCalls = async (): Promise<void> => {
    while (activeCalls > 0) await callsDrained
  }

  // Settings saved from the Web settings page are persisted in
  // `meta.settings_overrides` and the page promises they take effect after a
  // reload. This is that reload point: the whole config is re-validated through
  // the shared schema before any component is wired, so an override that
  // `setSettings` accepted is really in force and a hand-edited document that
  // no longer validates is ignored instead of disabling the plugin.
  const effective = applySettingsOverrides(config, readSettingsOverrides(db))
  config = effective.config
  if (effective.ignored.length > 0) {
    warnExtraction(
      ctx,
      `memory settings: ${effective.ignored.length} persisted override${
        effective.ignored.length === 1 ? '' : 's'
      } could not be applied and ${
        effective.ignored.length === 1 ? 'was' : 'were'
      } ignored`,
    )
  }
  // `dream.semantic.enabled` became `dream.semantic.mode`. The schema keeps
  // unknown keys, so a legacy key survives parsing and is reported once rather
  // than silently mapped: two configurations must not coexist long-term.
  if ('enabled' in config.dream.semantic) {
    pluginLogger?.warn('dream.semantic.enabled is deprecated; use dream.semantic.mode')
  }
  const removedConfigFields: Array<[string, unknown]> = [
    ['injection.threadIdleHours', (config.injection as Record<string, unknown>).threadIdleHours],
    ['extraction.thinking', (config.extraction as Record<string, unknown>).thinking],
    ['extraction.captureAssistant', (config.extraction as Record<string, unknown>).captureAssistant],
    ['vault.passphraseCacheHours', (config.vault as Record<string, unknown>).passphraseCacheHours],
    ['vault.revealRequiresApproval', (config.vault as Record<string, unknown>).revealRequiresApproval],
    ['vault.useAllowlistRequired', (config.vault as Record<string, unknown>).useAllowlistRequired],
  ]
  for (const [field, value] of removedConfigFields) {
    if (value === undefined) continue
    pluginLogger?.warn(
      field.startsWith('vault.')
        ? `${field} is deprecated and ignored; vault disclosure approval and allowlist checks remain mandatory`
        : `${field} is deprecated and ignored`,
    )
  }
  if (config.injection.decisions.enabled) {
    pluginLogger?.warn('injection.decisions.enabled is not supported in v0.8.0; the channel remains disabled')
  }
  pluginLogger.info('plugin loaded', {
    dataDir,
    appliedOverrides: effective.applied.length,
    ignoredOverrides: effective.ignored.length,
    extraction: `${config.extraction.provider}/${config.extraction.model}`,
    embedding: isEmbeddingConfigured(config),
    rerank: config.rerank.enabled !== false,
    injection: config.injection.enabled !== false,
    l1MaxTokens: config.injection.l1MaxTokens,
  })

  // Optional L3 vector mirror (Task 19/M8). `retrieval.cold.enabled` is off by
  // default, so a bare install never imports the native dependency and never
  // writes a mirror. Only LanceDB is served by retrieval: the pipeline keeps the
  // exact SQLite L3 scan for every other backend, so `auto` without the package
  // (and an explicit `bruteforce`) leaves the mirror off instead of syncing an
  // in-memory mirror that nobody reads. An explicit `lancedb` request explains
  // the degradation once. The adapter is created behind a synchronous facade
  // because the native module can only be imported asynchronously; SQLite stays
  // the only authority and the mirror is a rebuildable `{id, vector}` cache.
  const coldConfig = config.retrieval.cold
  let coldIndex: ColdVectorIndex | undefined
  const coldBackend = coldConfig.backend
  const coldWanted = coldConfig.enabled === true && coldBackend !== 'bruteforce'
  const lanceInstalled = coldWanted && isLanceDbInstalled()
  if (coldWanted && !lanceInstalled) {
    warnExtraction(
      ctx,
      'cold vector index: @lancedb/lancedb is unavailable; the SQLite L3 scan serves retrieval',
    )
  }
  if (lanceInstalled) {
    // A fresh process has no table handle; the identity row written by the last
    // sync is what lets the adapter report the real entry count instead of 0.
    const coldSeed = readColdIndexSeed(db)
    const load = createColdIndex(coldBackend === 'lancedb' ? 'lancedb' : 'auto', {
      dir: join(dataDir, 'cold-index'),
      table: coldConfig.table,
      // The signature is decided per sync (from the live embedder), so the
      // adapter itself is not pinned to a signature it cannot know yet.
      signature: null,
      ...(config.embedding.dimensions > 0 ? { dim: config.embedding.dimensions } : {}),
      ...(coldSeed === null ? {} : { meta: coldSeed }),
      logger: {
        warn(message: string) {
          warnExtraction(ctx, message)
        },
      },
    }).catch((error: unknown) => {
      warnExtraction(
        ctx,
        'cold vector index could not be created; the SQLite L3 scan serves retrieval',
        error,
      )
      return createBruteforceColdIndex()
    })
    coldIndex = createLazyColdIndex('lancedb', () => load)
  }

  // Encrypted vault (design §11, T15). The keyguard instance is created on first
  // use: loading the plugin never reads `vault-key.json` or spawns a protector,
  // and the vault starts locked (R16a). T16's unlock UI calls into this runtime;
  // `deps.vaultRuntime` lets the UI (and tests) inject an unlocked one.
  const vaultEnabled = config.vault.enabled !== false
  const vaultConfig: VaultConfig = {
    keyProtector:
      config.vault.keyProtector === 'auto'
        ? process.platform === 'win32'
          ? 'dpapi'
          : 'passphrase'
        : config.vault.keyProtector,
    autoLockMinutes: config.vault.autoLockMinutes,
  }
  let keyguardVault: Vault | undefined
  const keyguard = (): Vault => {
    if (keyguardVault === undefined) {
      keyguardVault = createVault(dataDir, vaultConfig, {
        // Keyfile loss must never silently re-initialize a vault that holds data.
        hasEntries: () => countVaultEntries(db) > 0,
        // The production cost is N=2^17; the test seam keeps the real keyguard
        // path cheap to exercise end to end.
        ...(deps.vaultScrypt === undefined ? {} : { scrypt: deps.vaultScrypt }),
        logger: {
          warn(message: string) {
            warnExtraction(ctx, message)
          },
        },
      })
    }
    return keyguardVault
  }
  const lazyVaultRuntime: VaultRuntime = {
    cfg: config.vault,
    dataDir,
    isUnlocked: () => keyguard().isUnlocked(),
    lock: () => keyguard().lock(),
    sealEntry: (secret, aad) => keyguard().sealEntry(secret, aad),
    openEntry: (blob, aad) => keyguard().openEntry(blob, aad),
    fingerprint: (secret) => keyguard().fingerprint(secret),
    // v0.8.1 ready-write: sealing needs only the public key; opening needs the
    // unlock-derived private half.
    writeKeyAvailable: () => keyguard().writeKeyAvailable(),
    prepareLockedWrite: () => keyguard().prepareLockedWrite(),
    sealWhileLocked: (secret, aad) => keyguard().sealEntryWhileLocked(secret, aad),
    openWriteSealedEntry: (blob, epk, aad) => keyguard().openWriteSealedEntry(blob, epk, aad),
  }
  const vaultRuntime: VaultRuntime = deps.vaultRuntime ?? lazyVaultRuntime
  /**
   * Capture degradations since plugin load (v0.8.1, design §5.3).
   *
   * Counted here so the next injection can say, in the conversation, that a
   * credential was redacted instead of vaulted. Value-free by construction.
   */
  const captureDegraded = { count: 0, lastAt: 0, day: '' }
  /**
   * Resolve the host approval service at call time.
   *
   * The service may be mounted after this plugin applies; a value captured once
   * here would make `vault_reveal`/`vault_export`/`vault_delete` permanently
   * report `approval-unavailable`. A throwing lookup fails closed like an absent
   * service (R17a).
   */
  const approvalService = (): VaultApproval | undefined => {
    try {
      return typeof ctx.get === 'function'
        ? (ctx.get('approval') as VaultApproval | undefined)
        : undefined
    } catch {
      return undefined
    }
  }
  const vaultTools: VaultToolsOptions = vaultEnabled
    ? {
        runtime: vaultRuntime,
        approval: approvalService,
        use: {
          allowPrivateNetworks: config.vault.use.allowPrivateNetworks,
          allowedCidrs: config.vault.use.allowedCidrs,
        },
        importLimits: config.vault.importLimits,
        exec: config.vault.exec,
        ...(deps.vaultFetchImpl === undefined ? {} : { fetchImpl: deps.vaultFetchImpl }),
        ...(deps.vaultScrypt === undefined ? {} : { scrypt: deps.vaultScrypt }),
      }
    : { runtime: null }

  /**
   * Public vault state for the Host Remote settings view (T16).
   *
   * Only status flags and the protector kind travel: no key material, no
   * passphrase, no key-file path. A status read never instantiates the keyguard,
   * so opening Settings cannot create a key file; `initialized` is read from the
   * key file itself and `unlocked` from an already-created instance (or the
   * injected runtime).
   */
  const vaultStatus = (): VaultStatusView => {
    if (!vaultEnabled) return { enabled: false, initialized: false, unlocked: false }
    const initialized = existsSync(join(dataDir, VAULT_KEY_FILE))
    const unlocked =
      deps.vaultRuntime === undefined
        ? keyguardVault?.isUnlocked() === true
        : deps.vaultRuntime.isUnlocked()
    const protectorKind = keyguardVault?.protectorKind
    const degradation = keyguardVault?.degradation
    // A status read does not instantiate the keyguard, so before the first
    // vault operation the guarded key file is the only evidence: reading it
    // lets the first Vault render show the badge without waiting for a write.
    const writeKeyAvailable =
      keyguardVault !== undefined
        ? keyguardVault.writeKeyAvailable() === true
        : initialized && writeKeyAvailableInKeyFile(dataDir)
    let pendingAuthorizationCount = 0
    try {
      pendingAuthorizationCount = listVaultEntries(db).filter(
        (entry) =>
          entry.auto && entry.allowlist.length === 0 && entry.commandAllowlist.length === 0,
      ).length
    } catch {
      // Status is observability; an unreadable store must not break the page.
    }
    return {
      enabled: true,
      initialized,
      unlocked,
      writeKeyAvailable,
      pendingAuthorizationCount,
      ...(protectorKind === undefined ? {} : { protectorKind }),
      ...(degradation === undefined ? {} : { degradation: { ...degradation } }),
      ...(captureDegraded.count > 0 && !unlocked
        ? { degraded: { count: captureDegraded.count, lastAt: captureDegraded.lastAt } }
        : {}),
    }
  }

  /**
   * The one vault session every path shares (T17).
   *
   * The Remote's unlock/lock calls, the `vault_*` tools and automatic capture
   * all delegate to the same `vaultRuntime` (the lazily created keyguard in
   * production, or an injected test runtime), so unlocking from the UI makes
   * capture work and locking it takes the tools back to locked. A wrapper over
   * an injected runtime has no key material of its own and never initializes a
   * second vault.
   */
  const vaultSession: VaultSession = {
    status: vaultStatus,
    isUnlocked: () => vaultRuntime.isUnlocked(),
    async initialize(passphrase: string): Promise<void> {
      if (!vaultEnabled) throw new VaultError('not-initialized', 'the vault is disabled')
      if (deps.vaultRuntime !== undefined) {
        throw new VaultError(
          'not-initialized',
          'the injected vault runtime owns its own key lifecycle',
        )
      }
      await keyguard().initialize(passphrase)
    },
    async unlock(passphrase: string): Promise<void> {
      if (!vaultEnabled) throw new VaultError('not-initialized', 'the vault is disabled')
      if (deps.vaultRuntime !== undefined) {
        if (!deps.vaultRuntime.isUnlocked()) {
          throw new VaultError('not-initialized', 'the injected vault runtime is locked')
        }
        return
      }
      await keyguard().unlock(passphrase)
    },
    lock(): void {
      if (deps.vaultRuntime !== undefined) deps.vaultRuntime.lock()
      else keyguardVault?.lock()
    },
    sealEntry: (secret, aad) => vaultRuntime.sealEntry(secret, aad),
    openEntry: (blob, aad) => vaultRuntime.openEntry(blob, aad),
    fingerprint: (secret: string): string | null =>
      fingerprintVaultSecret(vaultRuntime, secret),
  }

  // Project knowledge index (T13, design §10/§19.1-7). Root registration,
  // background refresh and block rendering live beside the injector because both
  // the pre-step and `/memory project` need them; none of it touches a model.
  const projectConfig = config.project
  const projectEnabled = projectConfig.enabled !== false
  const projectScanner = deps.projectScan ?? scanProject
  /** Last successful refresh per normalized root, for the `refreshMinutes` rule. */
  const projectLastRefresh = new Map<string, number>()
  /** One in-flight refresh per root; concurrent callers share the same promise. */
  const projectRefreshes = new Map<string, Promise<ProjectRootRefresh>>()

  interface ProjectRootRefresh {
    indexed: number
    errors: string[]
    warnings: string[]
    stats?: ProjectSyncStats
  }

  /**
   * Register the project of one agent and report its normalized key.
   *
   * @param agent Live agent or structural test double.
   * @returns The key, or `undefined` when the agent carries no cwd.
   */
  const registerAgentProject = (agent: unknown): string | undefined => {
    const cwd = agentCwdOf(agent)
    if (cwd === undefined) return undefined
    try {
      registerProjectRoot(db, cwd)
    } catch {
      // Registration is bookkeeping: the block and the command still work.
    }
    return normalizeProjectKey(cwd)
  }

  /**
   * Render the `<project-context>` block of one agent, degrading failures to no block.
   *
   * @param agent Live agent or structural test double.
   * @returns The block, or `null` when disabled, keyless or unindexed.
   */
  const projectBlockFor = async (agent: unknown): Promise<ProjectBlock | null> => {
    // R14c: the injection master switch covers both blocks. A disabled injector
    // must not still append a project segment to the step.
    if (config.injection.enabled === false) return null
    if (!projectEnabled || config.injection.includeProjectIndex === false) return null
    const cwd = agentCwdOf(agent)
    if (cwd === undefined) return null
    try {
      return await renderProjectBlock(db, {
        projectKey: normalizeProjectKey(cwd),
        // Documentation is read through the filesystem, so the root stays the
        // native path DSH reported; only the key is normalized.
        root: cwd,
        docNames: projectConfig.docNames,
        maxEntries: config.injection.projectIndexMaxEntries,
        maxTokens: projectConfig.projectMaxTokens,
        // Documentation is read through the same byte bound as a scanned file:
        // the block quotes at most this prefix of one document.
        maxDocBytes: projectConfig.maxFileBytes,
      })
    } catch (error) {
      warnExtraction(ctx, 'project context rendering failed', error)
      return null
    }
  }

  /**
   * Refresh one normalized root, sharing any in-flight refresh for that root.
   *
   * Each root owns its success timestamp and failure result. The promise is
   * tracked until it settles so unload can wait before closing SQLite.
   */
  const refreshProjectRoot = (
    root: string,
    signal?: AbortSignal,
    manual = false,
  ): Promise<ProjectRootRefresh> => {
    if (stopping || !projectEnabled) {
      return Promise.resolve({ indexed: 0, errors: [], warnings: [] })
    }
    const effectiveSignal = signal === undefined
      ? projectStopController.signal
      : AbortSignal.any([signal, projectStopController.signal])
    let projectKey: string
    try {
      projectKey = normalizeProjectKey(root)
    } catch (error) {
      return Promise.resolve({
        indexed: 0,
        errors: [error instanceof Error ? error.message : String(error)],
        warnings: [],
      })
    }
    const existing = projectRefreshes.get(projectKey)
    if (existing !== undefined) return existing

    let task: Promise<ProjectRootRefresh>
    task = (async (): Promise<ProjectRootRefresh> => {
      try {
        if (manual) {
          const scanned = await projectScanner(root, {
            maxFiles: projectConfig.maxFiles,
            maxFileBytes: projectConfig.maxFileBytes,
            gitignore: projectConfig.gitignore,
            ignoreDirs: projectConfig.ignoreDirs,
            signal: effectiveSignal,
          })
          const stats = await syncProjectIndex(db, {
            projectKey,
            root,
            files: scanned.files,
            skipped: scanned.skipped,
            truncated: scanned.truncated,
            incomplete: scanned.incomplete,
            unreadable: scanned.unreadable,
          })
          return {
            indexed: stats.added + stats.updated,
            errors: [],
            warnings: stats.warnings,
            stats,
          }
        }
        return await refreshProjects(db, {
          roots: [projectKey],
          scan: projectScanner,
          config: {
            maxFiles: projectConfig.maxFiles,
            maxFileBytes: projectConfig.maxFileBytes,
            gitignore: projectConfig.gitignore,
            ignoreDirs: projectConfig.ignoreDirs,
          },
          signal: effectiveSignal,
        })
      } catch (error) {
        return {
          indexed: 0,
          errors: [error instanceof Error ? error.message : String(error)],
          warnings: [],
        }
      }
    })()
      .then((result) => {
        // A stamp records a successful scan for this root only. A failed root is
        // retried on the next pre-step without delaying any sibling root.
        if (result.errors.length === 0) projectLastRefresh.set(projectKey, nowMs())
        return result
      })
      .finally(() => {
        if (projectRefreshes.get(projectKey) === task) projectRefreshes.delete(projectKey)
      })
    projectRefreshes.set(projectKey, task)
    return task
  }

  /** Refresh several roots independently and aggregate their reports. */
  const refreshProjectRoots = async (
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ indexed: number; errors: string[]; warnings: string[] }> => {
    if (stopping || !projectEnabled || roots.length === 0) {
      return { indexed: 0, errors: [], warnings: [] }
    }
    const normalized = [...new Set(roots.map((root) => normalizeProjectKey(root)))]
    const results = await Promise.all(normalized.map((root) => refreshProjectRoot(root, signal)))
    return {
      indexed: results.reduce((sum, result) => sum + result.indexed, 0),
      errors: results.flatMap((result) => result.errors),
      warnings: results.flatMap((result) => result.warnings),
    }
  }

  /** Wait until every project refresh that was in flight at unload has settled. */
  const waitForProjectRefreshes = async (): Promise<void> => {
    await Promise.allSettled([...projectRefreshes.values()])
  }

  /**
   * Fire-and-forget refresh of the registered roots whose TTL expired.
   *
   * Runs outside the step so a slow scan never delays a turn; failures are one
   * warning and the next pre-step retries. The staleness stamp is written only
   * after the refresh completed without errors, so a failed scan is retried
   * rather than hidden for a whole `refreshMinutes` window.
   */
  const scheduleStaleProjectRefresh = (): void => {
    if (stopping || !projectEnabled) return
    const roots = readProjectRoots(db)
    if (roots.length === 0) return
    const now = nowMs()
    const intervalMs = Math.max(1, Math.floor(projectConfig.refreshMinutes)) * 60_000
    const stale = roots.filter((root) => {
      const last = projectLastRefresh.get(root)
      return last === undefined || now - last >= intervalMs
    })
    if (stale.length === 0) return
    void refreshProjectRoots(stale)
      .then((result) => {
        if (result.errors.length > 0) {
          warnExtraction(ctx, `project index refresh degraded: ${redactSecrets(result.errors.join('; '))}`)
        } else if (result.warnings.length > 0) {
          warnExtraction(ctx, `project index refresh notes: ${redactSecrets(result.warnings.join('; '))}`)
        }
      })
      .catch((error) => {
        warnExtraction(ctx, 'project index refresh failed', error)
      })
  }

  let runtime: RetrievalRuntime | null = null
  const retrieval = (): RetrievalRuntime =>
    (runtime ??= createRetrievalRuntime(db, config, ctx, coldIndex))
  const search = async (input: SearchInput): Promise<SearchOutput> => {
    const output = await retrieval().pipeline.search(input)
    // An L3 answer revives its memories immediately (design §7.1/R10): the
    // pipeline already recorded the hit, this moves the tier back to L2. The
    // answer exists by now, so a failed revival is a warning, never a failure.
    if (output.diagnostics.revivedFromL3.length > 0) {
      try {
        const revived = applyRevivals(db, output.diagnostics.revivedFromL3, nowMs())
        // The caller is told the memory is usable again: report the tier the
        // row now has, not the L3 pool it was read from.
        const revivedIds = new Set(revived.map((change) => change.id))
        for (const item of output.items) {
          if (revivedIds.has(item.id)) item.tier = 2
        }
      } catch (error) {
        warnExtraction(ctx, 'memory revival after an L3 search failed', error)
      }
    }
    return output
  }

  /**
   * Conversation-visible notice of vault capture degradations (v0.8.1, §5.3).
   *
   * Returns `undefined` once the vault is unlocked: the unlock is the fix, and
   * a stale warning after it would only be noise.
   */
  const captureDegradedNotice = (): string | undefined => {
    if (!vaultEnabled) return undefined
    if (vaultRuntime.isUnlocked()) {
      // An unlock is the fix; drop the counter so a later re-lock does not
      // resurrect a stale warning (v0.8.1 audit fix).
      captureDegraded.count = 0
      return undefined
    }
    if (captureDegraded.count === 0) return undefined
    return `[vault] 本会话有 ${captureDegraded.count} 个凭据被涂抹；保险库锁定，未能入库。解锁 Vault 后，下一次出现会自动入库。`
  }

  const injector = createInjector(
    {
      db,
      // Resolved lazily so loading the plugin never builds an embedder, and so
      // both features rank over the same vector space once one is built.
      vectorRuntime: () => {
        const shared = retrieval()
        return { embedder: shared.embedder, vectorIndex: shared.vectorIndex }
      },
      // The project segment is rendered from the index rows of the agent cwd;
      // when the project was never indexed (or is disabled) this is `null`.
      projectBlock: projectBlockFor,
      ...(hasCustomAccess(config) ? { access: config.access } : {}),
      writeProjectOnly: config.write.projectOnly,
      notice: captureDegradedNotice,
    },
    {
      ...config.injection,
      // The authoritative decision channel is deliberately closed in v0.8.0,
      // even if a persisted override asks for it.
      decisions: { ...config.injection.decisions, enabled: false },
    },
  )

  // Background work is drained by the final unload effect registered after
  // every producer exists. SQLite must remain open until those producers stop.

  // Project roots are learned from live sessions: the first pre-step of a cwd
  // registers it (bounded registry) and schedules a background refresh when the
  // root is stale. Registered before the injector so a later turn of this
  // session finds the index rows; the refresh itself never blocks the step.
  ctx.effect(
    () =>
      ctx.on(
        'agent/pre-step',
        (payload: unknown, next: () => Promise<PreStepDecision>) => {
          try {
            if (projectEnabled) {
              const agent = payloadAgentOf(payload)
              if (registerAgentProject(agent) !== undefined) scheduleStaleProjectRefresh()
            }
          } catch {
            // Root bookkeeping must never disturb a step.
          }
          return next()
        },
      ),
    'dsh-memory-pro: register project roots',
  )

  // The host owns the listener's lifetime once the fiber unloads; keeping the
  // disposer in an effect makes that explicit (R11).
  ctx.effect(
    () => ctx.on('agent/pre-step', injector.handlePreStep),
    'dsh-memory-pro: inject l1 memories',
  )

  // Dream maintenance (M4, design §12): the mechanical phase runs behind a
  // cross-process lock, triggered daily, after an idle window, or manually via
  // `/memory dream`. The semantic (LLM) phase follows it in the same run. The
  // scheduler only arms timers when the host exposes a timer service (or a test
  // injects one); the manual trigger always works.
  const dreamLogger = { warn: (message: string) => warnExtraction(ctx, message) }
  // Three tiers, one knob: `extraction` (default) reuses the extraction route,
  // `session` swaps in the harness-wide default model so the two can be
  // compared, and `off` keeps the mechanical phase only.
  const semanticMode = config.dream.semantic.mode
  const semanticConfig: SemanticConfig = {
    enabled: semanticMode !== 'off',
    batchSize: config.dream.semantic.batchSize,
    maxRows: config.dream.semantic.maxRows,
    maxMerges: config.dream.semantic.maxMerges,
    mergeThreshold: config.dream.semantic.mergeThreshold,
    maxLlmCalls: config.dream.llmMaxCalls,
    maxTokens: config.dream.llmMaxTokens,
    summaryMaxChars: config.dream.semantic.summaryMaxChars,
  }
  // `model: 'session'` follows `agentDefaultModel.currentSelection()`, resolved
  // per call by `createLlmGenerator`; the same configuration resolves the route
  // reported in the run stats. A model that is not configured degrades to
  // per-pair warnings, never a failed dream.
  const semanticExtraction =
    semanticMode === 'session' ? { ...config.extraction, model: 'session' } : config.extraction
  const semanticGenerator = createLlmGenerator(ctx, semanticExtraction)
  const semanticPhase =
    semanticMode !== 'off'
      ? async (signal: AbortSignal): Promise<SemanticStats> => {
          // Embedding stays lazy: no provider is built unless a dream really runs.
          const similarity = isEmbeddingConfigured(config) ? retrieval() : null
          const route = resolveExtractionRoute(ctx, semanticExtraction)
          return runSemantic(
            {
              db,
              generate: semanticGenerator,
              ...(route === undefined ? {} : { route }),
              embedder: similarity?.embedder ?? null,
              // The semantic phase refreshes every registered project; the
              // refresh costs no model call and is cancelled by the run signal.
              projectRefresher: async (signal?: AbortSignal) =>
                projectEnabled
                  ? await refreshProjectRoots(readProjectRoots(db), signal)
                  : { indexed: 0, errors: [] },
              now: nowMs,
              logger: dreamLogger,
            },
            semanticConfig,
            signal,
          )
        }
      : undefined
  const runDream = createDreamRunner({
    db,
    lockPath,
    tiers: config.tiers,
    dream: config.dream,
    now: nowMs,
    logger: dreamLogger,
    signal: stopController.signal,
    ...(semanticPhase === undefined ? {} : { semantic: semanticPhase }),
    // The L3 mirror is refreshed by the mechanical phase after the tier batch.
    // The signature is read at run time because the embedder is created lazily;
    // a missing embedder means every stored vector is accepted (null).
    ...(coldIndex === undefined
      ? {}
      : {
          coldIndex,
          coldSignature: (): string | null => {
            try {
              return retrieval().embedder?.signature ?? null
            } catch {
              return null
            }
          },
          coldLimit: coldConfig.maxEntries,
        }),
  })
  const activeDreamRuns = new Set<Promise<unknown>>()
  const runDreamLogged = async (trigger: Parameters<typeof runDream>[0]) => {
    const startedAt = Date.now()
    pluginLogger?.info('dream run start', { trigger })
    const task = (async (): Promise<DreamStats> => {
      try {
        const stats = await runDream(trigger)
        pluginLogger?.info('dream run done', {
          trigger,
          durationMs: Date.now() - startedAt,
          stats,
        })
        return stats
      } catch (error) {
        pluginLogger?.error('dream run failed', {
          trigger,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        })
        throw error
      }
    })()
    activeDreamRuns.add(task)
    try {
      return await task
    } finally {
      activeDreamRuns.delete(task)
    }
  }
  const waitForDreamRuns = async (): Promise<void> => {
    await Promise.allSettled([...activeDreamRuns])
  }
  const dreamTimer = deps.schedulerTimer ?? hostTimerOf(ctx)
  const dreamScheduler = createDreamScheduler({
    run: runDreamLogged,
    dailyAt: config.dream.dailyAt,
    idleMinutes: config.dream.idleMinutes,
    enabled: config.dream.enabled,
    ...(dreamTimer === undefined ? {} : { timer: dreamTimer }),
    now: nowMs,
    logger: dreamLogger,
  })
  if (config.dream.enabled && dreamTimer !== undefined) dreamScheduler.start()
  const runDreamNow = (): Promise<DreamStats | null> =>
    stopping ? Promise.resolve(null) : dreamScheduler.runNow()

  // Host Remote surface of the client UI (T16/T17): the `memory` namespace backs
  // the settings, memory browser, tier board, vault and dream pages. Structural
  // test contexts implement only the services a test uses and have no Cordis
  // service registry, so the service is mounted only where a real context can
  // register it. It is mounted after the scheduler exists so `dreamRun` always
  // reaches the live controller, and it receives the one vault session above so
  // the UI and automatic capture share the same unlocked runtime.
  const serviceHost = ctx as unknown as { reflect?: { provide?: unknown } }
  if (typeof serviceHost.reflect?.provide === 'function') {
    try {
      ctx.effect(() => {
        createMemoryRemote(ctx, {
          db,
          config,
          vaultStatus,
          vaultSession,
          vaultRuntime,
          scheduler: {
            runNow: () => runDreamNow(),
            isRunning: () => dreamScheduler.isRunning(),
          },
          ...(coldIndex === undefined ? {} : { coldIndex }),
          isStopping: () => stopping,
          onCallStart: startCall,
          onCallEnd: endCall,
        })
        // The service registration belongs to this plugin fiber; Cordis removes
        // it when the fiber unloads. The effect states (and owns) that lifetime.
        return () => {}
      }, 'dsh-memory-pro: memory remote')
    } catch {
      // A host that cannot mount the service (duplicate key, older registry)
      // must cost the settings page, not the tools, injection, extraction and
      // dream pipeline. The message is fixed and value-free.
      warnExtraction(
        ctx,
        'memory remote is unavailable: the host could not register the memory service; the memory tools keep working',
      )
    }
  }

  // Any agent step is activity: it postpones the idle trigger. This is a
  // waterfall listener, so it reports the activity and delegates the step.
  ctx.effect(
    () =>
      ctx.on(
        'agent/pre-step',
        (payload: unknown, next: () => Promise<PreStepDecision>) => {
          dreamScheduler.notifyActivity()
          return next()
        },
      ),
    'dsh-memory-pro: track dream-scheduler activity',
  )

  // `/memory` reports the store and `/memory dream` runs maintenance now. The
  // commands service is optional: a non-interactive host simply gets no command.
  const commands = commandServiceOf(ctx)
  if (commands !== undefined) {
    // A host may reject the registration (a duplicate `/memory`, a read-only
    // command registry). That must cost the command, not the plugin: tools,
    // injection, extraction and dream keep working with one value-free warning.
    try {
      ctx.effect(
        () =>
          commands.register({
          name: 'memory',
          description:
            'Show long-term memory statistics, run the dream maintenance task now with /memory dream, or refresh the project knowledge index with /memory project.',
          input: { hint: '[dream|project]' },
          async handler(invocation: CommandInvocation): Promise<CommandResult> {
            const raw =
              typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
            if (raw === '') return { kind: 'success', text: memorySummary(db) }
            if (raw === 'project') {
              if (!projectEnabled) {
                return {
                  kind: 'error',
                  text: 'project index is disabled: set project.enabled = true to index this repository',
                }
              }
              const cwd = agentCwdOf(invocation?.agent)
              if (cwd === undefined) {
                return {
                  kind: 'error',
                  text: 'project index needs an agent with a session cwd',
                }
              }
              const projectKey = registerAgentProject(invocation?.agent)
              if (projectKey === undefined) {
                return {
                  kind: 'error',
                  text: 'project index needs an agent with a session cwd',
                }
              }
              try {
                const refreshed = await refreshProjectRoot(cwd, undefined, true)
                if (refreshed.errors.length > 0) {
                  return {
                    kind: 'error',
                    text: `project index refresh failed: ${redactSecrets(refreshed.errors.join('; '))}`,
                  }
                }
                const stats = refreshed.stats
                if (stats === undefined) {
                  return { kind: 'error', text: 'project index refresh returned no report' }
                }
                return { kind: 'success', text: projectSummary(projectKey, stats) }
              } catch (error) {
                return {
                  kind: 'error',
                  text: `project index refresh failed: ${redactSecrets(
                    error instanceof Error ? error.message : String(error),
                  )}`,
                }
              }
            }
            if (raw === 'dream') {
              if (!config.dream.enabled) {
                return {
                  kind: 'error',
                  text: 'dream is disabled: set dream.enabled = true to run maintenance',
                }
              }
              const stats = await runDreamNow()
              if (stats === null) {
                return {
                  kind: 'error',
                  text: 'dream did not run: another run is in progress or the run failed; see the plugin log',
                }
              }
              return { kind: 'success', text: dreamSummary(stats, 'manual') }
            }
            return {
              kind: 'error',
              text: `unknown /memory argument "${raw}" (supported: dream, project)`,
            }
          },
        }),
        'dsh-memory-pro: /memory command',
      )
    } catch {
      warnExtraction(
        ctx,
        'the /memory command could not be registered; the memory tools and automatic memory keep working',
      )
    }
  }

  // Extraction (M3): collect the last exchange of a finished turn, debounce it
  // per session, redact secrets before the model sees the fragment, ask the
  // configured model for JSON candidates and run the admission/dedupe/write
  // pipeline. Every failure below degrades to one log line so a turn never
  // suffers.
  const activeExtractionFlushes = new Set<Promise<void>>()
  let stopExtractionQueue: () => Promise<void> = async () => {}
  let waitForExtractionFlushes: () => Promise<void> = async () => {}
  if (config.extraction.enabled) {
    const extraction = config.extraction
    const generate = createLlmGenerator(ctx, extraction)
    const extractor = createExtractor({ generate, config: extraction })
    // Capture needs both switches: `vault.enabled` turns the vault feature off,
    // `autoCapture` opts out of hooking extraction only. A capture against the
    // locked default runtime throws `locked`, which the pipeline turns into a
    // `[REDACTED:<pattern>]` marker (R16a/R16f).
    const captureEnabled = vaultEnabled && config.vault.autoCapture
    const realAutoCapture = captureEnabled
      ? createAutoCapture({
          db,
          runtime: vaultRuntime,
          allowLockedWrite: config.vault.writeWhileLocked !== false,
          logger: {
            warn(message: string) {
              warnExtraction(ctx, message)
            },
          },
        })
      : undefined
    const captureHookBase = captureEnabled
      ? (deps.autoCaptureHook ?? realAutoCapture)
      : undefined
    // v0.8.1 strict capture: heuristics keep redacting instead of vaulting.
    // Returning the same placeholder the redaction path would have produced
    // keeps the text identical and avoids counting a non-capture as degraded.
    const autoCaptureHook: AutoCaptureHook | undefined =
      captureHookBase === undefined || config.vault.capturePatterns === 'all'
        ? captureHookBase
        : {
            capture(secret) {
              if (!isExplicitSecretPattern(secret.pattern)) {
                return Promise.resolve(`${REDACTED_PREFIX}${secret.pattern}]`)
              }
              return captureHookBase.capture(secret)
            },
          }
    const similarityFor = (): SimilarityRuntime | null => {
      if (!isEmbeddingConfigured(config)) return null
      const shared = retrieval()
      return shared.embedder === null
        ? null
        : { embedder: shared.embedder, vectorIndex: shared.vectorIndex }
    }
    // A disabled vault is a deliberate configuration, not a failure, so it is
    // reported once per plugin instance (design §11.5.4 health note) instead of
    // on every turn that happens to quote a credential.
    let warnedVaultDisabled = false
    const flushTurn = async (payload: TurnPayload): Promise<void> => {
      if (stopping) return
      try {
        const unclaimed = filterUnclaimedTurns(db, payload)
        if (unclaimed === undefined) return
        payload = unclaimed
        // A locked capture cannot be deduplicated, so one turn may not flood the
        // vault (design §3.3). Extra hits keep the redaction marker.
        const lockedCaptureLimit = Math.max(
          0,
          Math.floor(config.vault.lockedCapturesPerTurn ?? 16),
        )
        let lockedCaptures = 0
        const turnCaptureHook: AutoCaptureHook | undefined =
          autoCaptureHook === undefined
            ? undefined
            : {
                capture(secret) {
                  if (!vaultRuntime.isUnlocked()) {
                    if (lockedCaptures >= lockedCaptureLimit) {
                      return Promise.resolve(`${REDACTED_PREFIX}${secret.pattern}]`)
                    }
                    lockedCaptures += 1
                  }
                  return autoCaptureHook.capture(secret)
                },
              }
        // Order is a hard constraint (design §8.1/§11.5): the extractor must
        // only ever receive the sanitized text.
        // Redact per message, not per blob: admission compares a candidate's quote against
        // the messages the model saw, and the model saw redacted text. Comparing against the
        // unredacted originals would reject every quote that happened to contain a secret —
        // or, worse, accept one the model could not have produced.
        const sanitizedMessages = await Promise.all(
          (payload.messages ?? []).map(async (message) => ({
            ...message,
            ...(await (async () => {
              const result = await replaceSecrets(
                message.text,
                scanSecrets(message.text),
                turnCaptureHook,
                JSON.stringify({ sessionId: payload.sessionId, messageId: message.id }),
              )
              if (result.degraded > 0) {
                const today = new Date().toDateString()
                if (captureDegraded.day !== today) {
                  captureDegraded.day = today
                  captureDegraded.count = 0
                }
                // `degraded` is the number of hits that fell back, not the
                // number of batches (v0.8.1 audit fix).
                captureDegraded.count += result.degraded
                captureDegraded.lastAt = Date.now()
              }
              return { text: result.text, degraded: result.degraded }
            })()),
          })),
        )
        const degradedTotal = sanitizedMessages.reduce(
          (sum, message) => sum + (typeof message.degraded === 'number' ? message.degraded : 0),
          0,
        )
        // No budget here: `payload.text` was already trimmed by the collector, so the
        // message set arriving here is the already-kept set.
        const rebuilt = buildExtractionUserText({
          turns: sanitizedMessages,
          maxChars: Number.POSITIVE_INFINITY,
        })
        // The message texts are already redacted, so the assembled fragment needs no second
        // pass — running one would find nothing and report `degraded: 0`, hiding a vault
        // fallback that actually happened.
        const sanitized = { text: rebuilt.text, degraded: degradedTotal }
        const admittedMessages = rebuilt.turns
        // A capture the caller asked for but did not get (no hook yet, or a
        // vault failure) is reported once per turn. Only the count travels: the
        // hook's error may quote the value it was handed.
        if (sanitized.degraded > 0) {
          if (captureEnabled) {
            warnExtraction(
              ctx,
              `memory vault capture degraded; ${sanitized.degraded} secret${
                sanitized.degraded === 1 ? '' : 's'
              } were redacted instead of vaulted`,
            )
          } else if (!vaultEnabled && !warnedVaultDisabled) {
            warnedVaultDisabled = true
            warnExtraction(
              ctx,
              'memory vault is disabled; detected secrets are redacted instead of vaulted',
            )
          }
        }
        // A turn is extracted once. Turn-stopping fires repeatedly within one turn and the
        // assistant tail grows each time, so without this the same user message is read again
        // under a longer message set and the same sentence becomes several rows.
        const turnKey = turnKeyOf(payload)
        if (turnKey !== undefined && hasExtractedTurn(db, turnKey)) {
          pluginLogger?.info('extraction turn skipped: already extracted', {
            sessionId: payload.sessionId,
          })
          return
        }
        const watermark =
          turnKey !== undefined ? watermarkOf(db, payload.sessionId) : undefined
        if (turnKey !== undefined && watermark === turnKey) {
          pluginLogger?.info('extraction turn skipped: watermark', { sessionId: payload.sessionId })
          return
        }

        const candidates = await extractor.extract({
          text: sanitized.text,
          sessionId: payload.sessionId,
          messageIds: payload.thresholdMessageIds ?? payload.messageIds,
        })
        await persistCandidates({
          db,
          ctx,
          payload,
          candidates,
          admittedMessages,
          extraction,
          similarity: similarityFor(),
          generate,
          writePolicy: config.write,
          writeSource: config.write.source,
          turnKey,
        })
        pluginLogger?.info('extraction turn persisted', {
          sessionId: payload.sessionId,
          messages: payload.messageIds.length,
          candidates: candidates.length,
        })
        if (payload.projectKey !== undefined) {
          try {
            refreshThreadDigest({
              db,
              projectKey: payload.projectKey,
              ...(payload.sessionId === undefined ? {} : { excludeSessionId: payload.sessionId }),
            })
          } catch (error) {
            pluginLogger?.warn('thread digest refresh failed', {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      } catch (error) {
        pluginLogger?.error('extraction failed', {
          sessionId: payload.sessionId,
          reason: error instanceof Error ? error.name : 'UnknownError',
        })
        try {
          recordAudit(db, {
            actor: 'extraction',
            action: 'extract-error',
            detail: {
              sessionId: payload.sessionId,
              reason: error instanceof Error ? error.name : 'UnknownError',
            },
          })
        } catch {
          // The failure is already logged; an audit write must not add a second one.
        }
        warnExtraction(ctx, 'memory extraction failed', error)
      }
    }
    const queue = createTurnQueue({
      debounceMs: extraction.debounceMs,
      stopTimeoutMs: Math.max(0, DRAIN_TIMEOUT_MS - 1_000),
      onStopTimeout: (result) => {
        warnExtraction(ctx, `extraction queue stop timed out; ${result.inFlight} delivery chain(s) still running`)
      },
      onFlush: (payload) => {
        const task = Promise.resolve().then(() => flushTurn(payload))
        activeExtractionFlushes.add(task)
        void task.finally(() => activeExtractionFlushes.delete(task)).catch(() => undefined)
        return task
      },
      onError: (error) => {
        warnExtraction(ctx, 'memory extraction delivery failed', error)
      },
    })
    waitForExtractionFlushes = async (): Promise<void> => {
      await Promise.allSettled([...activeExtractionFlushes])
    }
    stopExtractionQueue = async (): Promise<void> => {
      await queue.stop()
    }
    const collector = createTurnCollector({
      queue,
      enabled: true,
      minNewMessages: extraction.minNewMessages,
      // The extractor enforces the token budget; this only bounds the string
      // the collector assembles before it reaches the model. Four UTF-16 code
      // units per token is the Latin upper bound (CJK costs about one token per
      // character), and the extractor trims whatever is still over budget.
      maxChars: Math.max(1, extraction.maxInputTokens * 4),
      triggerWords: extraction.triggerWords,
      getMessages: readAgentMessages,
    })

    ctx.effect(
      () => ctx.on('agent/turn-stopping', collector.handleTurnStopping),
      'dsh-memory-pro: extract memories from finished turns',
    )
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

  registerMemoryRecallSkill(ctx, config)

  const customAccess = hasCustomAccess(config)
  const toolOptions = {
    dataDir,
    search: { search },
    // The includeVault export path asks the same approval service as the vault
    // tools; the resolver is read at call time so a late mount is noticed.
    approval: approvalService,
    providers: {
      embeddingConfigured: isEmbeddingConfigured(config),
      rerankConfigured: isRerankConfigured(config),
    },
    access: config.access,
    subagentIncludeUser: config.injection.subagentIncludeUser,
    writeProjectOnly: config.write.projectOnly,
    isStopping: () => stopping,
    onCallStart: startCall,
    onCallEnd: endCall,
    vault: vaultTools,
    // `memory_reindex` shares the one retrieval runtime: no second embedder is
    // ever constructed, and a missing provider degrades instead of failing.
    embedder: () => {
      if (!isEmbeddingConfigured(config)) return null
      try {
        return retrieval().embedder
      } catch {
        return null
      }
    },
  }
  // A default profile keeps the trusted desktop-root behavior. Explicit ACLs
  // and delegated subagents use the restricted tool set; authority always comes
  // from `exec.agent`, never from model arguments.
  const trustedTools = createMemoryTools(db, { ...toolOptions, access: undefined })
  const restrictedTools = createMemoryTools(db, toolOptions)
  const writeAllowedTools = createMemoryTools(db, {
    ...toolOptions,
    // Creating a row is governed by writeScopes. `allowUpdate` governs mutating
    // an existing row (including save+pin), not ordinary memory_save.
    access: { ...config.access, allowUpdate: true },
  })
  const restrictedByName = new Map(restrictedTools.map((tool) => [tool.name, tool]))
  const writeAllowedByName = new Map(writeAllowedTools.map((tool) => [tool.name, tool]))
  for (const trusted of trustedTools) {
    const restricted = restrictedByName.get(trusted.name)
    const writeAllowed = writeAllowedByName.get(trusted.name)
    ctx.tools.register({
      ...trusted,
      async execute(args: unknown, exec: unknown = {}): Promise<unknown> {
        const agent = (exec as { agent?: unknown } | null)?.agent
        const aclApplies = restricted !== undefined &&
          (customAccess || config.write.projectOnly || isSubagent(agent))
        const pin = args !== null && typeof args === 'object' && !Array.isArray(args) &&
          (args as Record<string, unknown>).pin === true
        const tool = aclApplies
          ? trusted.name === 'memory_save' && !pin && writeAllowed !== undefined
            ? writeAllowed
            : restricted
          : trusted
        let effectiveArgs = args
        if (trusted.name === 'memory_save' && config.write.source.trim() !== '') {
          const record = args !== null && typeof args === 'object' && !Array.isArray(args)
            ? args as Record<string, unknown>
            : {}
          // The configured writer source is server-owned; a model cannot forge it.
          effectiveArgs = { ...record, source: config.write.source.trim() }
        }
        return await tool.execute(effectiveArgs, exec as never)
      },
    })
  }

  // Registered last so Cordis disposes it before the listeners and services.
  // It stops every producer, drains all in-flight work, and only then releases
  // the vault/native handle and closes SQLite.
  let resourcesClosed = false
  const closeResources = async (): Promise<void> => {
    if (resourcesClosed) return
    resourcesClosed = true
    runtime = null
    try {
      if (deps.vaultRuntime === undefined) keyguardVault?.lock()
      else deps.vaultRuntime.lock()
    } catch {
      // Unloading must not fail because a lock implementation did.
    }
    if (coldIndex !== undefined) {
      await coldIndex.close().catch(() => undefined)
    }
    db.close()
  }
  ctx.effect(
    () => async () => {
      if (stopping) return
      stopping = true
      stopController.abort()
      projectStopController.abort()
      dreamScheduler.stop()
      const drain = Promise.allSettled([
        stopExtractionQueue(),
        waitForExtractionFlushes(),
        waitForDreamRuns(),
        waitForProjectRefreshes(),
        waitForCalls(),
      ])
      let timer: ReturnType<typeof setTimeout> | undefined
      const drained = await Promise.race([
        drain.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS)
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (!drained) {
        pluginLogger?.warn('plugin unload drain timed out; database close deferred until active work settles')
        void drain.finally(closeResources).catch(() => {
          warnExtraction(ctx, 'plugin unload database close failed')
        })
        return
      }
      await closeResources()
    },
    'dsh-memory-pro: drain background work and close memory database',
  )
}
