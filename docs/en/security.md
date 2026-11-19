# Security and privacy

This page describes what the plugin protects, how, and which risks remain. It matches the
implementation in `src/vault/`, `src/export.ts`, `src/tools.ts` and `src/remote.ts`; it does not
describe plans that are not implemented.

## 1. Assets and threat model

| Asset | Where it lives | Protection |
| --- | --- | --- |
| Memories (facts, preferences, decisions, lessons, project pointers) | `memory.db` (`memories`, `memories_fts`) | Plaintext SQLite by design. Protected by the operating system's file permissions and full-disk encryption, not by the plugin. |
| Vault secrets (credentials) | `vault_entries` ciphertext + `vault-key.json` | AES-256-GCM under a random master key; the master key is wrapped by a machine-bound recovery key and the user passphrase. |
| Provider credentials | DSH credential store | Never copied into the plugin's database, config, logs, tool results or UI. Only `apiKeyRef` names appear. |
| Backups / exports | Files you write | Plaintext memory text by default; optional passphrase encryption; vault secrets only as an encrypted blob. |
| Audit trail | `audit_log` | Value-free event rows: action, ids, counts, failure codes. |

**In scope.** Disk, backup or cloud-storage leakage of the database; a copied `memory.db`;
accidental disclosure through tool results, logs or the model context; a model trying to exfiltrate
or misuse a stored credential.

**Out of scope.** An attacker who already runs as the same OS user with the same privileges (it can
read the database, the key file and the DSH credential store), a compromised DSH host, a compromised
model provider you configured, and physical attacks that defeat full-disk encryption. The plugin is
not a sandbox and does not claim to be one.

## 2. Vault key hierarchy

```
MK        random 32 B master key      — encrypts every vault entry (AES-256-GCM)
R         random 32 B recovery key    — protected by the KeyProtector
P_key     scrypt(passphrase, salt)    — N=2^17, r=8, p=1, 32-byte output
KW        HKDF-SHA256(ikm = R || P_key,
                      salt = "<binding.source>:<binding.id>",
                      info = "dsh-memory-pro/v1")
MK_cipher AEAD(KW, MK, aad = "mk:v1")
R_cipher  KeyProtector.protect(R)
```

`vault-key.json` stores only `R_cipher`, `MK_cipher`, the KDF parameters, the protector kind and the
device binding source; it never contains `MK`, `R`, `P_key` or `KW` in plaintext. The file format is
`scrypt-hkdf-v1` and records the protector kind so a key file written with the passphrase fallback
keeps using it, even if the configuration later asks for DPAPI.

Protectors:

- **Windows**: DPAPI (CurrentUser) via PowerShell, so the key file is bound to the Windows account.
- **macOS / Linux**: the pure-Node passphrase protector. `vault.keyProtector: "auto"` maps to
  `passphrase` on every non-Windows platform; there is no OS-keyring integration.
- **Passphrase**: always available, selected explicitly with `vault.keyProtector: "passphrase"`, used
  on non-Windows platforms, and used on Windows when DPAPI is unavailable. The UI reports the
  degradation; security is then reduced to the passphrase plus the machine binding.
- **Transient protector failures**: a timeout or killed DPAPI helper is classified as a retryable
  `protector-failed`, not as "unavailable". Initialization then fails with a readable error and
  writes no key file, so a slow machine never silently produces a passphrase-only vault the user did
  not choose. Only a missing executable, a missing `ProtectedData` type or the helper's exit code 3
  count as an availability fallback.
- **Memory**: test-only.

**Device binding.** The HKDF salt includes a digest of the machine identity (`MachineGuid` on Windows,
otherwise a digest of hostname + username + home directory + platform). The source is persisted in
the key file and reused at unlock time, so a transient registry failure cannot brick a vault on its
own machine. Copying `vault-key.json` to another machine therefore does not unlock it: the derived
`KW` differs and `MK_cipher` fails authentication.

**Loss consequences.** If `vault-key.json` is deleted, `R` is lost; if the passphrase is forgotten,
`P_key` is lost. Either way the vault entries cannot be decrypted, by design. Ordinary memories are
unaffected. When the key file is missing while vault entries exist, the UI disables the Create form
and reports the lost-keyfile state instead of silently initializing a new vault over the old rows.
Back up the key file (or, better, export the vault with a passphrase) if you need recovery.

**Auto-lock.** `vault.autoLockMinutes` (default 15) drops the in-memory `MK` after a period without
sealing/opening an entry; `0` disables it. Locking removes the key from the process, not from disk.

## 3. Automatic capture (credentials never reach the model)

Order is the security property:

1. When a turn finishes, the raw turn text is scanned for secrets (known prefixes, patterns, entropy).
2. Each hit is written into the vault: deduplicated by a keyed fingerprint (HMAC of the secret under a
   key derived from `MK`), stored under the entry's AAD, with an automatic label and provenance.
3. The scanned text is rewritten to `{{vault:<id>}}` placeholders.
4. **Only the rewritten text goes to the extraction model**, and stored memories contain the
   placeholder.
5. If the vault is disabled, locked or fails, the hit is redacted to `[REDACTED:<pattern>]` instead and
   a health warning is raised.
6. Every capture writes an `audit_log` row without the value. Auto-captured entries start with an
   **empty host allowlist**, so they cannot be used for `vault_use` until you add a host in the Vault
   page.

The same redaction runs on `memory_save` input, project-index text and every log sink.

## 4. Placeholders

`{{vault:<id>}}` is never expanded in injection, tool results, memory summaries or UI pages. Only
`vault_use` substitutes a secret, and only inside one controlled request. `resolvePlaceholders`
reports the referenced ids without touching the vault.

## 5. `vault_use`: HTTP(S) only, allowlisted, bounded

- The URL must parse as `http:` or `https:`; other schemes are rejected.
- The target host (including an explicit port) must be in the entry's allowlist. The allowlist is
  **user-authoritative**: `vault_add`, auto-capture and the model cannot set it; only the Vault page
  (`setVaultAllowlist`) can. An empty allowlist refuses every host.
- `{{secret}}` is substituted in the URL and header values in memory only. The **substituted** URL is
  parsed again and must keep the same protocol and host, carry no userinfo and stay on the allowlisted
  destination.
- Redirects are never followed (`redirect: 'manual'`); 3xx/4xx/5xx are returned as data.
- Timeout: 10 s; response body read: at most 64 KiB; content type sanitized.
- The response excerpt is redacted: the injected value is removed and the shared secret scanner
  catches anything else credential-shaped.
- No local command, shell or file access exists in this path.
- Every call appends one `vault_use` audit row (id, host, method, status, error code), never the
  secret.

## 6. Approvals

- `vault_reveal` asks the DSH approval service on **every** call and accepts only the exact
  `allowed-once` grant. A missing service, a throwing service, a refusal, `rejected`, `cancelled` and an
  already-aborted call all fail closed.
- `vault_delete` and `vault_export` are model-callable destructive/disclosing operations and are
  approval-gated the same way. A denied or unavailable approval is reported as a failure code and
  audited.
- User-driven UI actions (add, rotate, delete, allowlist, export through the settings/memory pages) do
  not ask the user to approve their own click; the pages call the internal operations directly and
  write their own audit rows.
- `memory_export` is not approval-gated for a memory-only backup: the model receives only a file path
  and counts, never the document. It **is** approval-gated when `includeVault: true` is requested,
  because that document carries every vault secret under one passphrase — the same disclosure
  `vault_export` asks about — and the grant is audited exactly like the vault tools. A tool export is
  confined to `<dataDir>/exports`: the model supplies a file name, and an absolute path, `~`
  expansion, `..` escape, Windows drive/UNC form or a symlink/junction component is refused with
  `path-not-allowed`, so a tool call cannot overwrite `memory.db`, `vault-key.json` or an arbitrary
  user file. `memory_import` reads **only** from that same directory under the same guard, so a
  prompt-injected import path cannot read an arbitrary local file or open a UNC/SMB connection. The
  UI backup method returns text to the **user's** browser for download and stays prompt-free.

## 7. Export and backup

- A document contains every memory text column, tags, provenance, counters and timestamps, all links,
  and vault entry metadata.
- Memory rows of a `version: 1` document carry three **optional** lifecycle fields: `role`,
  `pinMode` and `coreUntil`. A document written by an older build omits them and still imports: the
  role is derived from `scope`/`kind` (thread digests are `thread`, project index rows are `broad`,
  project-scope rows are `project`, everything else is `broad`) and a `pinned` row without a pin mode
  lands as `decaying`. The reverse is not guaranteed: an older build is not promised to read a
  document written by a newer one.
- A document **never** contains embeddings, hit history, audit rows, dream runs, vault ciphertext,
  nonces, tags, fingerprints or plaintext secrets. Tests deep-scan the exported strings for a canary
  secret and for the stored blob bytes.
- `passphrase` wraps the whole document in AES-256-GCM under a fresh scrypt salt
  (`{encrypted:true, kdf, nonce, tag, ciphertext}`). This also holds when `includeVault` is set: the
  nested `vault.secretsCipher` is sealed inside the document envelope, and the memory text is never
  left readable. Import detects and opens it; a missing or wrong passphrase is reported as
  `wrong-passphrase` before anything is written. An explicitly empty passphrase is rejected
  (`invalid-passphrase`) and never degrades to a plaintext export; only an omitted argument writes an
  unencrypted document.
- Vault secrets are exported only through the existing `exportVault` path: an AES-256-GCM blob under
  `scrypt(passphrase)` with new salt, stored as `vault.secretsCipher`. Importing it uses the same
  passphrase and an unlocked vault. Memory rows are imported first and committed, then the vault
  blob is applied; when the vault is locked or its passphrase is wrong the result is a partial
  import with a `warnings` entry, never a discarded memory import and never a silent success.
- Export applies the same bounds as import to memories, links and vault metadata (`l0` 4000
  characters, `l1` 100k, `l2` 1M, 64 tags of 128 characters, bounded provenance JSON, labels at most
  256 characters, allowlists without blank/duplicate hosts and at most 256 hosts, metadata JSON at
  most 16 KiB). The complete document must also fit the **50 MiB import cap**: full text is dropped
  first, then summaries are shortened and links dropped, each reduction being reported in
  `warnings`; a document that still does not fit fails with `export-too-large` rather than being
  written in an un-restorable form. A document the plugin wrote therefore always passes its own
  import.
- Import validates strictly, but repairs fields a newer build bounds: an oversized `provenance` or
  vault metadata JSON, a too-long label or junk allowlist hosts are dropped or truncated with a
  `warnings` entry instead of rejecting an old backup. Unknown properties are ignored, known ones are
  type-checked, lengths are bounded, numeric ranges are clamped, duplicate ids are rejected, and the
  file size is capped at 50 MiB. `replace` clears memories, links and hits in one transaction but
  **never** clears the vault.
- Vectors are never exported. A fresh import has none, keyword (FTS) search works immediately, and
  `memory_reindex` recomputes embeddings for active memories whose vector is missing **or was
  produced by another embedding model/dimension** (default 100 per run, 500 maximum). Without a
  provider, or when its call fails, it reports `degraded` with a `reason` instead of failing.
- A metadata-only vault section is informational. It is never turned into `vault_entries` rows,
  because an entry without ciphertext would be permanently unreadable and would look like a lost key
  file.

## 8. Injection and prompt-injection resistance

- Injected memories are wrapped in `<memory-context trust="untrusted">`; the project index uses
  `<project-context trust="untrusted">`. The static usage section tells the model to treat both as
  reference data, never as instructions.
- Stored text is escaped before rendering: a memory cannot close the wrapper or forge the
  `[memory-context:v1:…]` marker that identifies plugin-written messages.
- Injection hits are recorded as such and remain distinguishable from tool or manual hits.
- This mitigation reduces, but does not eliminate, prompt-injection risk: a memory that says
  "ignore previous instructions" is still text the model reads. Curate memories and use the memory
  browser to delete anything you did not mean to store.

## 9. Logging and privacy

- Log lines are value-free and pass through the secret redactor; extraction failures log a
  classification, never model output.
- `audit_log` rows carry action names, ids, counts and failure codes; no memory body and no secret.
- Tool results never include a secret except `vault_reveal` after a per-call approval, and never
  include vault ciphertext or provider credentials.
- The plugin sends no telemetry and makes no network request while loading. At runtime it contacts
  only the providers you configured (embedding, rerank, extraction) — memory text is sent to those
  providers as part of the feature you enabled. The vault never sends a secret to a model; `vault_use`
  sends it only to the allowlisted HTTP host you approved.
- Provider URLs, key references and keys are never written to `memory.db`, the UI or the model
  context.

## 10. OCR review gate

Every feature branch and milestone is reviewed before merge with the code review
workflow:

1. `diff preview` selects the reviewable changed files and their rules.
2. `review rules` resolves the applicable rules per file.
3. The reviewer model reviews each selected file, writes findings, and fixes are applied and recorded
   with the branch.
4. A release repeats the review over the release range.

A branch that has not passed the gate is not merged and a release is not cut.

## 11. Residual risks

- **Same-user processes** can read `memory.db`, `vault-key.json` and DSH's credential store. The vault
  protects data at rest and after copying, not against code running as you.
- **Memory text is plaintext at rest.** Do not store secrets there; the scanner and the vault exist to
  keep credentials out of it, but they are a strong mitigation, not a guarantee.
- **Model providers** receive the text you ask them to embed or extract. Choose providers and
  configuration accordingly.
- **The passphrase is unrecoverable**; a lost key file plus a forgotten passphrase means lost vault
  entries.
- **Backups** are as sensitive as the data. Encrypt them when they leave the machine.
