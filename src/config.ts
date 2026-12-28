import z from '@deepseek-ai/schemastery'
import { DEFAULT_IGNORED_DIRECTORIES } from './project/scan.ts'

/** Embedding protocols accepted by the adapter and the settings page. */
export const EMBEDDING_PROTOCOLS = ['openai-compatible', 'dashscope', 'custom'] as const
/** Rerank protocols accepted by the adapter and the settings page. */
export const RERANK_PROTOCOLS = ['dashscope', 'jina', 'cohere', 'tei', 'generic'] as const
const VAULT_KEY_PROTECTORS = ['auto', 'dpapi', 'passphrase'] as const
const ACCESS_SCOPES = ['global', 'user', 'project'] as const

/**
 * Plugin configuration (design §13). Every field carries a default so a bare
 * `config: {}` row is valid; unimplemented milestones still expose their
 * documented defaults so upgrades do not change behaviour silently.
 */
export const Config = z.object({
  /** Memory database directory. Empty means `<DSH_HOME>/memory-pro`. */
  dataDir: z.string().default(''),

  /**
   * v0.2 write policy. ACP workers share the same DB but may only add project
   * memories; core/global writes stay a desktop/user action.
   */
  write: z
    .object({
      projectOnly: z.boolean().default(false),
      /** Writer source recorded on new rows (desktop/acp/wechat/...). */
      source: z.string().default(''),
    })
    .default({}),

  /**
   * Tool execution ACL. Omitting the whole block keeps the trusted desktop-root
   * defaults; an explicit block fails closed for every omitted `allow*` flag.
   * The actor policy narrows these capabilities for ACP workers and subagents,
   * and `write.projectOnly` remains the legacy project-only shorthand.
   */
  access: z
    .object({
      readScopes: z.array(z.union(ACCESS_SCOPES.map((scope) => z.const(scope)))).default([...ACCESS_SCOPES]),
      writeScopes: z.array(z.union(ACCESS_SCOPES.map((scope) => z.const(scope)))).default([...ACCESS_SCOPES]),
      allowDelete: z.boolean().default(false),
      allowUpdate: z.boolean().default(false),
      allowImport: z.boolean().default(false),
      allowExport: z.boolean().default(false),
    })
    .default({
      readScopes: [...ACCESS_SCOPES],
      writeScopes: [...ACCESS_SCOPES],
      allowDelete: true,
      allowUpdate: true,
      allowImport: true,
      allowExport: true,
    }),

  injection: z
    .object({
      enabled: z.boolean().default(true),
      /** Global token budget for the injected memory block. */
      injectMaxTokens: z.natural().default(1200),
      /**
       * Maximum number of L1 memories in the injected block. `0` disables L1
       * injection entirely, the same opt-out as `l1MaxTokens: 0`.
       */
      l1MaxItems: z.natural().default(12),
      /**
       * Token budget of the L1 memory block; also bounded by injectMaxTokens.
       * `0` disables L1 injection entirely.
       */
      l1MaxTokens: z.natural().default(1200),
      /** v0.2 total automatic budget (core + project + thread). */
      autoMaxTokens: z.natural().default(2400),
      /** Automatically promoted project-role memories per turn. */
      projectMaxItems: z.natural().default(4),
      /** Token budget of the project section. */
      projectMaxTokens: z.natural().default(1000),
      /** Minimum normalized relevance for a project memory. */
      projectMinScore: z.percent().default(0.35),
      /** Cross-session thread digest rows per turn. */
      threadMaxItems: z.natural().default(2),
      /** Token budget of the thread-index section. */
      threadMaxTokens: z.natural().default(400),
      /**
       * Exclude memories written by the current session from injection
       * (v0.8.1, design §6.1). The session's own turns already carry the
       * original text, so replaying a summary adds no information and can
       * restate the assistant's own proposal as if it were the user's.
       */
      excludeCurrentSession: z.boolean().default(true),
      /**
       * How much of a thread digest is rendered: `l1` shows its bullet points,
       * `l0` shows only the title line (pre-0.8.1 behaviour).
       */
      threadDetail: z.union(['l0', 'l1'].map((detail) => z.const(detail))).default('l1'),
      /**
       * v0.3.4 cross-scope recall: a second, stricter retrieval channel over
       * `global`/`user` operating knowledge plus the current project, so a
       * session in a project with no memories of its own still receives what is
       * known. Replaces the v0.3.3 rotation slot.
       */
      crossScopeEnabled: z.boolean().default(true),
      /** Cross-scope rows per turn. */
      crossScopeMaxItems: z.natural().default(2),
      /** Token budget of the cross-scope section. */
      crossScopeMaxTokens: z.natural().default(400),
      /** Minimum normalized relevance for a cross-scope row (stricter than project). */
      crossScopeMinScore: z.percent().default(0.55),
      /**
       * Skip automatic injection for messages that carry no question: greetings,
       * slash commands, bare acknowledgements and emoji-only turns. A memory
       * keyword in the message overrides the skip.
       */
      adaptiveGating: z.boolean().default(true),
      /**
       * Maximum number of automatically promoted (not pinned) L1 memories in
       * one block. Pinned memories are always injected; this cap keeps a
       * promoted set from crowding out identity/user-pinned entries.
       */
      promotedL1MaxItems: z.natural().default(4),
      /**
       * Minimum normalized query relevance for an automatically promoted L1
       * memory. Pinned memories ignore this threshold. `0` disables gating.
       */
      l1MinRelevance: z.percent().default(0.2),
      /** System-prompt section order. */
      order: z.natural().default(100),
      includeProjectMemories: z.boolean().default(true),
      includeProjectIndex: z.boolean().default(true),
      projectIndexMaxEntries: z.natural().default(50),
      /** Subagents receive global memories only unless this is enabled. */
      subagentIncludeUser: z.boolean().default(false),
      /**
       * Render decisions whose quote proves the owner said them as their own section.
       *
       * Off by default and deliberately so: `basis` is recorded from the write path, so its purity
       * depends on the speaker rule being right. Turning this on before that has been observed on
       * real traffic would give a misattributed row a packaging that makes it harder to question,
       * not easier.
       */
      decisions: z
        .object({
          enabled: z.boolean().default(false),
          /** Owner decisions rendered per turn. */
          maxItems: z.natural().default(3),
          /** Token budget of the decisions section. */
          maxTokens: z.natural().default(500),
          /**
           * Minimum normalized relevance for a decision. Reserved while the
           * authoritative decision channel is disabled; it must be implemented
           * and tested before `enabled` can be turned on.
           */
          minScore: z.percent().default(0.35),
        })
        .default({}),
    })
    .description('Automatic memory injection into the system prompt.')
    .default({}),

  tiers: z
    .object({      l1IdleDays: z.natural().default(7),
      l2IdleDays: z.natural().default(30),
      promoteHits: z.natural().default(3),
      promoteWindowDays: z.natural().default(30),
      l3ReviveWindowDays: z.natural().default(30),
      forgetAfterDays: z.natural().default(90),
      /** Normalized blended score below which a search is treated as unmatched. */
      l3FallbackThreshold: z.percent().default(0.35),
      hitDedupWindowMinutes: z.natural().default(30),
    })
    .description('Three-tier promotion, demotion and forgetting thresholds.')
    .default({}),

  embedding: z
    .object({
      enabled: z.boolean().default(true),
      protocol: z.union(EMBEDDING_PROTOCOLS.map((protocol) => z.const(protocol))).default('openai-compatible'),
      baseURL: z.string().default(''),
      apiKeyRef: z.string().default('bailian'),
      model: z.string().default(''),
      dimensions: z.natural().default(1024),
      batchSize: z.natural().default(16),
      timeoutMs: z.natural().default(20000),
      queryPrefix: z.string().default(''),
      passagePrefix: z.string().default(''),
    })
    .description('Embedding provider adapter (openai-compatible, dashscope or custom).')
    .default({}),

  rerank: z
    .object({
      enabled: z.boolean().default(true),
      protocol: z.union(RERANK_PROTOCOLS.map((protocol) => z.const(protocol))).default('dashscope'),
      baseURL: z.string().default(''),
      apiKeyRef: z.string().default('bailian'),
      model: z.string().default(''),
      topN: z.natural().default(20),
      timeoutMs: z.natural().default(5000),
      /** 0 = fusion score only, 1 = rerank score only. */
      blendWeight: z.percent().default(0.6),
    })
    .description('Rerank provider adapter and score blending.')
    .default({}),

  retrieval: z
    .object({
      /** Recency half-life in days for the retrieval score decay; 0 disables it. */
      decayHalfLifeDays: z.natural().default(30),
      /** 0 = ignore importance, 1 = importance alone decides the factor. */
      importanceWeight: z.percent().default(0.2),
      /** MMR relevance/diversity trade-off; 1 = relevance only, 0 = diversity only. */
      mmrLambda: z.percent().default(0.7),
      /** Absolute vector-cosine floor that counts as a relevant signal (R8 gate). */
      minVectorSimilarity: z.percent().default(0.2),
      /** Candidates requested from each pool before decay/MMR cut them down. */
      candidateLimit: z.natural().default(50),
      /** Results a search returns when the caller gives no limit. */
      topK: z.natural().default(20),
      /**
       * Optional L3 vector mirror (M8). SQLite stays authoritative; the mirror
       * only accelerates the cold pool and falls back to the brute-force scan
       * when it is missing, stale or disabled.
       */
      cold: z
        .object({
          /** Mirror the L3 pool at all; off by default. */
          enabled: z.boolean().default(false),
          /**
           * `auto` uses `@lancedb/lancedb` when it imports and then leaves the
           * mirror disabled otherwise (the SQLite L3 scan serves retrieval);
           * `lancedb` asks for it explicitly; `bruteforce` keeps the
           * dependency-free adapter only as a factory/health fallback — the
           * pipeline never serves it, because the L3 scan is already exact.
           */
          backend: z
            .union(['auto', 'lancedb', 'bruteforce'].map((backend) => z.const(backend)))
            .default('auto'),
          /** LanceDB table name of the mirror. */
          table: z.string().default('memories'),
          /**
           * Most L3 rows one dream sync mirrors. This is a real bound: a larger
           * L3 pool marks the mirror stale (the SQLite scan takes over) because
           * an incomplete mirror could lose a match. `0` disables the sync.
           * 20000 keeps a 1024-dimensional pool's decoded vectors around 80 MB
           * instead of the 200 MB the old 50000 default implied.
           */
          maxEntries: z.natural().default(20000),
        })
        .description('Optional LanceDB cold-pool vector mirror (off by default).')
        .default({}),
    })
    .description('Retrieval decay, MMR and candidate tuning.')
    .default({}),

  extraction: z
    .object({      enabled: z.boolean().default(true),
      /** "session" falls back to the current conversation model. */
      model: z.string().default('session'),
      provider: z.string().default(''),
      apiKeyRef: z.string().default('bailian'),
      temperature: z.number().min(0).max(2).default(0),
      maxInputTokens: z.natural().max(32000).default(6000),
      minNewMessages: z.natural().default(2),
      dedupThreshold: z.percent().default(0.7),
      /** Similar memories considered by the dedupe model per candidate. */
      dedupTopK: z.natural().default(3),
      /**
       * Admission thresholds a candidate must meet before it may be stored.
       * `minTextLength` counts the trimmed `l0` characters.
       */
      admission: z
        .object({
          /**
           * Minimum usefulness score in [0, 1]. Defaults to 0 because the
           * extractor's binary `keep` is the primary noise filter.
           */
          minImportance: z.percent().default(0),
          /** Minimum certainty score in [0, 1]. Defaults to 0 as above. */
          minConfidence: z.percent().default(0),
          /**
           * Minimum trimmed `l0` length. A readability floor, not a value
           * judgement: a short operating detail (a flag, a port, a host alias) is
           * exactly what the extractor is told to keep, so this only drops
           * fragments too short to be a statement at all.
           */
          minTextLength: z.natural().default(4),
        })
        .description('Admission thresholds applied to extracted candidates.')
        .default({}),
      /**
       * Literal phrases that force a turn's candidates to be kept even when the
       * extractor marked them `keep: false` (an explicit "remember this").
       *
       * Matching scans the current turn's **user** texts only (role = `user`;
       * an assistant's "remember this" never forces a write) and is a
       * case-insensitive substring test: both sides are lowercased and
       * `String.includes` decides, so there is no word-boundary or whole-word
       * rule, and an entry that is only whitespace is ignored. A hit sets
       * `keep: true` for the whole batch and raises importance to at least 0.7;
       * the admission thresholds (`minImportance`, `minConfidence`,
       * `minTextLength`) still apply.
       */
      triggerWords: z.array(z.string()).default([
        '记住',
        '记住这个',
        '记下来',
        '别忘了',
        '请记住',
        'remember',
        "don't forget",
        'note that',
        '覚えて',
        '忘れないで',
        '기억해',
        '잊지 마',
      ]),
      /**
       * Quiet period that merges the turn-stopping events of one session into a
       * single extraction call. `0` extracts immediately after each turn.
       */
      debounceMs: z.natural().default(3000),
      /** Hard cap on candidates one extraction response may produce. */
      maxCandidates: z.natural().default(5),
    })
    .description('Memory extraction model and deduplication thresholds.')
    .default({}),

  vault: z
    .object({
      enabled: z.boolean().default(true),
      /** Move detected credentials into the vault before extraction sees text. */
      autoCapture: z.boolean().default(true),
      /**
       * Allow new captures while the vault is locked (v0.8.1, design §3).
       * Requires a write key in `vault-key.json`; a pre-v0.8.1 key file gets one
       * at its next unlock. `false` restores redaction-only behaviour.
       */
      writeWhileLocked: z.boolean().default(true),
      /**
       * Which detections may enter the vault (v0.8.1, design §7). `strict`
       * vaults only explicit credential shapes and keeps the entropy heuristic
       * redaction-only; `all` restores the pre-0.8.1 behaviour.
       */
      capturePatterns: z.union(['strict', 'all'].map((mode) => z.const(mode))).default('strict'),
      /**
       * Most entries one extraction turn may capture while the vault is locked
       * (v0.8.1, design §3.3). A locked capture cannot be deduplicated, so an
       * unbounded turn could flood the vault; extra hits keep the redaction
       * marker instead. `0` disables locked capture for the turn.
       */
      lockedCapturesPerTurn: z.natural().default(16),
      /** Local command execution with a vault secret (v0.8.1, design §4). */
      exec: z
        .object({
          /** Off by default: handing a secret to a local program is a new trust surface. */
          enabled: z.boolean().default(false),
          defaultTimeoutMs: z.natural().default(30_000),
          maxTimeoutMs: z.natural().default(300_000),
          maxOutputBytes: z.natural().default(64 * 1024),
        })
        .default({}),
      /**
       * How the vault recovery key is wrapped. `auto` uses DPAPI on Windows and
       * the passphrase protector elsewhere (or when DPAPI is unavailable).
       */
      keyProtector: z
        .union(VAULT_KEY_PROTECTORS.map((protector) => z.const(protector)))
        .default('auto'),
      /**
       * Idle minutes before an unlocked vault locks itself; 0 disables it.
       * Sealing or opening a vault entry restarts the idle countdown.
       */
      autoLockMinutes: z.natural().default(15),
      /** Largest secret one vault entry accepts, in bytes. */
      maxEntryBytes: z.natural().default(65536),
      /** Network policy for model-callable vault_use requests. */
      use: z
        .object({
          allowPrivateNetworks: z.boolean().default(false),
          allowedCidrs: z.array(z.string()).default([]),
        })
        .default({}),
      /** Resource ceilings for untrusted vault import envelopes. */
      importLimits: z
        .object({
          maxBlobBytes: z.natural().default(16 * 1024 * 1024),
          maxEntries: z.natural().default(10_000),
          maxPlaintextBytes: z.natural().default(64 * 1024 * 1024),
          maxScryptN: z.natural().default(131_072),
          maxScryptR: z.natural().default(16),
          maxScryptP: z.natural().default(4),
        })
        .default({}),
    })
    .description('Encrypted secret vault.')
    .default({}),

  dream: z
    .object({
      enabled: z.boolean().default(true),
      /** Local HH:MM of the daily maintenance run. */
      dailyAt: z.string().default('04:00'),
      idleMinutes: z.natural().default(15),
      /** Days of real use before an active memory is archived to the cold pool. */
      coldAfterDays: z.natural().default(90),
      /** Days without real use after which a decaying core memory demotes. */
      coreDecayDays: z.natural().default(30),
      /** Days without real use after which a project role demotes to broad. */
      roleDecayDays: z.natural().default(30),
      hitRetentionDays: z.natural().default(180),
      /** Days between two VACUUM runs; 0 vacuums on every dream run. */
      vacuumEveryDays: z.natural().default(7),
      /**
       * Hard cap on model calls in one semantic phase (T12). Shared by dream
       * semantic work so the budget does not need a second pair of knobs.
       * `0` means unlimited.
       */
      llmMaxCalls: z.natural().default(20),
      /**
       * Approximate token budget of those calls, estimated from the prompt
       * texts; the semantic phase stops once it is reached. Shared as above.
       * `0` means unlimited.
       */
      llmMaxTokens: z.natural().default(60000),
      /** Semantic (LLM) maintenance layered after the mechanical phase. */
      semantic: z
        .object({
          /**
           * Which route the semantic phase uses. `extraction` follows the
           * extraction configuration, `session` the harness default model,
           * and `off` keeps only the mechanical phase.
           */
          mode: z
            .union([z.const('extraction'), z.const('session'), z.const('off')])
            .default('extraction'),
          /** Active memories considered per merge batch. */
          batchSize: z.natural().default(10),
          /**
           * Hard cap on the active memories the dedupe job examines per run.
           * Pairing happens in memory over their stored vectors, so this bounds
           * both the read and the pairwise comparison of one dream run.
           */
          maxRows: z.natural().default(500),
          /** Consolidated pairs (merge + supersede) one run may apply. */
          maxMerges: z.natural().default(10),
          /** Cosine similarity at or above which a pair is offered to the model. */
          mergeThreshold: z.percent().default(0.9),
          /** Overview length above which a memory is rewritten by the model. */
          summaryMaxChars: z.natural().default(2000),
        })
        .description('Semantic dream phase: dedupe merge, supersede and summary rewrite.')
        .default({}),
    })
    .description('Scheduled and idle maintenance ("dream") runs.')
    .default({}),

  project: z
    .object({
      /** Master switch of the project knowledge index (T13). */
      enabled: z.boolean().default(true),
      /** Most project files one index refresh reads; the rest is truncated. */
      maxFiles: z.natural().default(500),
      /** Largest file accepted into the index; bigger files are skipped. */
      maxFileBytes: z.natural().default(524288),
      /** Honour the root `.gitignore` (a deliberately simple subset). */
      gitignore: z.boolean().default(true),
      /**
       * Directory names the scanner never descends into. The default is the
       * cache/VCS set; build output (`dist`, `build`, `out`, `vendor`) is not
       * skipped unless a project adds it here or to its `.gitignore`.
       */
      ignoreDirs: z.array(z.string()).default([...DEFAULT_IGNORED_DIRECTORIES]),
      /** Token budget of the injected `<project-context>` block. */
      projectMaxTokens: z.natural().default(600),
      /** Minutes before the next automatic refresh of a registered root. */
      refreshMinutes: z.natural().default(30),
      /** Documentation files whose head is quoted in the injected block. */
      docNames: z.array(z.string()).default(['AGENTS.md', 'CLAUDE.md', 'README.md']),
    })
    .description('Project knowledge index: scan, incremental sync and injection block.')
    .default({}),
})

/** Fully resolved configuration handed to `apply`. */
export type PluginConfig = Schemastery.TypeT<typeof Config>
