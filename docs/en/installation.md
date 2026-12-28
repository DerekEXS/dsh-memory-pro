# Installation

This guide installs `dsh-memory-pro` into a DeepSeek Harness (DSH) profile and verifies the host
tools, the slash commands, the Remote namespace and the Web UI.

## 1. Requirements

| Requirement | Notes |
| --- | --- |
| Node.js >= 22.5 | The plugin uses `node:sqlite` (bundled with Node, no native build). `node --version` must report 22.5 or newer. On Node 22.5 `node:sqlite` is still behind `--experimental-sqlite`, and that release has no built-in TypeScript type stripping (this repository's tests are `.ts`); CI runs 22.5 as a non-blocking probe (`continue-on-error`) and gates on Node 24. |
| DSH 0.4.0-rc.1 (or compatible 0.4.x) | Declared via `engines.dsh: ^0.4.0-rc.1`. The host must provide the `tools` and `systemPrompt` services. The UI half needs the DSH Web client. |
| A credential for each model provider | Stored in the DSH credential store; the plugin only holds the **reference** (`apiKeyRef`). |
| Optional: a provider endpoint | Without embedding/rerank/extraction configuration the plugin still stores and searches memories by keyword; auto-extraction stays off. |

There is **no postinstall script, no required native dependency and no network access during
installation**. The one optional dependency, `@lancedb/lancedb` (the cold-pool vector mirror), is
declared under `optionalDependencies`: it is never loaded unless `retrieval.cold.enabled` is on, and
an install that skips optional packages (`npm ci --omit=optional`) or runs on a platform without a
prebuilt N-API binary keeps working with the exact SQLite L3 scan. The default Linux and Windows CI
jobs install with `npm ci --omit=optional` for exactly that reason. A separate Node 24 job installs the
real optional package and verifies native persistence and retrieval after reopening the table;
Windows also has a dedicated Node 24 gate. Enabling the mirror is the only reason to install the
native stack (a plain `npm install`, or `npm install @lancedb/lancedb`).

Supported platforms: Windows, macOS, Linux.

## 2. Install the bundle

The package ships a Cordis bundle patch:

```yaml
# cordis.patch.yml (shipped in the package)
- insert:
    - id: dsh-memory-pro
      name: dsh-memory-pro
      config: {}
```

Install it with the DSH plugin manager — one command, global to the profile:

```text
plugin_manager install_bundle   target: https://github.com/DerekEXS/dsh-memory-pro/releases/download/v0.8.1/dsh-memory-pro-0.8.1.tgz
```

The npm package `dsh-memory-pro` is not published yet; until it is, the GitHub release tarball above is
the one-line install source.

### From a local tarball (offline build)

```bash
npm ci
npm pack                       # prepack validates; dsh-memory-pro-0.8.1.tgz
```

```text
plugin_manager install_bundle   target: file:/absolute/path/to/dsh-memory-pro-0.8.1.tgz
```

A `file:` spec installs the tarball into the active profile. Keep the path absolute and outside the
temporary directory you will delete afterwards.

### Mounting manually

If the DSH build predates bundle installation, install the package with the profile's package manager
(for example `npm install /absolute/path/to/dsh-memory-pro-0.8.1.tgz` inside the profile directory)
and add the same `insert` row to the profile's `cordis.patch.yml`. The plugin's `name` must resolve to
the installed package.

After installing, **reload or restart DSH**. The host registers the plugin's tools and Remote service
at load; the client entry is served by the Web client on the next page load.

## 3. Verify the install

1. **Tools**: ask the agent to call `memory_stats`. A fresh install answers with zero memories, a
   small database, and `embeddingConfigured` / `rerankConfigured` reflecting your configuration.
2. **Commands**: `/memory` prints the same summary; `/memory dream` runs maintenance; `/memory project`
   refreshes the current workspace index.
3. **Settings**: **Settings → Memory** shows the version, data directory, provider summary and vault
   state. Provider URLs, key references and secrets are intentionally absent.
4. **Memory panel**: the sidebar **Memory** item opens the tab shell: Memories, Tiers, Vault and
   Dream & health.
5. **Remote namespace**: the browser console can confirm the mounted service, but a UI page is the
   practical smoke test: the Memories tab lists rows from the database.

The Web UI has no automated browser test in this repository. After upgrading DSH or the plugin,
re-check the four tabs, vault unlock/lock and the dream run button manually.

## 4. Data directory

By default the store lives under `<DSH_HOME>/memory-pro`; `DSH_HOME` defaults to `~/.dsh`. Set
`dataDir` on the plugin row to use another directory (an absolute path, `~` expansion supported,
relative paths resolve against the process working directory).

| Path | Contents |
| --- | --- |
| `memory.db` | SQLite database: memories, FTS index, links, hits, vault entries (ciphertext only), audit log, dream runs, settings overrides. |
| `memory.db-wal`, `memory.db-shm` | SQLite WAL files while the database is open. Back them up together with `memory.db`. |
| `memory.lock` | Cross-process lock used by first-run vault initialization and dream runs. Safe to delete while no DSH process is running. |
| `vault-key.json` | Wrapped vault keys and KDF parameters. **Losing it makes the vault entries unrecoverable.** Back it up if you use the vault. |
| `exports/` | Default destination of `memory_export` documents. |
| `cold-index/` | Only when `retrieval.cold.enabled` is on: the local LanceDB mirror of the L3 pool. Safe to delete; the next dream run rebuilds it. |

The database is created on first use and migrated automatically; opening the plugin repeatedly is
safe.

## 5. First run and the vault

- The plugin loads with an **empty configuration** and works immediately for manual saves and keyword
  search.
- The vault starts **locked**. Open **Memory → Vault** and create it with a passphrase (first run), or
  unlock it with the passphrase you chose. On Windows the key is protected with DPAPI; on macOS and
  Linux `keyProtector: "auto"` uses the pure-Node passphrase protector, and Windows falls back to it
  when DPAPI is unavailable.
- The passphrase is **never recoverable**. If the key file is lost while vault entries exist, the UI
  refuses to create a new vault (which would make existing entries permanently undecryptable) and
  asks you to restore the key file. Ordinary memories are unaffected by this state.
- Importing a vault on another machine is done with `vault_export` → `vault_import` (or a full backup
  export with `includeVault`), never by copying `vault-key.json` alone.

See [configuration.md](configuration.md) for the provider examples and [security.md](security.md) for
the full threat model.

## 6. Upgrade

1. Install the new version into the profile (same command as the install).
2. Reload/restart DSH.
3. The schema migrates on the next open; a database written by a **newer** build is refused rather
   than downgraded.
4. Keep a backup before a major upgrade: `memory_export` with a passphrase, or copy `memory.db`
   (plus `-wal`/`-shm` while stopped) and `vault-key.json`.

## 7. Uninstall

Removing the plugin row stops the plugin but leaves data on disk. To remove everything:

1. Uninstall the bundle (or remove the plugin row and the package).
2. Stop DSH.
3. Delete `<DSH_HOME>/memory-pro` (or the configured `dataDir`). This permanently deletes the memory
   database **and** the vault key file.

## 8. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `node:sqlite` / `DatabaseSync` errors | Node.js is older than 22.5. Upgrade Node in the DSH runtime. |
| `memory_stats` reports `degraded: true` | Embedding and/or rerank are disabled, unconfigured, or their credential is missing. Search still works through FTS. |
| No memories appear automatically | Extraction is off (`extraction.enabled`), the model route is unset (`extraction.model: "session"` with no default model), the provider call failed, or the text did not pass admission thresholds. Check the store and the plugin log; manual `memory_save` still works. |
| `vault-locked` from vault tools | Unlock the vault in **Memory → Vault**. Auto-lock defaults to 15 idle minutes. |
| `approval-unavailable` from reveal/export/delete | The host has no approval service mounted, so the safe path is refused. Use the settings UI for user-driven export/delete, or mount the approval service. |
| `protector-failed` during vault initialization | The key protector failed transiently (for example a DPAPI/PowerShell helper timeout) or permanently. Initialization fails and writes no key file, so a transient failure never downgrades the vault to a passphrase-only file the user did not choose. Fix the environment and retry. |
| `VAULT key protection degraded` warning | DPAPI is unavailable (no PowerShell helper, no `ProtectedData` type), so the passphrase protector is used. The vault works but security is reduced to the passphrase plus the machine binding. |
| The panel does not appear | The client half was not loaded: reload DSH Web, confirm the package is installed in the profile, and check the browser console for a failed client contribution. |
| `SQLITE_BUSY` under heavy parallel use | The database enables WAL and a 5 s busy timeout. Retry; avoid running two DSH processes against the same `dataDir` if possible. |

## 9. Backups

- **Memories and links**: `memory_export` with a passphrase (the file stays under
  `<dataDir>/exports`; a `path` that escapes it is refused with `path-not-allowed`), or the backup
  section of the Vault tab (`exportBackup` / `importBackup`). `memory_import` reads only from that
  directory, under the same path guard.
- **Vault**: `vault_export` (approval-gated) with a passphrase, or `memory_export` with
  `includeVault` + passphrase while the vault is unlocked (the model-callable export asks for a DSH
  approval on every such call; the Vault tab's download button does not).
- **After importing on another machine**: vectors are not part of a backup. Keyword (FTS) search works
  immediately; run `memory_reindex` to recompute embeddings for active memories whose vector is
  missing **or was produced by a different embedding model/dimension** (default 100 per run, 500
  maximum; `degraded` with a `reason` when no provider is configured or its call fails).
- **Whole database**: copy `memory.db` (and WAL) and `vault-key.json` together while DSH is stopped.
  A file copy is not portable between machines for the vault: the key file is machine-bound. Use the
  encrypted export to move a vault.
