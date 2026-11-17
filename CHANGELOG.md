# Changelog

All notable changes to `dsh-memory-pro` are documented in this file.

The project follows [Semantic Versioning](https://semver.org/) and
[Conventional Commits](https://www.conventionalcommits.org/).

## 0.2.1 — 2026-11-17

### Fixed

- The Web memory browser keeps project index rows out of text searches. `listMemories` and
  `searchMemories` now exclude `project_index` unless the caller filters on that kind, matching what
  the agent's `memory_search` already did. The rows stay browsable by kind, and the project index
  block that uses them is unchanged.
- Project index rows no longer carry the auto-injected `project` role. The scanner writes one row
  per indexed file; giving those rows the project role meant every turn injected the file list into
  the project budget and pushed real project memories out of it. Index rows are now `broad`: still
  stored, still searchable, never auto-injected. A schema v8 migration moves the rows already
  affected; nothing is deleted.
- The scanner skips agent run artifacts by default (`.runs`, `.paperclip`). Those directories hold
  per-attempt machine transcripts such as `runtime-tools.json`, which were being indexed as project
  source and read back as tool output.

## 0.2.0 — 2026-11-08

### Added

- Two physical pools (`active`, `cold`) and four roles (`core`, `project`, `thread`, `broad`) on
  schema v7, with a one-time migration that keeps the legacy numeric tier read-only for one release.
- Automatic L2 project recall: project-role memories are ranked per turn against the user message
  under their own item/token budget, so cross-session project context no longer depends on the agent
  searching manually.
- Cross-session thread digests (`kind = thread_digest`, role `thread`) refreshed from recent project
  memories and injected only on a first turn, a continuation keyword or a project mention.
- Explicit cold-pool search through `memory_search({ pool: "cold" })`; cold is never searched or
  injected by default.
- Dream lifecycle now archives stale active memories into the cold pool by real use (`coldAfterDays`,
  default 90) instead of promoting numeric tiers.
- Profile write policy: `write.projectOnly` and `write.source` let a shared ACP worker add
  project-scoped memories while rejecting core/global writes.
- Extraction retries once with a stricter JSON instruction when the first response is not valid
  JSON, and now requests a larger output budget.

### Changed

- The Tier board is a read-only legacy view for the migration release and explains the pool/role
  mapping; promote/demote/pin actions are hidden.

## Unreleased

### Changed

- Development toolchain tracks DSH `0.2.2-rc.3` (was `0.2.1-rc.5`) so the plugin compiles against the
  release that actually runs it; the peer ranges stay broad and already accepted `rc.3`.

### Fixed

- The manifest test no longer pins an exact DSH version, so a host upgrade does not fail the suite for
  a version string that is still inside the peer range.

- The memory browser renders again: pages receive a plain Remote view instead of `ctx.remote`, so
  the Cordis guard no longer rejects `remote.memory` — the namespace this plugin mounts itself and
  therefore cannot declare in its static `inject` list.
- The memory tab bar clears its active underline: every tab declares an explicit bottom border
  color and only the selected tab overrides it.

### Added

- Settings → Memory edits the three model routes: embedding (protocol, endpoint, model, dimensions,
  timeout, credential reference), rerank (protocol, endpoint, model, topN, timeout, blend weight,
  credential reference) and extraction (provider, model, temperature, input budget, debounce and
  candidate caps). A per-provider "Save API key" row writes the key to the DSH credential store and
  never echoes it back; the plugin configuration only stores the reference name.

## 0.1.0 — 2026-11-05

First functional milestone: a complete local memory system for DeepSeek Harness (M0–M6 plus Web UI,
import/export and release preparation).

### Added

**Storage and retrieval (M0–M1)**

- SQLite store via `node:sqlite` with WAL, a 5 s busy timeout and schema migrations up to v6.
- `memory_save`, `memory_get`, `memory_delete`, `memory_pin`, `memory_unpin`, `memory_search`,
  `memory_stats`.
- FTS5 search with CJK bigram tokenization, vector search over stored embeddings, RRF fusion,
  decay/importance/MMR post-processing, optional provider rerank, and keyword-only degradation when a
  model provider is missing or failing.

**Injection (M2)**

- Automatic L1 memory block prepended to a user message inside
  `<memory-context trust="untrusted">`, with a token/item budget.
- A static usage section in the system prompt that marks memory and project blocks as reference data.
- Project-scope memories for registered workspaces, global-only memories for subagents by default.

**Extraction (M3)**

- Turn-stopping collection with a debounce queue; dedicated provider/model route or the active
  session model.
- Admission thresholds, embedding-based similarity, model-assisted dedupe with a similarity fallback,
  merge and supersede with provenance.
- Secret redaction before storage; credentials are moved to the vault first when it is enabled.

**Tiers and dream (M4)**

- L1/L2/L3 state machine with hit recording, promotion, demotion, revival and forgetting; pinned
  memories are exempt.
- Dream scheduler (daily, idle, manual) with a mechanical phase and a budgeted semantic phase
  (dedupe merge, supersede, summary rewrite, project re-index) and a stored run report.

**Project knowledge index (M5)**

- Bounded incremental scan of text/code files with a `.gitignore` subset and configurable ignore
  directories.
- `project_index` memories per file, a `<project-context trust="untrusted">` block, automatic
  background refresh and `/memory project`.

**Encrypted vault (M6)**

- AES-256-GCM entry encryption under a random master key; key wrapping by
  `HKDF-SHA256(R || scrypt(passphrase))` with machine binding, a DPAPI protector on Windows and a
  pure-Node passphrase protector on macOS/Linux (and whenever DPAPI is unavailable).
- `vault_add`, `vault_list`, `vault_rotate`, `vault_use`, `vault_reveal`, `vault_delete`,
  `vault_export`, `vault_import`.
- `{{vault:<id>}}` placeholders that never expand in prompts, HTTP(S)-only `vault_use` with a
  user-authoritative host allowlist, bounded request/response and redacted output.
- Per-call DSH approval for reveal, delete and export; audit rows for every vault action.
- Automatic credential capture before extraction, with redaction fallback when the vault is
  unavailable.

**Web UI**

- Settings section: read-only provider/vault summary plus a whitelisted editable subset.
- Memory panel with Memories, Tiers, Vault and Dream & health tabs.
- Remote namespace `memory` covering settings, memory browsing, tier board, vault maintenance and
  dream control.

**Import/export (T18)**

- `memory_export` writes the store to a JSON file under `<dataDir>/exports` (atomic temp+rename,
  `0600` where supported) and returns only the path, counts and truncation warnings. `path` is a file
  name relative to that directory: absolute paths, `~`, `..` escapes and symlinked/junction paths are
  refused with `path-not-allowed`, so a tool call can never overwrite `memory.db` or
  `vault-key.json`. A passphrase always encrypts the whole document — including a vault-secrets blob
  when `includeVault` is set — using scrypt + AES-256-GCM; an explicitly empty passphrase is
  rejected (`invalid-passphrase`) instead of silently exporting plaintext. An export that would
  exceed the 50 MiB import limit drops full text first, shortens summaries next and finally fails
  with `export-too-large`, so a written document is always importable.
- `memory_reindex` recomputes embeddings for active memories whose vector is missing or was produced
  by another embedding model/dimension (after an import, where vectors are deliberately absent, or
  after changing the embedding provider): default 100 per run, maximum 500, and a `degraded` result
  with a `reason` (`no-embedding-provider` / `embedding-failed`) instead of a failure.
- `memory_import` with `merge` (upsert by id, file wins, `updatedAt` keeps the newer value) and
  `replace` (clears memories, links and hits; the vault is preserved) strategies, strict document
  validation and a 50 MiB limit. `path` is a file name relative to `<dataDir>/exports` (the only
  directory `memory_export` writes): absolute paths, `~`, `..` escapes, Windows drive/UNC forms and
  symlinked/junction paths are refused with `path-not-allowed` before the file is read. Fields a
  newer build bounds (oversized `provenance`, vault metadata/labels/hosts) are repaired with a
  warning instead of rejecting an older backup.
- Export applies the same bounds as import to memories, links and vault metadata (`l0` 4000, `l1`
  100k, `l2` 1M, 64 tags, bounded provenance, labels at most 256 characters, normalized allowlists,
  16 KiB metadata); oversized values are truncated or dropped and reported in `warnings`, so an
  exported document always imports.
- The Vault tab backup section refuses a chosen file larger than 50 MiB before reading it, with
  localized copy.
- Optional passphrase-encrypted `vault.secretsCipher` blob (reusing `exportVault`) so vault entries can
  follow a backup to another machine; the model-callable `memory_export({includeVault:true})` asks for
  a DSH approval on every call (the user-driven `exportBackup` UI action stays prompt-free). Memory
  rows commit first and the vault blob is applied after them; a locked vault or wrong secrets
  passphrase yields a partial result with a `warnings` entry instead of discarding the memory import.
  The Vault tab exposes the same actions through the `exportBackup` / `importBackup` Remote methods.
- Embeddings, hit history, audit rows and dream runs are deliberately not exported. The import writes
  `search_text` and the store triggers keep FTS current without a full-table rebuild (a cheap drift
  probe repairs a pre-existing lost-posting index); `memory_reindex` restores vector search.

**Documentation and release**

- English README plus a complete Chinese translation, installation/configuration/security guides in
  both languages, this changelog, a contributing guide and a GitHub Actions CI workflow.
- MIT license.

### Security model

- Injected memory and project content is untrusted reference data; stored text is escaped so it
  cannot forge the wrapper markers.
- Vault entries are unreadable without both the machine-bound key file and the passphrase; losing
  either makes them unrecoverable, while ordinary memories are unaffected.
- Vault secrets are encrypted at rest, never logged, never returned by list/search tools, and only
  leave the plugin through `vault_reveal` (per-call approval) or an encrypted export/`vault_use`.
- `vault_use` is HTTP(S)-only, allowlist-bound, redirect-free, time- and size-bounded, and returns a
  redacted excerpt.
- No telemetry; no network request at load; provider credentials resolve from the DSH credential store
  at call time.

### Known limitations

- No automated browser/E2E test: the Web UI must be verified in DSH Web after installation.
- The Web UI ships without a dedicated import/export page (the Vault tab's backup section covers
  export/import) and without a project-management page.
- On Node 22.5 the `node:sqlite` module still needs `--experimental-sqlite`, and that release cannot
  run the `.ts` test suite without an external type-stripping step; CI treats 22.5 as a
  `continue-on-error` minimum-version probe and gates on Node 24.
- Symbol-level code intelligence is out of scope; pair the plugin with a codebase-memory MCP server.
- The optional LanceDB cold-pool vector index (M8) is wired but disabled by default
  (`retrieval.cold.enabled: false`). It requires the optional `@lancedb/lancedb` dependency; without
  it retrieval keeps using the exact SQLite L3 scan, and SQLite is authoritative in every case.
