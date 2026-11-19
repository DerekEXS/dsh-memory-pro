# Configuration

`dsh-memory-pro` takes one configuration object on its plugin row. The schema is defined in
`src/config.ts` with Schemastery: every field is optional, has a default, and is validated at load.
`config: {}` is valid and starts a working, degraded store (keyword search, manual saves and the
vault; no automatic extraction until a model route and a provider are configured).

The Web settings page can persist a **whitelisted subset** of values as database overrides. They are
reported back immediately and applied on the next plugin reload; everything else is read from the
plugin configuration row, which stays authoritative.

```jsonc
{
  "plugins": {
    "dsh-memory-pro": {
      "dataDir": "",
      "injection": { "injectMaxTokens": 1200 },
      "embedding": { "model": "text-embedding-v4", "baseURL": "https://…/v1", "apiKeyRef": "bailian" }
    }
  }
}
```

The exact wrapper depends on your DSH profile format; only the object under the plugin's `config` key
matters.

## Top level

| Field | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `""` | Memory database directory. Empty means `<DSH_HOME>/memory-pro`; `~` expands; a relative path resolves against the process working directory. |

## `injection`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for automatic injection. `false` also suppresses the project block. |
| `injectMaxTokens` | `1200` | Token budget for the whole injected memory block. |
| `l1MaxItems` | `12` | Maximum L1 memories in the block; `0` disables L1 injection. |
| `l1MaxTokens` | `1200` | Token budget of the L1 part; `0` disables L1 injection. |
| `promotedL1MaxItems` | `4` | Maximum automatically promoted (not pinned) L1 rows per block. Pinned rows ignore this cap. |
| `l1MinRelevance` | `0.2` | Minimum normalized query relevance for a promoted L1 row; pinned rows bypass it. `0` disables gating. |
| `order` | `100` | Order of the static memory-usage system-prompt section. |
| `includeProjectMemories` | `true` | Include project-scoped memories for the current workspace. |
| `includeProjectIndex` | `true` | Include the `<project-context>` block. |
| `projectIndexMaxEntries` | `50` | Maximum indexed files listed in the project block. |
| `subagentIncludeUser` | `false` | Subagents receive global memories only unless this is enabled. |

## `tiers`

| Field | Default | Meaning |
| --- | --- | --- |
| `l1IdleDays` | `7` | Idle days before an unpinned L1 memory is demoted. |
| `l2IdleDays` | `30` | Idle days before an unpinned L2 memory is demoted. |
| `promoteHits` | `3` | Hits inside the promote window needed for promotion. |
| `promoteWindowDays` | `30` | Window used to count those hits. |
| `l3ReviveWindowDays` | `30` | Window in which an L3 hit counts as a relevant revival signal. |
| `forgetAfterDays` | `90` | Days before a cold memory is archived/forgotten. |
| `l3FallbackThreshold` | `0.35` | L2 relevance cut: the minimum normalized pre-decay blended score for an L2 result to count as a relevant match. When no L2 result reaches it the search falls back to L3. It does **not** gate L3 — cold results are judged by the absolute signal (R8/R10: the absolute vector-cosine floor `retrieval.minVectorSimilarity` plus keyword evidence), because a normalized score would always make the best L3 candidate look relevant. |
| `hitDedupWindowMinutes` | `30` | Same-kind hits for one memory inside this window count once. |

These values remain the legacy numeric-tier view kept for the migration release; retrieval roles are
decided by the behavior-driven lifecycle described under [Pin lifetime and role
lifecycle](#pin-lifetime-and-role-lifecycle).

## Pin lifetime and role lifecycle

`core` is never derived from a write: it exists only after an explicit pin, and the pin carries its
own lifetime.

| Tool call | Effect |
| --- | --- |
| `memory_save({ …, pin: true })` | Saves and pins in one transaction. Only `global` and `user` scopes are accepted; `project` scope, `project_index` and `thread_digest` rows are refused. |
| `memory_pin({ id, mode?, untilDays? })` | Pins an existing memory and makes it injectable (`role='core'`, `pool='active'`, `status='active'`), reviving a cold or archived row. `mode` defaults to `decaying`; `untilDays` sets an explicit expiry. |
| `memory_unpin({ id })` | Releases the pin and restores the retrieval role: `project` when the row has a project key, `broad` otherwise. `project_index` rows cannot be unpinned. |
| `memory_restore({ id })` | Brings an archived memory back to `active` without pinning it. The retrieval role is derived from the project key (`project` when present, `broad` otherwise); `project_index` and `thread_digest` rows cannot be restored. |

The pin state is stored on the memory row:

| Field | Values | Meaning |
| --- | --- | --- |
| `pin_mode` | `permanent` \| `decaying` \| `NULL` | `permanent` is never demoted; `decaying` (the default) demotes after `dream.coreDecayDays` without real use; `NULL` means the row is not pinned. |
| `core_until` | epoch milliseconds \| `NULL` | Explicit expiry set by `untilDays`; it overrides the inactivity rule. |
| `role` | `core` only with a pin | A core memory is injected every turn within the `injection.l1MaxTokens` budget. |

`permanent` exempts a pin from idle decay only: an explicit `core_until` still wins, so
`permanent + untilDays` demotes on that date while `permanent` without `untilDays` never demotes. Pinning
also stamps `last_used_at` with the pin time, so a `decaying` pin restarts its `dream.coreDecayDays`
window instead of inheriting the row's older clock.

All other role changes are behavior-driven, applied by dream phase A0 from real use only (tool and
manual hits; injections never count):

- a `broad` memory that has a project key and reaches `tiers.promoteHits` hits inside
  `tiers.promoteWindowDays` becomes `project`;
- a `project` memory unused for `dream.roleDecayDays` becomes `broad`;
- a decaying or expired `core` pin becomes `project` when the row has a project key and `broad`
  otherwise, and the pin is released;
- a `broad` memory unused for `dream.coldAfterDays` is archived to the cold pool;
- `permanent` pins, `project_index` rows and `thread_digest` rows are exempt.

## `embedding`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Attempt embedding when a provider is configured. |
| `protocol` | `openai-compatible` | `openai-compatible` \| `dashscope` \| `custom`. All three use `POST {baseURL}/embeddings` with the OpenAI request/response shape. |
| `baseURL` | `""` | Provider endpoint base, without a trailing slash. Required for a working embedding. |
| `apiKeyRef` | `bailian` | Name of the key in the DSH credential store. The key itself is never stored in this config. |
| `model` | `""` | Embedding model name. Required for a working embedding. |
| `dimensions` | `1024` | Expected vector size. It must match the model; every vector is stored with a `protocol\|model\|dimensions` signature. |
| `batchSize` | `16` | Texts per HTTP request; larger lists are chunked. |
| `timeoutMs` | `20000` | Per-request timeout. |
| `queryPrefix` | `""` | Optional prefix added to queries. |
| `passagePrefix` | `""` | Optional prefix added to stored documents. |

Examples:

```jsonc
// Alibaba DashScope, OpenAI-compatible mode
"embedding": {
  "enabled": true,
  "protocol": "dashscope",
  "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "apiKeyRef": "bailian",
  "model": "text-embedding-v4",
  "dimensions": 1024
}

// Any OpenAI-compatible endpoint (OpenAI, vLLM, LM Studio, Ollama's OpenAI API, …)
"embedding": {
  "enabled": true,
  "protocol": "openai-compatible",
  "baseURL": "http://127.0.0.1:1234/v1",
  "apiKeyRef": "local-lm-studio",
  "model": "text-embedding-model",
  "dimensions": 768
}

// A self-hosted endpoint exposing the same shape
"embedding": {
  "enabled": true,
  "protocol": "custom",
  "baseURL": "https://embeddings.example.internal/v1",
  "apiKeyRef": "embeddings",
  "model": "e5-large",
  "dimensions": 1024,
  "queryPrefix": "query: ",
  "passagePrefix": "passage: "
}
```

Degradation: missing `baseURL`, `model` or credential, a provider error, a timeout or a dimension
mismatch disables only the vector side of retrieval; FTS search keeps working and `memory_stats`
reports `degraded: true`.

## `rerank`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Attempt reranking when configured. |
| `protocol` | `dashscope` | `dashscope` \| `jina` \| `cohere` \| `tei` \| `generic`. |
| `baseURL` | `""` | Provider endpoint base, without a trailing slash. The adapter appends the protocol path. |
| `apiKeyRef` | `bailian` | Credential-store key name. A non-empty credential is required for every protocol, including a local TEI server (store any local token under this name). |
| `model` | `""` | Rerank model name. Required for every protocol except `tei`. |
| `topN` | `20` | Candidates requested from the provider and scored. |
| `timeoutMs` | `5000` | Per-request timeout. |
| `blendWeight` | `0.6` | `0` = fused score only, `1` = rerank score only. |

Protocol paths and examples:

| Protocol | Request path | Example `baseURL` / `model` |
| --- | --- | --- |
| `dashscope` | `/api/v1/services/rerank/text-rerank/text-rerank` | `https://dashscope.aliyuncs.com` / `qwen3-rerank` |
| `jina` | `/v1/rerank` | `https://api.jina.ai` / `jina-reranker-v2-base-multilingual` |
| `cohere` | `/v2/rerank` | `https://api.cohere.com` / `rerank-v3.5` |
| `tei` | `/rerank` | `http://127.0.0.1:8080` / model is not sent |
| `generic` | `/rerank` | `{query, documents, top_n}` request, `{results:[{index, score}]}` response |

```jsonc
"rerank": {
  "enabled": true,
  "protocol": "jina",
  "baseURL": "https://api.jina.ai",
  "apiKeyRef": "jina",
  "model": "jina-reranker-v2-base-multilingual",
  "topN": 20,
  "blendWeight": 0.6
}
```

A rerank failure or timeout keeps the fused ranking and is reported through the diagnostics of
`memory_search`; it never fails the search.

## `retrieval`

| Field | Default | Meaning |
| --- | --- | --- |
| `decayHalfLifeDays` | `30` | Recency half-life for the retrieval score; `0` disables decay. |
| `importanceWeight` | `0.2` | `0` ignores importance, `1` lets importance alone decide the factor. |
| `mmrLambda` | `0.7` | MMR relevance/diversity trade-off; `1` = relevance only. |
| `minVectorSimilarity` | `0.2` | Absolute cosine floor that counts as a relevant vector signal. |
| `candidateLimit` | `50` | Candidates requested from each pool before decay/MMR pruning. |
| `topK` | `20` | Results a search returns when the caller gives no limit. |

### `retrieval.cold`

The optional LanceDB mirror of the L3 pool. SQLite remains the only authority: the mirror stores
`{id, vector}` only, and every candidate id it returns is re-checked against the search's
scope/project/kind/status filter and scored by its **exact stored cosine** before it can answer. A
missing, empty, stale, mismatched or failing mirror therefore degrades to the exact SQLite L3 scan;
`memory_search` reports which path ran in `diagnostics.cold` (`lancedb`, `empty`, `fallback`,
`bruteforce`, `off`).

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Mirror the L3 pool at all. Off by default; nothing native is imported until this is on. |
| `backend` | `auto` | `auto` uses `@lancedb/lancedb` when it is installed and leaves the mirror off otherwise; `lancedb` asks explicitly (one value-free warning when the package is missing); `bruteforce` keeps only the dependency-free adapter for factory/health diagnostics — retrieval always uses the exact L3 scan, which is already a brute-force vector scan. |
| `table` | `memories` | LanceDB table name inside `<dataDir>/cold-index`. |
| `maxEntries` | `20000` | Most L3 rows one dream sync mirrors. This is a real bound: a larger L3 pool marks the mirror incomplete (`stale`) and the exact scan takes over. `0` disables the sync entirely. |

The native package is an optional dependency (`@lancedb/lancedb`, declared under
`optionalDependencies`). Installs that skip optional packages (`npm ci --omit=optional`) are fully
supported; install the package (a plain `npm install`, or `npm install @lancedb/lancedb`) only when
you want to enable the mirror. See [installation.md](installation.md) for the release gate that a
real native install must pass.

## `extraction`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Run automatic extraction after a finished turn. |
| `model` | `session` | `session` follows the DSH default model selection on every call. A concrete model name selects a dedicated route together with `provider`. |
| `provider` | `""` | Provider name for the dedicated route. Ignored when `model` is `session`. |
| `apiKeyRef` | `bailian` | Reserved for a dedicated provider adapter; the built-in route uses the DSH `llm` service and its credentials. |
| `temperature` | `0` | Sampling temperature (0–2). |
| `thinking` | `false` | Reserved for a dedicated adapter; the built-in `llm.stream` route has no thinking toggle. |
| `maxInputTokens` | `6000` | Input budget for one extraction call; capped at `32000`. |
| `minNewMessages` | `2` | Minimum new messages before a turn is eligible for extraction. |
| `dedupThreshold` | `0.7` | Cosine similarity above which an existing memory is a dedupe candidate. |
| `dedupTopK` | `3` | Similar memories offered to the dedupe decision per candidate. |
| `admission.minImportance` | `0` | Minimum extracted importance (0–1). Defaults to `0`: the extractor's binary `keep` is the primary noise filter, and this threshold stays available for tuning. |
| `admission.minConfidence` | `0` | Minimum extracted confidence (0–1). Defaults to `0` for the same reason. |
| `admission.minTextLength` | `8` | Minimum trimmed `l0` length; shorter fragments are noise. |
| `triggerWords` | `记住`, `记住这个`, `记下来`, `别忘了`, `请记住`, `remember`, `don't forget`, `note that`, `覚えて`, `忘れないで`, `기억해`, `잊지 마` | Literal phrases matched case-insensitively in the user turns of a finished turn. A match forces that turn's candidates to be kept even when the model says `keep: false`, with an importance floor of `0.7` and a `triggerWord` audit flag. |
| `debounceMs` | `3000` | Quiet period that merges the turn-stopping events of one session into one call; `0` extracts immediately. |
| `maxCandidates` | `5` | Hard cap on candidates one extraction response may produce. |

```jsonc
// Follow the conversation model (default)
"extraction": { "enabled": true, "model": "session" }

// Dedicated extraction route (the llm service must know the provider)
"extraction": {
  "enabled": true,
  "model": "deepseek-chat",
  "provider": "deepseek",
  "temperature": 0
}
```

The extractor returns a binary `keep` decision per candidate. `keep: false` is dropped before
embedding and dedupe; a missing `keep` is treated as `true` so older model output keeps working.

If the route is missing, a provider call fails or the response is malformed, extraction logs a
value-free warning and skips that turn. Nothing is stored and nothing throws; manual saves still work.

## `vault`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register the `vault_*` tools and the Vault page. |
| `autoCapture` | `true` | Move credentials detected in a finished turn into the vault **before** the extraction model sees the text. |
| `keyProtector` | `auto` | `auto` maps to DPAPI on Windows and to the passphrase protector elsewhere (or when DPAPI is unavailable). `dpapi` and `passphrase` force a protector for **new** key files; an existing key file keeps the protector recorded in it. |
| `autoLockMinutes` | `15` | Idle minutes before the in-memory master key is dropped; `0` disables auto-lock. Sealing or opening an entry restarts the countdown. |
| `maxEntryBytes` | `65536` | Largest secret one entry accepts. |
| `passphraseCacheHours` | `0` | Reserved. The unlocked master key is kept until the vault locks manually or by idle auto-lock; this release has no timed re-prompt cache, so the value currently has no extra effect. |
| `revealRequiresApproval` | `true` | Security invariant in this release: reveal requests approval on every call; setting `false` does not disable the prompt. |
| `useAllowlistRequired` | `true` | Security invariant in this release: `vault_use` always requires an allowlisted host; setting `false` does not bypass the allowlist. |

Passphrases are entered in the Vault page and used only for unlock/export/import; they are never
logged, returned or written to the database. The vault key file (`vault-key.json`) is written next to
the database and is machine-bound. See [security.md](security.md).

## `dream`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Automatic daily/idle maintenance plus manual runs. |
| `dailyAt` | `04:00` | Local `HH:MM` of the daily run. |
| `idleMinutes` | `15` | Idle minutes before an idle run; `0` disables the idle trigger. |
| `coldAfterDays` | `90` | Days without real use before an active memory is archived to the cold pool. |
| `coreDecayDays` | `30` | Days without real use before a `decaying` core memory is demoted (a `permanent` pin never is). |
| `roleDecayDays` | `30` | Days without real use before a `project` role demotes to `broad`. |
| `hitRetentionDays` | `180` | Hit rows older than this are pruned. |
| `vacuumEveryDays` | `7` | Days between VACUUM runs; `0` vacuums on every run. |
| `llmMaxCalls` | `20` | Hard cap on model calls in one semantic phase; `0` means unlimited. |
| `llmMaxTokens` | `60000` | Approximate token budget for those calls; `0` means unlimited. |
| `semantic.mode` | `extraction` | Which route the semantic phase uses: `extraction` follows the extraction route, `session` uses the harness default model, `off` keeps only the mechanical phase. |
| `semantic.batchSize` | `10` | Upper bound on the consolidation actions applied in one write transaction (merge/supersede plans are flushed at this size). It is not the number of memories examined per run — that is `semantic.maxRows`; the same value also chunks the summary-rewrite job. |
| `semantic.maxRows` | `500` | Active memories the dedupe job examines per run. |
| `semantic.maxMerges` | `10` | Consolidated pairs one run may apply. |
| `semantic.mergeThreshold` | `0.9` | Cosine similarity at or above which a pair is offered to the model. |
| `semantic.summaryMaxChars` | `2000` | Overview length above which a memory is rewritten. |

`semantic.mode: 'off'` stops only the model-driven phase; `dream.enabled: false` stops the whole
chain including cold-pool archiving and index refresh. `dream.semantic.enabled` from earlier releases
is no longer read: it only produces one deprecation warning, and the phase behaves according to
`semantic.mode` (default `extraction`).

A run that is already in progress is skipped (a database-level lock plus an in-memory flag), so a
scheduled run, an idle run and a manual click cannot overlap.

## `project`

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for the project knowledge index. |
| `maxFiles` | `500` | Most files one refresh reads; the rest is truncated and reported. |
| `maxFileBytes` | `524288` | Files larger than this are skipped. |
| `gitignore` | `true` | Honour the root `.gitignore`. The parser is deliberately a subset: blank lines, `#` comments, root-anchored `/` patterns, trailing-slash directory rules and `*` within one segment. Negation (`!`) and `**` are not supported and are ignored rather than misapplied. |
| `ignoreDirs` | `.git`, `node_modules`, `.next`, `.cache`, `coverage`, `__pycache__`, `.venv`, `tmp`, `temp` | Directory names never walked. Build output (`dist`, `build`, `out`, `vendor`) is **not** skipped by default; add it here or to `.gitignore`. |
| `projectMaxTokens` | `600` | Token budget of the injected `<project-context>` block. |
| `refreshMinutes` | `30` | Minimum minutes between automatic background refreshes of a registered root. |
| `docNames` | `AGENTS.md`, `CLAUDE.md`, `README.md` | Documentation files whose head is quoted in the injected block. |

The index stores one `project_index` memory per indexed file (path, headings, size/mtime), so the
retrieval side can find it and the injected block can point at real files. A project root is
registered from the agent's session working directory.

## Settings-page overrides

These dotted paths can be persisted from **Settings → Memory** and apply after a reload:

- `injection.enabled`, `injection.l1MaxItems`, `injection.l1MaxTokens`
- `retrieval.topK`, `retrieval.candidateLimit`, `retrieval.decayHalfLifeDays`
- `project.enabled`, `project.refreshMinutes`
- `dream.enabled`, `dream.idleMinutes`, `dream.dailyAt`, `dream.semantic.mode`,
  `dream.llmMaxCalls`, `dream.llmMaxTokens`
- `embedding.enabled`, `embedding.protocol`, `embedding.baseURL`, `embedding.model`,
  `embedding.dimensions`, `embedding.timeoutMs`, `embedding.apiKeyRef`
- `rerank.enabled`, `rerank.protocol`, `rerank.baseURL`, `rerank.model`, `rerank.topN`,
  `rerank.timeoutMs`, `rerank.blendWeight`, `rerank.apiKeyRef`
- `extraction.enabled`, `extraction.provider`, `extraction.model`, `extraction.temperature`,
  `extraction.maxInputTokens`, `extraction.minNewMessages`, `extraction.debounceMs`,
  `extraction.maxCandidates`

The three model sections also have a **Save API key** row: the key is written to the DSH credential
store under the configured `apiKeyRef` (or the row's default reference), and the page shows only the
reference name. It never reads a stored value back.

Any other field is read-only in the UI and must be changed in the plugin configuration row. The
credential values themselves are never displayed or persisted by the settings page; provider
endpoints, models and key *references* are configuration and can be edited there.

## Credentials and environment

- `apiKeyRef` names an entry in the DSH credential store (`ctx.get('credentials').get(ref)`); the
  value is resolved per request and only ever placed in the HTTP `Authorization` header. The plugin
  does not read provider keys from environment variables itself.
- `DSH_HOME` selects the default root for DSH data; the memory directory defaults to
  `<DSH_HOME>/memory-pro`. An explicit `dataDir` wins.
- No telemetry and no external configuration service: everything is local files plus the providers
  you configure.

## Permissions

- The plugin registers ordinary DSH tools. Whether the agent may call them is decided by the host's
  tool permissions; the plugin does not widen that policy.
- On top of tool permissions, `vault_reveal`, `vault_delete` and `vault_export` ask the DSH approval
  service on **every** call; a missing service, a refusal or a cancelled call fails closed. This is
  independent of the user's permission preset.
- `vault_use` additionally requires the target host in the entry's user-managed allowlist.
  Model-created and auto-captured entries start with an empty allowlist, which refuses every host.
- Settings/memory-page actions are user actions: they do not prompt for approval and are audited
  under `actor='ui'`.

## Validation and failure behavior

- Configuration is validated when the plugin loads; an unsupported enum value or a value outside a
  field's range is rejected rather than silently coerced.
- Provider problems never fail the plugin load: embedding, rerank and extraction are created lazily
  and degrade at call time, reporting through `memory_stats`, `memory_search` diagnostics and the
  health page.
- A database written by a newer schema version is refused instead of being migrated downwards.
