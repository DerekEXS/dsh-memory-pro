# dsh-memory-pro

[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek_Harness-DSH_plugin-4D6BFE?style=flat-square)](https://github.com/DerekEXS/dsh-memory-pro)
[![CI](https://github.com/DerekEXS/dsh-memory-pro/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/DerekEXS/dsh-memory-pro/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DerekEXS/dsh-memory-pro?style=flat-square)](https://github.com/DerekEXS/dsh-memory-pro/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)
[![Node >=22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)

**English** | [简体中文](README.zh-CN.md)

Long-term memory and project knowledge for **DeepSeek Harness** (DSH):
a local SQLite store that remembers facts, preferences, decisions and lessons **across sessions**,
automatically injects the relevant ones into the conversation, and indexes your repository's
documentation so a new session starts with the project's context.

Everything runs locally. There is no telemetry, no cloud sync and no required native dependency:
the store is `node:sqlite`, the models you configure are called over HTTP with credentials from the
DSH credential store, and the encrypted vault uses only `node:crypto`. LanceDB is an optional native
cold-pool mirror; installs that omit optional dependencies remain fully supported.

> **Code indexing is not this plugin's job.** For symbol-level code intelligence (definitions,
> call graphs, architecture) install the recommended
> [CodeBase Memory MCP (CBM)](#recommended-codebase-memory-mcp) alongside this plugin. This plugin
> indexes **knowledge and decisions**, and points at files; it does not build a symbol graph.

---

## Features

- **Cross-session memory** with a cap of 5 extracted candidates per turn, admission thresholds,
  embedding-based dedupe and a provenance trail back to the source session/message.
- **Actor ACL and mutation boundaries**: desktop root agents are trusted; ACP workers, subagents and
  `write.projectOnly` actors are restricted. Scope, project key, visibility, role, kind and evidence
  are checked server-side; model arguments cannot grant authority. No model actor may call
  `memory_import`; `memory_export` remains trusted-root/UI-only, and subagents default to
  project-only rather than inheriting the session's global/user scope.
- **Two-layer evidence model**: versioned `l0` summaries are automatically injected; `l1` detail is
  available through `memory_get` and detail views. Original `l2` evidence and its grounding quote
  remain immutable, searchable reference data. Important decisions carry paired
  `DEC-<uuid7>` / `EVD-<uuid7>` identifiers.
- **Roles decide visibility**: `core` (only from an explicit pin — injected every turn, `decaying` or
  `permanent`), `project` (injected by project key), `broad` (retrieved on demand and eligible for
  relevance-gated cross-scope injection) and `thread` (thread digests). Real use drives the transitions:
  hits promote a keyed `broad` memory to `project`,
  dream phase A0 demotes idle or expired pins, and writing never declares a memory constitution-level.
  The physical L1/L2/L3 tiers remain as injection-budget and cold-pool bookkeeping.
- **Retrieval** that fuses FTS5 (with CJK bigram tokenization) and vector similarity through RRF,
  applies decay/importance/MMR, and optionally reranks through a provider. Every model dependency is
  optional: without embedding/rerank the search degrades to keywords instead of failing.
- **Optional LanceDB cold mirror**: with `retrieval.cold.enabled` on and the optional
  `@lancedb/lancedb` package installed, the L3 pool gets a local vector mirror for approximate
  candidate lookup. SQLite stays authoritative: every candidate is re-checked against the search
  filter and scored by its exact stored cosine, so a stale, empty or missing mirror falls back to the
  exact L3 scan. Installs that skip optional dependencies (`npm ci --omit=optional`) are fully
  supported.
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
- **Web UI**: a settings section and a Memory panel with Memories, Roles, Vault and Dream & health
  tabs.
- **No telemetry, no network on load**: providers are only contacted when a feature needs them.

---

## Requirements

- **Node.js >= 22.5** (the plugin uses `node:sqlite`; no required native dependency and no build step
  at install). The optional `@lancedb/lancedb` cold mirror is the only native package.
- **DSH 0.4.0-rc.1** (declared via `engines.dsh: ^0.4.0-rc.1`) with plugin support (Cordis). The plugin injects `tools` and `systemPrompt`.
- Supported platforms: Windows, macOS and Linux. The vault key protector is DPAPI on Windows; on
  macOS and Linux (or when DPAPI is unavailable) `vault.keyProtector: "auto"` resolves to the
  pure-Node passphrase protector. Only the `dpapi`, `passphrase` and test-only `memory` protectors
  are implemented.

---

## Install

The package ships a Cordis bundle patch (`cordis.patch.yml`) that inserts the plugin row with an
empty configuration. Install it into your DSH profile with the plugin manager — one command, global to
the profile (every session gets the plugin after reload/restart):

```text
plugin_manager install_bundle   target: https://github.com/DerekEXS/dsh-memory-pro/releases/download/v0.8.1/dsh-memory-pro-0.8.1.tgz
```

The npm package `dsh-memory-pro` is not published yet; until it is, the GitHub release tarball above is
the one-line install source. For a local/offline build:

```bash
npm ci
npm pack                     # prepack validates and produces dsh-memory-pro-0.8.1.tgz

plugin_manager install_bundle   target: file:/absolute/path/dsh-memory-pro-0.8.1.tgz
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
  "write": {
    "projectOnly": false,                         // legacy extraction/manual-save shorthand
    "source": ""                                  // server-stamped writer source, e.g. acp
  },
  // Omit the whole access block for trusted desktop-root full access.
  // If present, omitted allow* flags are false; explicit true is shown below.
  "access": {
    "readScopes": ["global", "user", "project"],
    "writeScopes": ["global", "user", "project"],
    "allowDelete": true,                         // restricted actors still fail closed
    "allowUpdate": true,                         // restricted actors still fail closed
    "allowImport": true,                         // UI/internal-only restore; every model is refused
    "allowExport": true                          // whole-store backup remains root/UI-only
  },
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
    "l1MaxItems": 12,
    "subagentIncludeUser": false,
    "decisions": { "enabled": false }               // forced off in v0.8.0
  }
}
```

Credentials are **references**: `apiKeyRef` names an entry in the DSH credential store, and the
plugin resolves it at request time. Raw keys never appear in tool results, UI settings or logs; the
settings page edits endpoints, models and the *reference* names, and can write a key straight into
the credential store. See [docs/en/configuration.md](docs/en/configuration.md) for every field, the
provider examples and the credential model.

The settings page may edit a small, explicitly whitelisted subset: the three model routes
(embedding, rerank and extraction, including the credential reference), injection budget, retrieval
sizing, project refresh and dream schedule. Those overrides are persisted in the database and apply
after the plugin reloads; every other value is read from the plugin configuration row.

Desktop root agents keep trusted root access when `access` is omitted. ACP workers, subagents and
actors with `write.projectOnly: true` are restricted: reads/writes default to project-only and all
delete/update/import/export capabilities default to `false`. An explicit `access` block also defaults
every omitted `allow*` to `false`, including for a desktop root. Reads use `readScopes`, writes use
`writeScopes`, and an update's before and after states must both be in `writeScopes` and pass
row-level checks. Subagents default to project-only; they do not inherit the session's global/user
scope. `injection.subagentIncludeUser` may restore ACL-permitted non-project scopes (including
`user`); capability defaults and row-level checks still apply.

`memory_import` is UI/internal-only: every model actor, including a trusted desktop root, is refused
with `access-denied`. `memory_export` remains root/UI-only, so restricted model actors are refused
even if a capability flag is set. Capability refusals for both data tools use the same stable
`access-denied` code. `memory_stats` is authorized and reports only actor-visible rows; its restricted
path scans the full table and filters in JavaScript, a known performance headroom rather than an
implemented optimization. Whole-store `memory_reindex` is root/UI-only. No model actor can set or
promote `visibility: "global"`. The Owner UI remains a trusted user actor but cannot create/promote
`fact`/`event` to `decision`, change a machine kind, or bypass redaction/evidence immutability.

---

## Tools

| Tool | What it does |
| --- | --- |
| `memory_save` | Store one memory (`scope`, `kind`, `l0`, `l1`, optional `l2`, tags, importance, confidence, provenance). Secrets are redacted before storing. |
| `memory_get` | Read one memory by id. Returns `l0` and `l1` detail; by default omits `l2` and strips `grounding`, `speakerEvidence` and `evidenceHistory`. Pass `includeEvidence: true` for the full original evidence and grounding. |
| `memory_update` | Correct kind, scope/project key, importance, role or visibility without rewriting content or losing links/hit history. Content, pinned/machine-managed rows and creating/promoting `decision` are refused. Both before/after states must be writable; models cannot set `visibility: "global"`. |
| `memory_delete` | Permanently delete one memory and its hits/links in one audited transaction. Restricted actors need `access.allowDelete` and row-level access. |
| `memory_pin` / `memory_unpin` | Pin a memory at L1 (injected; exempt from automatic tier moves) or release it. A pin revives an archived memory, but project-scoped rows cannot be pinned — `memory_restore` is their way back. |
| `memory_restore` | Bring an archived memory back to active without pinning it; the retrieval role is derived from the project key, and project index/thread digest rows cannot be restored. |
| `memory_search` | Hybrid search (L2 first, L3 fallback) over scopes, kinds, projects and tiers. Records hits. Evidence data is limited to `evidenceId`, `decisionId`, `evidenceMatch` and a bounded `evidenceSnippet`, never full provenance/grounding/speaker evidence/evidence history; the closed output schema also omits `provenance`. Full text requires `memory_get({ includeEvidence: true })`. |
| `memory_stats` | Authorized store statistics: totals and tier/scope distribution include only rows visible to the actor, plus database size, configured providers and degraded state. Restricted actors use a full-table JavaScript filter (known performance headroom). |
| `memory_reindex` | Root/UI-only maintenance: re-embed active memories whose vector is missing or was produced by a different embedding model/dimension (for example after an import or an embedding-provider change). Restricted actors are denied. `limit` defaults to 100 and is capped at 500; without a provider, or when its call fails, it reports `degraded: true` with a `reason` instead of failing. |
| `memory_export` | Root/UI-only whole-store backup to a JSON file; restricted model actors are refused. Returns only the path and counts. A passphrase encrypts the whole document; vault secrets only with `includeVault` + passphrase + unlocked vault + a DSH approval on every call. |
| `memory_import` | UI/internal-only whole-store restore with `merge` (upsert by id, including visibility-only changes) or `replace` (clear memories/links/hits first; the vault is kept). Every model actor, including a trusted root, is refused with `access-denied`. The path is confined to `<dataDir>/exports`. |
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
| Settings → Memory | Editable embedding, rerank and extraction model routes (endpoint, model, credential reference, tuning) with per-provider "Save API key" rows, plus injection, retrieval, project and dream settings; vault state is shown read-only. |
| Memory → Memories | Search and filter, paginate, open a memory, edit text/tags/importance, delete, restore archived rows. Viewing a memory is not counted as a hit. |
| Memory → Roles | core/project/broad/thread columns with per-role counts, pin/unpin with a lifetime, recent role transitions, "run dream now". |
| Memory → Vault | Create/unlock/lock the vault, list entry metadata, add/rotate/delete entries, edit host allowlists, read the vault audit log, and use the backup section to download a backup document or import one (optional passphrase). Secrets are never displayed. |
| Memory → Dream & health | Store/vault/provider health, alerts, recent hits, stored dream-run history and a manual run button. |

There is no dedicated import/export page. The **backup section of the Vault tab** provides the two UI
actions (download a backup document, choose a file to import) on top of `exportBackup`/`importBackup`;
the root/UI-only `memory_export` and UI/internal-only `memory_import` data tools use files inside the
data directory.

---

## How it works

### Writing memories

After a conversation turn stops, the plugin scans the finished turn for secrets, writes detected
credentials into the vault first (when enabled), replaces them with `{{vault:<id>}}` placeholders,
and only then sends the redacted text to the extraction model. Up to `extraction.maxCandidates`
candidates per call pass admission thresholds, are embedded, compared with existing memories of the
same scope, deduplicated by a model decision (with a similarity fallback), and stored in one
transaction with their audit rows. A legitimate empty extraction claims every turn covered by the
merged batch and commits its watermark/audit atomically. If the model is unavailable, extraction is
skipped without claiming the turn and manual `memory_save` still works. On unload, background work
gets a bounded 5-second drain; a timeout warns and defers database close until active work settles.
Once stopping begins, every `memory_*`/`vault_*` tool and every Remote method refuses new work
(`memory/stopped` for Remote). Already-admitted tool and Remote calls share one activity counter
and stay in the drain; after a timeout, database close still waits for them. A delayed close
rejection is caught and logged without its failure value; end-to-end tests cover a stuck extraction
and `vaultUnlock`, the five-second unload return and delayed close.

### Access and mutation boundaries

Every model call is authorized from the host agent/session, not from model-supplied scope or project
arguments. Reads use `readScopes`; writes use `writeScopes`; an update's before and after states must
both be in `writeScopes` and pass row-level read/write checks. Project rows must match the current
project key, and restricted visibility rules still apply. Model writes are limited to `fact`,
`preference`, `event`, `lesson` and `pattern` with `project`/`broad` roles; decisions are
extraction-only, machine kinds and `core`/`thread` roles stay internal, and no model can set or promote
`visibility: "global"`. `memory_update` changes classification only, while pinned rows,
machine-managed rows and existing decisions are protected. The UI follows the same type boundary:
it cannot create/promote `fact` or `event` to `decision`, or set/change a machine kind.
Restricted actors have no delete/update/import/export capability by default. `memory_import` is
UI/internal-only and refuses every model actor, including trusted roots; `memory_export` and
whole-store `memory_reindex` remain root/UI-only. `memory_stats` reports only actor-visible rows,
using a known-unoptimized full-table JavaScript filter for restricted actors. Pin/unpin/restore
refusals roll back before their value-safe denial audit is written. Import/export capability
refusals consistently return `access-denied`; all refusals omit arguments, memory text and secrets.

### Evidence and summaries

Extraction records original evidence in `l2` plus a verbatim grounding quote in provenance. Each
important decision receives one stable `DEC-<uuid7>` summary id and one `EVD-<uuid7>` evidence id;
ordinary extracted memories may also carry an EVD id. Schema v18 indexes `l0 + l1 + l2 + tags` for
ordinary semantic memories, so original wording is searchable, while `project_index` rows retain
their file text but have no FTS posting. `memory_search` reports whether the summary or evidence
matched and returns only a short evidence snippet plus evidence identifiers, never the full
provenance object; the closed `SEARCH_OUTPUT` item schema likewise omits `provenance`. `memory_get`
supplies `l1` detail but by default omits `l2` and strips
`grounding`, `speakerEvidence` and `evidenceHistory`; `memory_get({ includeEvidence: true })` is the
explicit path to full evidence.

Automatic injection renders only `l0`; `l1` is reserved for `memory_get` and detail views. Original
evidence and decision/event identity are append-only; summary revisions are audited through
`summaryRevision`, `summaryOf`, `summaryModel`,
`summaryUpdatedAt` and `summaryPreviousHash`. The `memory-recall` Skill tells the agent to fetch
evidence before uncertain or irreversible actions and to treat it as reference data, not instruction.
The authoritative `injection.decisions` channel remains disabled in v0.8.0 even if configuration
asks to enable it.

### Roles, tiers and dream

- **core**: only an explicit pin creates it; injected every turn and exempt from idle decay, with a
  `decaying` (default) or `permanent` lifetime and an optional `untilDays` expiry.
- **project**: the working role for keyed writes; injected when the session cwd matches the key.
- **broad**: everything else; retrieved on demand, eligible for relevance-gated cross-scope
  automatic exposure, and promoted to `project` by real hits.
- **thread**: per-thread digests; machine-managed and never pinned.
- **Archived**: forgotten after `tiers.forgetAfterDays`; reversible through the UI Restore or `memory_restore`, and `memory_pin` revives an archived row it is allowed to pin.
- **L1/L2/L3** are no longer a user-facing hierarchy: they only describe the injection budget and the
  cold pool. Role changes come from pin/unpin, restore and dream phase A0.

Dream runs on a daily schedule (`dream.dailyAt`, default 04:00), after `dream.idleMinutes` of
inactivity, or manually. The mechanical phase applies tier rules, prunes old hits, optimizes FTS and
vacuum; the semantic phase merges duplicates, records supersede links, rewrites over-long summaries
and refreshes indexed projects under `dream.llmMaxCalls` / `dream.llmMaxTokens` budgets. A run
records its report in `dream_runs`.

### Injection

The injector prepends a `<memory-context trust="untrusted">` block to a user message. The wrapper and
the static usage section both tell the model to treat the block as reference data, never as
instructions. Only `l0` summaries are rendered; `l1` detail is available through `memory_get` and
detail views, never the original `l2` evidence. Content is bounded by `injection.injectMaxTokens` /
`injection.l1MaxItems`. Relevant `broad` rows may also appear through the capped, relevance-gated
cross-scope channel. ACLs apply to injection as well as tools, and subagents lose user scope unless
`injection.subagentIncludeUser` is enabled. The project index renders as a separate
`<project-context trust="untrusted">` block. The decision channel stays off in v0.8.0.

---

## Backup, import and export

Two layers share one document format:

- **Data tools**: root/UI-only `memory_export` writes a file under `<dataDir>/exports/` (default
  `<dataDir>/exports/memory-<ISO timestamp>.json`, mode `0600` where the OS supports it, written to a
  temp file and renamed) and returns only `{ok, path, bytes, memories, links, vaultEntries,
  encrypted, warnings}`, never the document. `path` is a file name relative to that directory: an
  absolute path, `~` expansion, `..` escape or a symlink/junction under the directory is refused with
  `path-not-allowed`, so one tool call can never overwrite `memory.db` or `vault-key.json`.
  UI/internal-only `memory_import` reads a file up to 50 MiB from that same directory and applies
  `merge` or `replace`; every model actor, including a trusted root, is refused with `access-denied`.
  The tool description itself states this UI/internal-only contract and the `access-denied` refusal,
  so models are not invited to a call that always fails.
  For the permitted non-model caller, an absolute path, `~`, `..` escape, Windows drive/UNC form or
  symlinked/junction path is refused with `path-not-allowed` before the file is read.
- **UI**: the backup section of the Vault tab returns the document text for download and restores a
  chosen file through `exportBackup`/`importBackup`. Import recursively redacts user-controlled
  strings while preserving JSON shape and only format-validated DEC/EVD ids, summary hashes and
  speaker labels. Session/message/turn ids and evidence prose are redacted like other untrusted
  strings. Existing `evidenceId`, `decisionId`, `grounding`, `evidenceHistory` and `l2` cannot be
  overwritten by import. In redacted `merge`, an incoming `l2` equal to `redactSecrets(existing.l2)`
  is only a redaction difference: the plugin keeps existing `l2`, recomputes `search_text` from it,
  and other fields may update; repeating that import is a no-op. Genuine `l2` conflicts roll back
  the whole import and report a count plus at most three ids, never evidence bodies or secrets.
  The same redaction-only equivalence applies leaf-wise to `grounding` and `evidenceHistory`: an
  incoming value equal to the leaf-wise redaction of the stored one keeps the stored original, while
  format-validated ids, summary hashes and speaker labels keep their structural exemption; genuine
  tampering is still rejected. A redacted restore reports the value-free warning
  `redaction rewrote metadata on N rows`, counting only rows whose persisted content redaction
  actually changed; a repeated no-op import reports no warning.

Redaction is irreversible: detected spans such as `sessionId`/message/turn ids become
`[REDACTED:<pattern>]` markers and the original values cannot be recovered from the store.
`project_index` rows are derived pointers, so the next project refresh rescans the repository and
rebuilds their path/hash/`l0`. Redacting `l0`/`l1` can change `search_text`, which clears the stored
vector; run `memory_reindex` afterwards to rebuild vector search. Machine rows (`project_index` /
`thread_digest`) carry `pinned` as a dream exemption, not a user pin: import always lands them with
`pin_mode` NULL regardless of the document, so a repeated merge is a no-op, while an ordinary legacy
`pinned` row without a mode still lands as `decaying`.

> **Accepted export risk in v0.8.0:** `memory_export` adds no approval prompt for a memory-only
> backup and does not force a passphrase. Omitting `passphrase` writes plaintext memory text.
> Whole-store export is root/UI-only; restricted model actors are refused rather than given a
> row-filtered backup. The existing `includeVault: true` disclosure still requires a passphrase, an
> unlocked vault and per-call DSH approval; vault secrets are never exported in plaintext.

What a document contains: every memory text column, tags, provenance, tier/status, counters and
timestamps, plus all links and vault entry metadata. What it never contains: embeddings, hit history,
audit rows, dream runs, vault ciphertext/nonces/tags/fingerprints and plaintext secrets.

- An export applies the **same bounds as an import** (`l0` 4000 characters, `l1` 100k, `l2` 1M, 64
  tags of 128 characters, bounded provenance JSON) to memories, links **and vault metadata** (labels
  at most 256 characters, allowlists without blank/duplicate hosts and at most 256 hosts of at most
  255 characters, metadata JSON at most 16 KiB). An oversized field is truncated or dropped and
  counted in `warnings`, so a document this plugin wrote can always be imported again. The complete
  document must also fit the 50 MiB import cap: the export drops full text (`l2`) first, then
  shortens `l1`/`l0` and finally links, reporting each reduction in `warnings`; if even that does not
  fit it fails with `export-too-large` instead of writing an un-restorable file.
- A document written by an older build is repaired instead of rejected: an oversized `provenance` or
  vault metadata JSON, a too-long label or junk allowlist hosts are dropped or truncated and reported
  in the import's `warnings`.
- `passphrase` always encrypts the **whole document** with AES-256-GCM under `scrypt(passphrase)`,
  including a nested `vault.secretsCipher`; the file becomes an
  `{encrypted:true, kdf, nonce, tag, ciphertext}` envelope and `memory_import` detects it
  automatically. The tool result's `encrypted` field reports exactly that. An explicitly empty passphrase
  is rejected (`invalid-passphrase`) and never silently degrades to plaintext; omitting the argument
  writes an unencrypted document, which is why the tool description warns that memory text can be
  sensitive.
- `includeVault` + `passphrase` + an unlocked vault adds `vault.secretsCipher`, an encrypted blob of
  all vault entries produced by the same export code as `vault_export`. The model-callable
  `memory_export` asks the DSH user for approval on every `includeVault: true` call, like
  `vault_export`; the Vault tab's own download button is a user action and stays prompt-free. A
  document without that blob is still importable while the vault is locked; a document with it
  imports its memory rows first and the secrets afterwards, so a wrong secrets passphrase or a locked
  vault produces a **partial result with a `warnings` entry** instead of discarding the memory
  import.
- Vault **metadata** without a secrets blob is informational. A metadata-only import never writes a
  `vault_entries` row, because a row without ciphertext would be permanently unreadable.

> Embeddings are **not** exported. After importing on a fresh machine, keyword (FTS) search works
> immediately; run `memory_reindex` to rebuild vector search for rows whose vector is missing **or was
> produced by another embedding model/dimension**. Each run embeds at most `limit` memories (default
> 100, maximum 500) and reports `degraded: true` with a `reason` (`no-embedding-provider` or
> `embedding-failed`) without changing anything when no provider is configured or its call fails.

---

## Security and privacy

The short version; the full model is in [docs/en/security.md](docs/en/security.md).

- **Injected content is untrusted.** Memory and project blocks are data, not instructions, and stored
  text is escaped so it cannot forge the wrapper markers. Automatic injection renders only `l0`;
  `l1` is available through `memory_get` and detail views, not injected. The recall Skill requires
  `memory_get({ includeEvidence: true })` before uncertain or irreversible actions.
- **Actor ACLs fail closed for restricted profiles.** Desktop roots are trusted when `access` is
  omitted; ACP workers, subagents and `write.projectOnly` actors are restricted to project-only
  reads/writes with delete/update/import/export off. An explicit `access` block defaults omitted
  `allow*` flags to false. Model authority comes from the host session; scope, project key,
  visibility and operation capability are checked on the server. Subagents default to project-only,
  not inherited global/user scope. `memory_import` is UI/internal-only and rejects every model;
  `memory_export` and reindex are root/UI-only, while stats reports only actor-visible rows through a
  known-unoptimized full-table JavaScript filter for restricted actors. No model can set/promote global
  visibility. The Owner UI cannot promote fact/event to decision, change machine kinds, or bypass
  redaction/immutable evidence rules.
- **Vault key hierarchy**: a random 32-byte master key encrypts every entry; the wrapping key is
  `HKDF-SHA256(R || scrypt(passphrase), salt = device binding)`, `R` is wrapped by DPAPI on Windows
  or by the pure-Node passphrase protector on macOS/Linux (and whenever DPAPI is unavailable), and
  only the wrapped keys and KDF parameters live in `<dataDir>/vault-key.json`. Deleting that file or
  forgetting the passphrase makes the vault entries unrecoverable; ordinary memories are unaffected.
- **Auto-capture happens before the model sees text**: secrets are vaulted (or redacted as
  `[REDACTED:<pattern>]` when the vault is off/locked) and the extraction model only ever receives
  placeholders.
- **Vault use is HTTP(S) only**, host-allowlisted (empty allowlist refuses every host), does not
  follow redirects, has a 10 s timeout with an independent DNS timeout race inside that budget,
  reads at most 64 KiB of the response, redacts the result and writes an audit row. Only globally
  routable unicast destinations are allowed by default; private networks/CIDRs require explicit user
  exceptions. `vault_reveal`, `vault_delete` and `vault_export` ask for DSH approval on every call;
  no prompt is answered automatically.
- **Exports**: memory text can be sensitive. A memory-only model export is not approval-gated and
  defaults to plaintext unless a passphrase is supplied; this is an accepted v0.8.0 risk. Whole-store
  export is root/UI-only, so restricted model actors are refused. Use a passphrase before moving a
  backup off the machine. Vault secrets are only ever exported encrypted and still require the
  existing approval.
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
npm run clean                   # cross-platform removal of dist/
npm run build                   # clean, then emit dist/ for the DSH host
node client/build-pages.mjs --check
npm pack --dry-run              # prepack runs typecheck, tests, build and client check
```

Requirements for contributors:

- No new required runtime dependencies. Cryptography is `node:crypto`, storage is `node:sqlite`, and
  LanceDB remains optional.
- Tests must not touch the network: provider HTTP is injected, and model/approval services are
  scripted test doubles.
- **Node 22.5 is a probe, not the gate**: 22.5 introduced `node:sqlite`, but it has no built-in
  TypeScript type stripping (the test suite is `.ts`) and `node:sqlite` still needs
  `--experimental-sqlite` there. CI therefore runs the 22.5 job with `continue-on-error: true` as a
  minimum-version probe and gates on Node 24. The declared runtime floor remains `>= 22.5` with
  `node:sqlite` enabled. A separate Windows Node 24 job gates Windows behavior, and a dedicated job
  installs the real LanceDB package and verifies native persistence across a restart.
- **Code review gate**: every feature branch / milestone is reviewed before merge; findings and
  fixes are recorded with the branch. Releases repeat the review over the release range. See
  [CONTRIBUTING.md](CONTRIBUTING.md).

See [CHANGELOG.md](CHANGELOG.md) for the 0.8.0 boundary-hardening changes and
[docs/en/installation.md](docs/en/installation.md) for the full install/troubleshooting guide.

---

## License

[MIT](LICENSE) © 2026 dsh-memory-pro contributors
