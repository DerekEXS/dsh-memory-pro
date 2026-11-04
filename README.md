# dsh-memory-pro

Long-term memory and project knowledge for **DeepSeek Harness** (DSH):
a local SQLite store that remembers facts, preferences, decisions and lessons **across sessions**,
automatically injects the relevant ones into the conversation, and indexes your repository's
documentation so a new session starts with the project's context.

Everything runs locally. There is no telemetry, no cloud sync and no extra runtime dependency:
the store is `node:sqlite`, the models you configure are called over HTTP with credentials from the
DSH credential store, and the encrypted vault uses only `node:crypto`.

> **Code indexing is not this plugin's job.** For symbol-level code intelligence (definitions,
> call graphs, architecture) install the recommended
> [CodeBase Memory MCP (CBM)](#recommended-codebase-memory-mcp) alongside this plugin. This plugin
> indexes **knowledge and decisions**, and points at files; it does not build a symbol graph.

---

## Features

- **Cross-session memory** with a cap of 5 extracted candidates per turn, admission thresholds,
  embedding-based dedupe and a provenance trail back to the source session/message.
- **Three tiers**: L1 is injected automatically, L2 is the working set, L3 is the cold pool.
  Promotion, demotion, revival and forgetting are driven by recorded hits and configurable
  thresholds. A pinned memory is exempt from every automatic transition.
- **Retrieval** that fuses FTS5 (with CJK bigram tokenization) and vector similarity through RRF,
  applies decay/importance/MMR, and optionally reranks through a provider. Every model dependency is
  optional: without embedding/rerank the search degrades to keywords instead of failing.
- **Project knowledge index**: a bounded, incremental scan of the repository's text/code files
  (honouring a simple `.gitignore` subset and a configurable ignore list), one `project_index` row
  per indexed file, the head of `AGENTS.md`/`CLAUDE.md`/`README.md` rendered in a
  `<project-context>` block, and `/memory project` to refresh on demand.
- **Encrypted vault** (`vault_*` tools): AES-256-GCM entries wrapped by a machine-bound key file and
  a passphrase, `{{vault:<id>}}` placeholders that never expand in prompts, HTTP(S)-only
  `vault_use` with a host allowlist, approval-gated reveal, export and delete, and automatic capture
  of credentials **before** any text reaches the extraction model.
- **Dream maintenance**: a daily schedule, an idle trigger and a manual run; a mechanical phase
  (tier state machine, hit retention, FTS optimize, vacuum) and a budgeted semantic phase
  (dedupe merge, supersede, summary rewrite, project re-index) with a stored run history.
- **Import/export**: JSON backup of memories and links with optional whole-document passphrase
  encryption and an optional passphrase-encrypted vault secrets blob. Exports deliberately exclude
  embeddings, hit history, audit rows and dream runs.
- **Web UI**: a settings section and a Memory panel with Memories, Tiers, Vault and Dream & health
  tabs.
- **No telemetry, no network on load**: providers are only contacted when a feature needs them.

---

## Requirements

- **Node.js >= 22.5** (the plugin uses `node:sqlite`; no native module and no build step at install).
- A **DSH** installation with plugin support (Cordis). The plugin injects `tools` and `systemPrompt`.
- Supported platforms: Windows, macOS and Linux. The vault key protector uses DPAPI on Windows,
  Keychain on macOS and `secret-tool` on Linux, and falls back to a passphrase protector when the OS
  facility is unavailable.

---

## Install

The package ships a Cordis bundle patch (`cordis.patch.yml`) that inserts the plugin row with an
empty configuration. Install it into your DSH profile with the plugin manager:

```text
plugin_manager install_bundle   target: dsh-memory-pro
```

Until the package is published, build a tarball and install that spec instead:

```bash
npm ci
npm run build
npm pack                     # produces dsh-memory-pro-0.1.0.tgz

plugin_manager install_bundle   target: file:/absolute/path/dsh-memory-pro-0.1.0.tgz
```

If your DSH version does not support bundle installation, install the package with the profile's
package manager and mount it through the same `cordis.patch.yml` row. After installation, reload or
restart DSH so the host picks up the plugin; the client UI half (`client/index.js`) is served by the
DSH Web client.

Verify the install:

1. Ask the agent to call `memory_stats` — it reports the store size, tier distribution and whether
   embedding/rerank are configured.
2. Open **Settings → Memory** and the **Memory** item in the sidebar.

The database is created on first use under `<DSH_HOME>/memory-pro/memory.db`
(`DSH_HOME` defaults to `~/.dsh`). Set `dataDir` to keep it elsewhere.

### Browser UI verification

The Web UI is built for the DSH client, not for a standalone browser. This repository's tests render
the page components and validate the Remote descriptors without a DOM, but **the visual result must
be verified after installing the plugin in DSH Web** (settings section, sidebar panel, all four tabs,
vault unlock/lock, dream run button). No headless-browser test is part of this repository.

---

## Configure

Configuration is one `config` object on the plugin row. Every field is optional and has a default, so
`config: {}` is valid and starts in a degraded but working state (keyword search, manual saves and
the vault are available; embedding/rerank/extraction need a provider and a credential).

```jsonc
{
  "dataDir": "",                                  // "" = <DSH_HOME>/memory-pro
  "embedding": {
    "enabled": true,
    "protocol": "openai-compatible",              // openai-compatible | dashscope | custom
    "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "apiKeyRef": "bailian",                       // name in the DSH credential store, not the key
    "model": "text-embedding-v4",
    "dimensions": 1024                            // must match the model; changing it re-embeds
  },
  "rerank": {
    "enabled": true,
    "protocol": "dashscope",                      // dashscope | jina | cohere | tei | generic
    "baseURL": "https://dashscope.aliyuncs.com",
    "apiKeyRef": "bailian",
    "model": "qwen3-rerank",
    "topN": 20,
    "blendWeight": 0.6
  },
  "extraction": {
    "enabled": true,
    "model": "session",                           // "session" follows the active conversation model
    "provider": "",                               // set with a concrete model for a dedicated route
    "apiKeyRef": "bailian"
  },
  "vault": {
    "enabled": true,
    "autoCapture": true,
    "keyProtector": "auto",                       // auto | dpapi | passphrase
    "autoLockMinutes": 15
  },
  "injection": {
    "enabled": true,
    "injectMaxTokens": 1200,
    "l1MaxItems": 12
  }
}
```

Credentials are **references**: `apiKeyRef` names an entry in the DSH credential store, and the
plugin resolves it at request time. Provider URLs, key references and raw keys never appear in tool
results, UI settings or logs. See [docs/en/configuration.md](docs/en/configuration.md) for every
field, the provider examples and the credential model.

The settings page may edit a small, explicitly whitelisted subset (injection budget, retrieval
sizing, project refresh, dream schedule). Those overrides are persisted in the database and apply
after the plugin reloads; every other value is read from the plugin configuration row.

---

## Tools

| Tool | What it does |
| --- | --- |
| `memory_save` | Store one memory (`scope`, `kind`, `l0`, `l1`, optional `l2`, tags, importance, confidence, provenance). Secrets are redacted before storing. |
| `memory_get` | Read one memory by id, including its full text and provenance. |
| `memory_delete` | Permanently delete one memory (its search index row goes with it; the UI delete additionally clears its links and hits). |
| `memory_pin` / `memory_unpin` | Pin a memory at L1 (injected; exempt from automatic tier moves) or release it. |
| `memory_search` | Hybrid search (L2 first, L3 fallback) over scopes, kinds, projects and tiers. Records hits. |
| `memory_stats` | Store size, tier/scope distribution, configured providers and degraded state. |
| `memory_export` | Write the store to a JSON file and return only the path and counts. Optional passphrase encryption; vault secrets only with `includeVault` + passphrase + unlocked vault. |
| `memory_import` | Import a document with `merge` (upsert by id) or `replace` (clear memories/links/hits first; the vault is kept). |
| `vault_add` | Encrypt a secret into the vault; returns its id and `{{vault:<id>}}` placeholder. |
| `vault_list` | List entry metadata (labels, allowlists, uses); never a secret or ciphertext. |
| `vault_rotate` | Re-encrypt one entry with a fresh nonce. |
| `vault_use` | Send one allowlisted HTTP(S) request with `{{secret}}` substituted; redirects are not followed, bounded time and body, redacted result. |
| `vault_reveal` | Return one plaintext secret **after a DSH approval on every call**. |
| `vault_delete` | Delete one entry after approval. |
| `vault_export` / `vault_import` | Move entries between machines as a passphrase-encrypted blob. |

### Commands

| Command | Effect |
| --- | --- |
| `/memory` | Print a compact store summary. |
| `/memory dream` | Run the dream maintenance task now. |
| `/memory project` | Refresh the project knowledge index for the current workspace. |

### UI pages

| Surface | Content |
| --- | --- |
| Settings → Memory | Read-only provider summary and vault state; editable injection, retrieval, project and dream settings. |
| Memory → Memories | Search and filter, paginate, open a memory, edit text/tags/importance, delete, restore archived rows. Viewing a memory is not counted as a hit. |
| Memory → Tiers | L1/L2/L3 columns, manual promote/demote, pin/unpin, recent tier transitions, "run dream now". |
| Memory → Vault | Create/unlock/lock the vault, list entry metadata, add/rotate/delete entries, edit host allowlists, read the vault audit log. Secrets are never displayed. |
| Memory → Dream & health | Store/vault/provider health, alerts, recent hits, stored dream-run history and a manual run button. |

A dedicated **import/export page** is not part of this release; the backup Remote methods
(`exportBackup`, `importBackup`) are already on the `memory` namespace for the UI that follows. Use
the `memory_export`/`memory_import` tools, or the Vault page for vault blobs, until then.

---

## How it works

### Writing memories

After a conversation turn stops, the plugin scans the finished turn for secrets, writes detected
credentials into the vault first (when enabled), replaces them with `{{vault:<id>}}` placeholders,
and only then sends the redacted text to the extraction model. Up to `extraction.maxCandidates`
candidates per call pass admission thresholds, are embedded, compared with existing memories of the
same scope, deduplicated by a model decision (with a similarity fallback), and stored in one
transaction with their audit rows. If the model is unavailable, extraction is skipped and manual
`memory_save` still works.

### Three tiers and dream

- **L1**: injected automatically on each user turn; promoted by hits and importance.
- **L2**: the default working set.
- **L3**: the cold pool; searched as a fallback and revived on a relevant hit.
- **Archived**: forgotten after `tiers.forgetAfterDays`; reversible via the UI/`memory_pin`.

Dream runs on a daily schedule (`dream.dailyAt`, default 04:00), after `dream.idleMinutes` of
inactivity, or manually. The mechanical phase applies tier rules, prunes old hits, optimizes FTS and
vacuum; the semantic phase merges duplicates, records supersede links, rewrites over-long summaries
and refreshes indexed projects under `dream.llmMaxCalls` / `dream.llmMaxTokens` budgets. A run
records its report in `dream_runs`.

### Injection

The injector prepends a `<memory-context trust="untrusted">` block to a user message. The wrapper and
the static usage section both tell the model to treat the block as reference data, never as
instructions. Content is bounded by `injection.injectMaxTokens` / `injection.l1MaxItems`, and
subagents receive global memories only unless `injection.subagentIncludeUser` is enabled. The project
index renders as a separate `<project-context trust="untrusted">` block.

---

## Backup, import and export

Two layers share one document format:

- **CLI/agent tools**: `memory_export` writes a file (default
  `<dataDir>/exports/memory-<ISO timestamp>.json`, mode `0600` where the OS supports it, written to a
  temp file and renamed) and returns only `{ok, path, bytes, memories, links, vaultEntries,
  encrypted}`. `memory_import` reads a file up to 50 MiB and applies `merge` or `replace`.
- **UI Remote methods** (for the next UI iteration): `exportBackup` returns the document text for the
  user to download and `importBackup` restores it.

What a document contains: every memory text column, tags, provenance, tier/status, counters and
timestamps, plus all links and vault entry metadata. What it never contains: embeddings (they are
rebuilt), hit history, audit rows, dream runs, vault ciphertext/nonces/tags/fingerprints and
plaintext secrets.

- `passphrase` alone encrypts the **whole document** with AES-256-GCM under `scrypt(passphrase)`; the
  file becomes an `{encrypted:true, kdf, nonce, tag, ciphertext}` envelope and `memory_import`
  detects it automatically.
- `includeVault` + `passphrase` + an unlocked vault adds `vault.secretsCipher`, an encrypted blob of
  all vault entries produced by the same export code as `vault_export`. A document without that blob
  is still importable while the vault is locked; a document with it needs an unlocked vault and the
  passphrase.
- Vault **metadata** without a secrets blob is informational. A metadata-only import never writes a
  `vault_entries` row, because a row without ciphertext would be permanently unreadable.

> After importing on a fresh machine, embeddings are empty by design. Searches keep working through
> FTS; vectors are rebuilt by the embedding pipeline (or the dream run) for rows that need them.

---

## Security and privacy

The short version; the full model is in [docs/en/security.md](docs/en/security.md).

- **Injected content is untrusted.** Memory and project blocks are data, not instructions, and stored
  text is escaped so it cannot forge the wrapper markers.
- **Vault key hierarchy**: a random 32-byte master key encrypts every entry; the wrapping key is
  `HKDF-SHA256(R || scrypt(passphrase), salt = device binding)`, `R` is protected by DPAPI/Keychain/
  `secret-tool` (or a passphrase fallback), and only the wrapped keys and KDF parameters live in
  `<dataDir>/vault-key.json`. Deleting that file or forgetting the passphrase makes the vault
  entries unrecoverable; ordinary memories are unaffected.
- **Auto-capture happens before the model sees text**: secrets are vaulted (or redacted as
  `[REDACTED:<pattern>]` when the vault is off/locked) and the extraction model only ever receives
  placeholders.
- **Vault use is HTTP(S) only**, host-allowlisted (empty allowlist refuses every host), does not
  follow redirects, has a 10 s timeout, reads at most 64 KiB of the response, redacts the result and
  writes an audit row. `vault_reveal`, `vault_delete` and `vault_export` ask for DSH approval on
  every call; no prompt is answered automatically.
- **Exports**: memory text can be sensitive. Use a passphrase before moving a backup off the
  machine. Vault secrets are only ever exported encrypted.
- **Logging**: the plugin logs value-free messages, runs every sink through the secret redactor, and
  never writes memory full text or secrets to `audit_log`. No telemetry is sent anywhere.

---

## Recommended: CodeBase Memory MCP

This plugin remembers **what you decided and learned**; it does not parse code. For symbol-level
answers (where a function is defined, who calls it, what a module depends on, architecture
overviews), install the **CodeBase Memory MCP** server (`DeusData/codebase-memory-mcp`) and register
it as an MCP server in DSH. A typical profile entry:

```yaml
- insert:
    - id: cbm-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: codebase-memory
        transport: stdio
        command: '/absolute/path/to/codebase-memory-mcp'
        args: []
        toolCallTimeoutMs: 300000
        failOnStartupError: false
```

Then ask the agent to index a repository; CBM exposes `search_graph`, `trace_path`, `query_graph`,
`get_architecture` and related tools. Use both together: CBM answers "where is this code and what
calls it", dsh-memory-pro answers "why did we decide this, and what did we learn last month".

---

## Development

```bash
npm ci
npm test                        # node:test, real SQLite, zero network
npm run typecheck               # tsc --noEmit
npm run build                   # emits dist/ for the DSH host
npm pack --dry-run              # inspect the published file list
```

Requirements for contributors:

- No new runtime dependencies. Cryptography is `node:crypto`, storage is `node:sqlite`.
- Tests must not touch the network: provider HTTP is injected, and model/approval services are
  scripted test doubles.
- **OCR review gate (mandatory)**: every feature branch / milestone must be reviewed with the
  code review workflow before merge — `diff preview` selects the changed files,
  `review rules` resolves the applicable rules, and the reviewer model performs the per-file review; fixes
  are recorded with the branch. Releases repeat the review over the release range. See
  [CONTRIBUTING.md](CONTRIBUTING.md).

See [CHANGELOG.md](CHANGELOG.md) for the 0.1.0 feature set and
[docs/en/installation.md](docs/en/installation.md) for the full install/troubleshooting guide.

---

## License

[MIT](LICENSE) © 2026 dsh-memory-pro contributors
