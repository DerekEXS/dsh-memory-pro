# Changelog

All notable changes to `dsh-memory-pro` are documented in this file.

The project follows [Semantic Versioning](https://semver.org/) and
[Conventional Commits](https://www.conventionalcommits.org/).

## 0.8.1 — 2026-12-28

### Compatibility

- **DSH 0.4.0-rc.1.** Updated `engines.dsh` to `^0.4.0-rc.1`, DSH peer and dev
  dependencies to `0.4.0-rc.1`, Cordis to `4.3.0`, and schemastery to `3.21.0`.
  Migrated the optional timer lookup to the `std:timer` service and the Client
  Remote service keys to `remote:memory` / `remote:credentials`.

### Added

- **Vault ready-write (locked capture).** A key file now carries an X25519 write
  public key whose private half is derived from the master key. While the vault is
  locked, `vault_add` and automatic capture can seal new entries under that public
  key (`seal_kind='write-key-v1'`); they cannot be decrypted, revealed, used,
  exported or deleted until an unlock. The key file upgrades in place at the first
  unlock of a pre-0.8.1 file. An HMAC binds the public key to the master key, so a
  replaced key is rejected as `corrupt-keyfile` instead of silently redirecting
  future writes.
- **`vault_exec`: local command execution with a secret.** The user grants, per
  entry, an exact program path and optional argument prefix; the model then runs
  that program with the secret injected through an environment variable, stdin or a
  short-lived 0600 file. No shell is used, `{{secret}}` is never substituted in
  argv, interpreters (shells, Node, Python, …) are refused even when granted,
  output is redacted and bounded, and every call is audited without the value.
  Disabled by default (`vault.exec.enabled`).
- **Pending authorization.** `vault_add` accepts a `proposedUse` object (hosts and
  programs) that is stored in `meta` only; `vault_list` reports `pending` for
  auto-captured entries with no grant. The Vault page shows the proposal, offers a
  one-click adopt, and edits host and program grants; no model tool can write a
  grant. `write-key-v1` rows show whether they are readable yet.
- **Visible capture degradation.** When a detected credential cannot be vaulted
  (locked without a write key, write failure), the next memory block carries one
  untrusted notice line instead of the warning staying only in the plugin log; the
  Vault status exposes the same counter.
- **`injection.excludeCurrentSession`** (default true): a memory written by the
  current session is not injected into that session. `origin=current-session`
  remains as the label when the exclusion is turned off.
- **`injection.threadDetail`** (default `l1`): thread digests render their overview
  bullets, not only the title line.
- **`vault.capturePatterns`** (default `strict`): only explicit credential shapes
  (`sk-…`, GitHub/AWS/Slack/Google tokens, JWTs, PEM keys, Bearer, URL userinfo)
  enter the vault; the entropy heuristic keeps redacting.

### Changed

- `vault_list` works while the vault is locked (metadata only) and reports
  `sealKind`, `commandAllowlist` and `pending`.
- Thread digests no longer include `event` rows or rows written by the current
  session, and prefer decision/lesson/preference/fact rows over a raw recency list.
- Schema v19 adds `seal_kind`, `epk` and `command_allowlist` to `vault_entries`.

### Fixed (2026-12-12 audit)

- **Locked writes survive a restart.** The write key block now carries a
  KeyProtector-wrapped 32-byte guard and `guard_mac = HMAC(guard, public || mac)`.
  Locked instances unwrap the guard through the OS protector and verify the MAC
  before trusting the public key; without that anchor a replaced key file could
  redirect future locked captures to an attacker's key. A passphrase-protected
  key file cannot unwrap the guard while locked and keeps reporting
  `vault-write-unavailable` until an unlock.
- `vault_rotate` opens `write-key-v1` entries through the seal-kind dispatch and
  re-seals them under the master key (`seal_kind='mk'`, `epk=NULL`).
- `vault_exec` refuses versioned interpreters and launch wrappers
  (`python3.11`, `nodejs`, `pwsh7`, `wsl.exe`, `env`, `timeout`, `xargs`, `sudo`,
  …), and serializes executions so one child holds a secret at a time.
- The capture-degradation counter adds the number of degraded hits (not the
  number of batches), resets daily, and clears on unlock so a re-lock cannot
  resurrect a stale warning.
- `vault_add` reports `vault-write-unavailable` when the key file has no usable
  write key, instead of the misleading `vault-locked`.
- A multi-sentence evidence span made only of questions is refused for
  `preference`/`decision` (multi-sentence boundary).
- Locked captures are capped per extraction turn
  (`vault.lockedCapturesPerTurn`, default 16); extra hits keep the redaction
  marker.

### Fixed (2026-12-13 re-audit)

- **A transient key-protector failure no longer disables locked writes for the
  process.** The memoized write-key load is cleared after a failed unwrap, so
  the next `vault_add` or automatic capture retries; a DPAPI timeout or a key
  file repaired by another process is recoverable. The permanently unavailable
  cases (passphrase-protected file, no guarded write block) stay
  `vault-write-unavailable`.
- **The locked capture seals before `BEGIN IMMEDIATE`.** Automatic capture
  warms the write key and seals the entry outside the SQLite write transaction;
  the first DPAPI helper call (up to several seconds) no longer holds the
  cross-process write lock through every other process's `busy_timeout`.
- **The Vault badge is honest on the first render.** `writeKeyAvailable()`
  falls back to a synchronous probe of the guarded key file while the
  asynchronous protector unwrap is still in flight; a failed unwrap is still
  reported as unavailable.
- **`vault_exec` also refuses `pythonw.exe`/`pyw` and `busybox`**, on top of the
  versioned interpreters and launch wrappers already blocked.
- **The proposal summary shows the argument prefix** that "adopt" will grant,
  not only the program name.
- Documented limitation (unchanged): a passphrase-protected vault cannot unwrap
  its guard while locked, so locked writes there work only in a process that
  was unlocked. DPAPI-protected vaults keep locked writes across restarts.

### Fixed

- Dream's summary job no longer plans `decision`/`event` rows: `applyMerge` refuses to
  rewrite them, so one such row threw inside the batch transaction and rolled back every
  summary, then retried the same rows on the next run.
- `memory_save` embeds the new memory before writing it, so a manually saved row is
  reachable by vector search. A missing or failing provider still stores the row
  unembedded rather than failing the save; `memory_reindex` remains the backfill path.
- A project pointer refresh writes `search_text = ''` instead of rebuilding it, keeping
  `project_index` rows out of the full-text source as schema v18 requires.
- The Remote guard wrapper keeps each method's identifier parameter list instead of
  collapsing it into `(...args)`. The Host Gateway reads the wire argument names out of
  the function source in SRC mode and rejects rest parameters, so every `memory/*`
  endpoint failed with `gateway/signature-invalid` and the Web memory pages showed only
  errors on DSH 44.7.0.

## 0.8.0 — 2026-11-28

### Added

- **Actor access control.** Model tools and injection now derive scope, project and capability policy
  from the live agent. Desktop roots are trusted; ACP workers, subagents and `write.projectOnly`
  actors are restricted, with import/export disabled by default. `memory_import` is UI/internal-only
  and refuses every model actor, including trusted roots; `memory_export` remains root/UI-only.
  Stats reports actor-visible rows; whole-store reindex is root/UI-only.
- **Two-layer evidence and summary model.** Original evidence (`l2`, grounding, session/message ids)
  is immutable and searchable but never automatically injected. Automatic injection renders only
  `l0`; `l1` detail is available through `memory_get` and detail views. Summaries can be revised with
  an audit trail. Important decisions receive one-to-one `DEC-<uuid7>` / `EVD-<uuid7>` identifiers.
- **Evidence-aware tools and UI.** `memory_get({ includeEvidence: true })` returns original evidence;
  `memory_search` returns `evidenceMatch`, a bounded `evidenceSnippet`, and available DEC/EVD ids.
  The Web UI can inspect evidence explicitly.
- **Vault network and import policy.** `vault.use` supports explicit private-network/CIDR exceptions,
  and `vault.importLimits` caps blob size, entry count, plaintext size and scrypt cost.
- **Windows and native LanceDB CI jobs.** Workflow coverage is configured; this entry does not claim
  that remote CI has run successfully.

### Changed

- Busy extraction sessions now merge later turns in arrival order instead of overwriting a single
  parked payload. `forceKeep` authorization is scoped to the message that requested it.
- Injection deduplication uses host message identity; a new message with the same text is a new turn.
- Decision injection remains forcibly disabled in v0.8.0, even when a persisted override asks for it.
- `captureAssistant` and unused Vault/config switches are removed; explicit “remember this” remains
  the supported path for assistant evidence.
- Builds clean `dist/` before compilation, and `prepack` runs typecheck, tests, build and client check.

### Fixed

- Cross-process turn claims now happen before memory writes inside the same `BEGIN IMMEDIATE`
  transaction, preventing duplicate batches.
- Empty extraction claims every turn covered by a merged batch and records its watermark/audit
  atomically; unload drains extraction, Dream and project refresh work for at most 5 seconds,
  warning and deferring SQLite close if work remains.
- Schema v18 removes `project_index` from FTS while preserving pointer rows and their `l2` bodies;
  semantic evidence remains searchable.
- MERGE re-embeds the final summary or clears the stale vector; visibility-only backup updates are
  no longer skipped.
- Model writes cannot create machine-managed kinds/roles, mutate pinned or machine rows, set
  `visibility: "global"`, or cross into decision/event history with new evidence. Update
  authorization checks both before and after states against `writeScopes` and row-level policy.
- UI writes redact secrets and preserve evidence identity across kind-family changes. The UI cannot
  create/promote `fact` or `event` to `decision`, or set/change machine-managed kinds.
- Vault auto-capture serializes duplicate checks and writes; `vault_use` rejects private/loopback/
  link-local destinations by default; imports reject oversized or expensive envelopes before work.
- Project scans use `open → fstat → bounded read`; project refresh deduplicates per root; Dream
  accounts for actual output and embedding budgets.
- Anonymous root/subagent injection caches are isolated by ACL identity; decision rendering never
  includes the original quote.
- UI evidence is immutable, MERGE preserves evidence history and summary revisions, FTS kind
  transitions remove stale postings, and explicit null `basis` clears imported authority.
- Merged extraction payloads claim every covered turn, mutation authorization runs inside the write
  transaction, and encrypted imports reject excessive scrypt cost before decryption.

### Security

- `memory_export` deliberately keeps its existing plaintext-by-default behavior and does not gain a
  new approval prompt. Whole-store export is root/UI-only, so restricted model actors are refused.

## 0.8.0 audit fixes — 2026-11-29

### Blocking ACL and import findings

- **B1:** whole-store export is root/UI-only; restricted model actors are refused rather than given
  a row-filtered backup, so inaccessible scopes and original evidence cannot leak into the document.
- **B2:** whole-store import is UI/internal-only; every model actor, including a trusted desktop
  root, is refused instead of being able to forge machine rows/authority, clear the store with
  `replace`, or overwrite original evidence. Whole-store export remains root/UI-only.
- **B3:** a desktop root with no `access` block keeps full access; subagents and
  `write.projectOnly: true` actors default to project-only reads/writes with
  delete/update/import/export off. Any explicit `access` block defaults omitted `allow*` flags to
  `false`, and duplicate or unknown scope entries cannot widen an actor into full access.

### Major findings

- **M1:** a legitimate empty extraction claims every turn covered by a merged batch, advances the
  watermark to the last user message and writes its audit observation in one transaction.
- **M2:** unload stops new work and gives extraction, Dream and project refresh work a shared
  5-second drain budget. A timeout emits a value-free warning and defers database close until active
  work settles instead of waiting forever or closing SQLite underneath a writer.
- **M3:** the Owner UI shares the mutation policy and cannot create or promote a row to `decision`,
  including from `fact`/`event`, or set/change a machine-managed kind. Cross-family changes clear
  authority, and legacy rows do not gain a fictitious evidence-backed summary revision.
- **M4:** model updates require both before and after states to be in `writeScopes` and pass the
  applicable row-level read/write checks. Pin/unpin/restore re-read and authorize the current row
  under `BEGIN IMMEDIATE`, including `writeScopes` and machine-row protection. No model actor can set
  or promote `visibility: "global"`.
- **M5:** duplicate scope entries are rejected or deduplicated fail-closed instead of bypassing ACL.
- **M6:** Vault network policy allows only globally routable unicast destinations by default,
  rejecting NAT64, CGNAT/tailnet, multicast, benchmarking and reserved ranges as well as
  loopback/private/link-local addresses. Private-network/CIDR exceptions require explicit user
  configuration.
- **M7:** search evidence data is limited to `evidenceId`, `decisionId`, `evidenceMatch` and a
  bounded `evidenceSnippet`, never full provenance/grounding/speaker evidence/evidence history.
  Default `memory_get` omits `l2` and strips `grounding`, `speakerEvidence` and `evidenceHistory`;
  `includeEvidence: true` is the explicit full-evidence path.

### Minor findings and documentation

- **m1:** `memory_stats` is authorized and reports only actor-visible rows; whole-store
  `memory_reindex` is root/UI-only and refuses restricted actors.
- **m2:** manual-save redaction covers tags and provenance as well as `l0`/`l1`/`l2`.
- **m3:** missing legacy `basis` is normalized so repeated imports of the same old document are
  idempotent.
- **m4:** the health view consumes `extract-empty` audit observations and reports recent empty
  extractions as a warning signal.
- **m5:** UI summary revisions require real evidence; editing a legacy row cannot invent an
  evidence-backed audit revision.
- **m6:** DNS preflight has an independent timeout race inside the Vault request's shared
  10-second budget and fails before opening the secret when that budget expires.
- **m7:** the recall Skill no longer recommends manual `decision` writes; decisions are
  extraction-only, and manual repair uses `lesson`, `event` or `fact`.
- **m8:** documentation now states that automatic injection renders only `l0`; `l1` is for
  `memory_get` and detail views. Relevant `broad` rows may be exposed automatically only through
  the ACL-filtered, capped, relevance-gated cross-scope channel.
- **m9:** UI `importBackup` recursively redacts user-controlled strings before storage while
  preserving JSON shape and only format-validated DEC/EVD ids, summary hashes and speaker labels.
  Session/message/turn ids and evidence prose are redacted like other untrusted strings. Existing
  `evidenceId`, `decisionId`, `grounding`, `evidenceHistory` and `l2` remain import-immutable.
- **m10:** unused evidence helpers are not counted as a production defense; immutable evidence is
  enforced by the actual mutation and import paths.

No remote-CI result is claimed by this entry.

## 0.8.0 recheck fixes — 2026-11-29

### Final R1–R8 boundary decisions

- **R1:** `memory_import` is UI/internal-only and rejects every model actor, including a trusted
  desktop root, with `access-denied`; `memory_export` deliberately remains root/UI-only.
- **R2:** lifecycle refusals from pin/unpin/restore roll back the write transaction first, then
  persist value-safe denial audit rows so `ROLLBACK` cannot erase the observation.
- **R3:** `SEARCH_OUTPUT` no longer declares `provenance`; the closed item schema now matches the
  runtime projection of evidence identifiers, match kind and bounded snippet.
- **R4:** delayed database-close rejection is caught and logged without the failure value. Once
  stopping begins, Remote methods and every memory/vault tool reject new work (`memory/stopped`
  for Remote). Already-admitted tool and Remote calls share one activity counter and remain in
  the drain; after a timeout, database close still waits for them. End-to-end tests hold extraction
  and `vaultUnlock` open, verify the five-second unload return, and verify the delayed close.
- **R5:** subagents default to project-only reads/writes rather than inheriting the session's
  global/user scope. `injection.subagentIncludeUser` may restore ACL-permitted non-project scopes
  (including `user`); capability defaults and row-level checks remain. This is an intentional
  tightening from 0.7.x.
- **R6:** redacted merge treats an incoming `l2` equal to `redactSecrets(existing.l2)` as a
  redaction-only difference: it keeps the existing original evidence, recomputes `search_text`,
  and still updates other fields; repeating that import is a no-op. Genuine `l2` conflicts roll
  back the whole import and report the conflict count plus at most three ids, never evidence text
  or secrets.
- **R7:** disabled import/export capabilities use the same stable `access-denied` failure as the
  actor-boundary refusal, while path and document failures keep their specific codes.
- **R8:** restricted `memory_stats` still reads the full `memories` table and filters rows in
  JavaScript. Actor-visible counts are correct, but this is recorded as known performance headroom,
  not as an implemented SQL-aggregation optimization.

Local validation for this entry: documentation-claim tests and typecheck. No remote-CI result is
claimed.

## 0.8.0 final polish — 2026-11-29

### Final R9–R11 and pinMode decisions

- **R9:** the `memory_import` tool description now states the real model-visible contract:
  UI/internal-only whole-store restore, and every model actor, including a trusted root or subagent,
  is refused with `access-denied`. The description no longer invites a model call that always fails;
  the path, merge/replace, envelope and partial-vault contracts stay documented for UI/internal
  callers.
- **R10:** redacted merge extends the redaction-only equivalence leaf-wise to `grounding` and
  `evidenceHistory`: an incoming value equal to the leaf-wise redaction of the stored one keeps the
  stored original (format-validated ids, summary hashes and speaker labels keep their structural
  exemption) and still recomputes `search_text`; genuine tampering is still rejected, and repeating
  a redaction-only import stays a no-op.
- **R11:** a redacted restore reports the value-free warning `redaction rewrote metadata on N rows`,
  counting only rows whose persisted content redaction actually changed; a repeated no-op import
  reports no warning. Redaction is irreversible for `sessionId`/message/turn ids and other detected
  spans; `project_index` rows are derived pointers rebuilt by the next project rescan, and redacting
  `l0`/`l1` can change `search_text` and clear the stored vector, so `memory_reindex` is the
  documented recovery path for vector search.
- **pinMode:** machine rows (`project_index`/`thread_digest`) carry `pinned` as a dream exemption,
  not a user pin: import always lands them with `pin_mode` NULL regardless of the document, matching
  the v9 migration exemption, so a repeated merge is a no-op instead of a pin-mode rewrite. An
  ordinary legacy `pinned` row without a mode still lands as `decaying`, and genuine pin changes
  still apply.

Verified on a copy of the real production store: a fresh unredacted merge skipped every row; the
first redacted merge reported `updated: 3470` with the warning `redaction rewrote metadata on 3470
rows`; a repeated redacted merge skipped every row and reported no warning.

Local validation for this entry: documentation-claim tests and typecheck. No remote-CI result is
claimed.

## 0.7.2 — 2026-11-27

### Fixed

- **The turn record commits with the rows it describes, or neither does.** `extracted_turns` and
  `session_watermarks` were written after the batch transaction had committed, so a failure in
  that `INSERT` left the rows in the store and the turn unrecorded — the next turn-stopping
  extracted the same user message again, and append-only turned the second pass into a second
  row. Both writes now run inside the batch transaction; a turn that produces no rows records
  itself on its own.
- **The decisions section is budgeted like every other section.** Three defects in the same
  block, none visible while `injection.decisions` stays off: the section budget was measured while
  the quotes were still unloaded (so `decisions.maxTokens` bounded the labels and not the evidence),
  the total-budget loop never measured the section at all (so `autoMaxTokens` could be exceeded),
  and `recordHits` skipped decision rows (so their injection history was never recorded). All three
  are fixed before the channel can be turned on.
- **One session's deliveries no longer overlap.** The debounced queue called `onFlush` without
  waiting for it, and the "already extracted" checks run before the first await, so two flushes of
  one session both passed them and both wrote the turn. A payload that arrives while its session
  is busy now waits for the running delivery to settle.

## 0.7.1 — 2026-11-27

### Fixed

- **A refusal now blocks `preference` as well as `decision`.** "我不要 journald" was refused as a
  decision and admitted as a `preference` reading "the user prefers journald" — one sentence, the
  opposite meaning, and the inverted claim is the more durable of the two. `fact` and `lesson` stay
  exempt: a question can state a constraint that belongs in one of them, and refusing it would lose
  real knowledge.
- **A turn that found nothing is recorded as extracted.** A response of `{"memories":[]}` is a
  finished turn, not a failure, and leaving it unrecorded made every subsequent turn-stopping call
  the model again for the rest of that turn. A thrown error still leaves no record, so it is retried
  rather than lost.
- **An import that only corrects `basis` is no longer skipped as identical.** The content comparison
  did not include the column, so a document whose only change was the verdict was judged unchanged
  and discarded.
## 0.7.0 — 2026-11-27

### Fixed

- **A turn is extracted once.** Turn-stopping fires repeatedly within a single turn, and each time the
  assistant tail has grown, so the same user message was read again under a longer message set.
  Measured on a live session: one sentence, extracted four times over thirty-two minutes, became five
  rows. The store now records the turn (schema v17) and skips it.
- The watermark advances only after a turn's rows commit, so a failed extraction is retried rather
  than lost. A turn whose extraction returned nothing at all is not recorded either: an empty
  response from the model is a failure, not a finished turn with nothing to remember.
- A message without an id disables the check for that turn instead of falling back to a hash of the
  text. Two identical "continue" messages are two turns, and a hash would merge them.
## 0.6.1 — 2026-11-27

### Added

- **A separate channel for decisions the owner is on record for.** `injection.decisions` renders rows
  whose `basis` is `user` under their own `[L2 decisions]` section, each carrying the quote it rests
  on and the session it came from. It answers a question the role channels cannot: not only "is this
  relevant" but "did the person actually settle this".
- **Off by default.** `basis` is recorded at the write path, so its purity depends on the speaker rule
  being right. Turning the channel on before that rule has been observed on real traffic would give a
  misattributed row a packaging that makes it harder to question, not easier.
- The block stays inside `<memory-context trust="untrusted">` with the same contract line. Authority
  here comes from the quote and the attribution, never from raising the trust level.
## 0.6.0 — 2026-11-27

### Added

- **Every stored row can now say whose words it rests on.** A new `basis` column (`user` /
  `assistant` / `manual`, schema v16) records it, and `provenance.speaker` keeps the same fact next
  to the quote. Existing rows are `NULL` — their evidence is gone or was never written down, and
  guessing is what produced the problem this release addresses.
- The verdict comes from the message that actually contains the quote. Previously the check took the
  **first** message containing it, which made the answer a function of message order: "the assistant
  proposes, the person agrees" is the most common shape of a real decision, and the first match in it
  is the assistant's. Every message containing the quote is now collected, and the user's word wins.

### Fixed

- **A decision can no longer rest on the assistant's own turn, even when the user said "remember
  this".** That request authorises treating the assistant's reply as a source — for a fact. It cannot
  authorise a `decision`, which means the owner settled something rather than asked for a note.
- **The refusal check runs on the user's message.** It used to run on the first message containing
  the quote, so when the assistant proposed something and the user answered "I do not want that",
  the sentence examined was the assistant's.
- **The dreaming engine can no longer merge into a decision or an event.** The append-only rule was
  enforced in the extraction flush and in `applyMerge`, but consolidation reached the same rows
  through a path with no kind check.
## 0.5.4 — 2026-11-26

### Fixed

- **A thread digest whose memories are gone is retired, not rewritten empty.** The digest is derived
  from its project's active rows, and the early-exit branch only prevented *creating* one below two
  rows — an existing digest fell through and was rebuilt from a near-empty source. That left an
  empty row in the injection path: a block every turn pays for and nobody can act on. It is now
  archived, so the state stays honest and `memory_restore` can bring it back.
## 0.5.3 — 2026-11-26

### Fixed

- **The extractor was reading the host's own scaffolding as if the user had typed it.** The collector
  filtered incoming messages by `role` alone, excluding only this plugin's injected blocks. On this
  host every producer tags itself in `source.kind`, and they all arrive as `role: 'user'`: timestamps,
  the skill catalogue, runtime context, subagent notices, compaction checkpoints, model selection.
  Measured on a live session log, **851 user-role messages of which only 124 were written by the
  person**.

  The consequence was visible in the store: 14 `fact`/`preference`/`event` rows recording the current
  time, plus four `preference` rows and one active `decision` whose text was a skill description
  rewritten as "the user requires". Because the scaffolding arrived as the user's own turn, it passed
  the quote check that v0.5.1 added — the input narrowing was working, it was just trusting a field
  that does not distinguish the two.

  The collector now accepts a user turn only when its producer tag is `user`, and an assistant turn
  only when it is `model`. A message carrying no tag is still accepted, so test doubles and older
  hosts keep working.

- **A second line behind that filter.** A quote opening with a known host template
  (`Time sampled while preparing turn…`, `Browser time zone for this request…`,
  `Elapsed since the preceding…`) is refused at admission even if it reaches it. Only unambiguous
  machine-generated phrasing is listed: rejecting a real memory is worse than keeping noise.
## 0.5.2 — 2026-11-25

### Changed

- **A decision or an event is append-only.** MERGE rewrites the target's text in place, which for a
  kind that records what happened silently rewrites history — and that is exactly how the incident
  propagated: a fabricated `decision` was merged into and its rewritten text kept the old row's
  authority. Two rows saying similar things is recoverable; one row whose text no longer matches the
  record is not. SUPERSEDE stays allowed: it appends the replacement and marks the old row, so a
  reversal is recorded rather than overwritten.
- The supersede path now creates the replacement before retiring the old row. The batch is one
  transaction, so the old order was not a data-loss bug — the window it opened could only matter if
  the transaction were ever split, and the new order needs no window at all.

### Added

- `extraction.captureAssistant` (default `false`) lets the extractor see the assistant's own
  turns. When on, those turns may support `event` and `pattern` — the kinds that describe the
  conversation — but never `fact`, `preference` or `decision`, because those claim something about
  the real world and the assistant's reasoning cannot establish it. An explicit "remember this" is
  the user authorising that turn as a source, so the restriction lifts for that turn only.

- **A hypothetical cannot be stored as a fact about the real world.** The extractor now classifies
  every candidate's register as `real` or `constructed` — "about the hypothetical is real; within
  the hypothetical is constructed", and an unclear case counts as constructed. A `fact`, `preference`
  or `decision` marked constructed is discarded; `event` and `pattern` are exempt, because recording
  "the user explored a hypothetical" is itself true.
- This closes the last variant of the incident that the previous release left open. Narrowing the
  extractor to user turns removed the assistant's guesses, but a user's own "假如我是…" carried valid
  grounding and landed as a fact, where the next turn would read it as one.
## 0.5.1 — 2026-11-25

### Changed

- **The extractor is fed the user's own words only.** By default no `[assistant]` turn reaches it,
  and every candidate must carry a `grounding` that appears verbatim in one of the messages that were
  actually sent. A candidate without a quote, or quoting something the model never saw, is dropped —
  not demoted, because demoting was tried in v0.5.0 and the sentence was injected anyway with a
  different label.
- `role` is now a structural fact: `TurnPayload` carries the per-message `{id, role, text}` the
  collector built, so the label regex in the old attribution guard is gone. The three ways that regex
  could be defeated — a label quoted inside a turn, a label cut off by the length budget, an
  unlabelled turn assumed to be the user — cannot occur without text to parse.
- `decision` gains a bounded veto: a candidate whose quote sits in a question or a clause-initial
  refusal is dropped. It covers the two shapes that produced actual incidents; it is a filter, not a
  consent detector, and §6 of the design says so.
- "Remember this" opens the assistant turn **for that turn only**. It does not bypass the quote check,
  it does not survive a merge into a later turn, and "不要记住" does not open anything.
- `forceKeep` no longer overrides grounding: an instruction to remember is not permission to remember
  something the user never said.

### Fixed

- An export/import round trip dropped `visibility`, silently downgrading every `shared` and `global`
  memory to `project` and stopping cross-project recall. The document now carries it, and a document
  written before the field existed leaves the stored value alone instead of resetting it.
- Redaction runs per message, and admission compares against the **redacted** text the model saw —
  previously a quote containing a secret was rejected even though the model was shown the placeholder.

### Added

- `prep/legacy-triage.mjs`, which archives the incident session's decisions and nothing else. The
  first version of this classified legacy rows by "has no grounding"; measurement showed that is
  exactly backwards — none of the 21 ungrounded decisions belong to the incident session, and they are
  file imports of real owner rulings. The script pins the known session id instead of guessing.

### Removed

- The speaker-attribution guard, the `[unconfirmed]` demotion path, and the sentence-splitting regex
  they depended on.
## 0.5.0 — 2026-11-24

### Added

- **A contract header on every injected block.** `pre-step` can only inject `user`-role messages and the
  adapter projects only `{role, content}`, so the block's own text is the only thing that can tell the
  model it is not the user speaking. It now says so, and warns that a memory written during the same
  session may restate the assistant's own earlier proposal. Rows also carry `origin=` (with
  `current-session` as a signal to distrust, not an authority) and `age=`.
- **`memory_update`**, to correct a memory's classification without rewriting it: kind, scope/projectKey,
  importance, role, visibility. `decision` cannot be set (only extraction creates one, and only after the
  user has actually decided) and `core` cannot be set (that is what pinning is). Content is out of scope:
  it is re-derived from extraction, so editing it would make "when did this change" unanswerable.
- `memory_search` accepts `status: active | archived | all`. The tool previously claimed `pool:"cold"`
  searched the archive; archived rows are 619 `pool='active'` and 44 `pool='cold'`, so the claim never
  held. Pool and status are now two separate questions.

### Fixed

- **A `decision` the user never made is no longer accepted as one.** `memory_save` refuses the kind —
  the schema no longer offers it and the tool rejects it at the trust boundary — so the only path that can
  create one is the extraction flush, behind the guard below. Extraction is told that a decision may only be
  grounded in a user turn, and the guard demotes any decision whose `grounding`
  comes from an assistant turn or is empty, prefixing `l0` with `[unconfirmed]` (`l0` is what the block
  renders, so the marker is visible where it matters). Prompt wording alone had
  already failed once: one session produced 60 `decision` rows, most of them the assistant's own
  technical choices, and one of them — "decided to delete the half-built visibility column", extracted
  from a question — was later read as the owner's approval and acted on.
- `visibility` is decided at write time instead of defaulting to `project`, which had silently excluded
  user-scope knowledge from the shared channel it belongs in.
- The relevance gate is now absolute. The retrieval score is min-max normalised, so its top candidate is
  always exactly 1.0 and no threshold on it can express "nothing here is relevant". A coverage anchor
  (query terms present in the candidate, model independent) OR a conservative raw-cosine floor now
  decides, which also keeps a Chinese question able to reach the ~19% of the store whose text is pure
  Latin.

### Changed

- **Cross-project recall no longer leaks.** `visibility` — not `scope` — decides who sees a memory:
  `shared`/`global` rows travel, `project` rows reach only their own repository. v0.3.5 made every
  repository's project rows reachable everywhere, which solved visibility by removing isolation.
  `scope` keeps its other job (subagent isolation) and is no longer a visibility predicate.
- `role='broad'` rows with `visibility='project'` (534 of them) become `shared`: the role's meaning is
  "meant to travel", and those rows are v7 backfill products rather than anyone's decision.
- The injected block is declared `form: 'recall'` rather than `'instructions'` — DSH's own category for
  material lifted out of another session's log.

### Removed

- `relevance_calibration`. Its stated purpose was per-embedding-signature cosine thresholds, but the
  retrieval change it belonged to was never implemented, and with a coverage anchor the per-signature
  table adds a "signature changed but nobody recalibrated" failure mode for no benefit.
## 0.4.0 — 2026-11-24

### Fixed

- **Two exclusive dead states are gone.** `pool` and `tier` describe one fact — where a memory
  lives — and every writer changed only one of them. Measured on production: 3 rows in
  `(cold, 2)` from revive writing only the tier, 22 rows in `(active, 3)` from the cold pass writing
  only the pool. Every search predicate requires the pair in agreement, so those 25 memories matched
  nothing through any tool. All writers now move the pair together (`lifecycleStateSet`), the
  migration normalises the historical rows, and database triggers refuse the states outright.
- `memory_restore` no longer keeps a cold tier on an active row, which was the same defect on a third
  path. An L1/L2 tier is still preserved; only a cold tier moves back to 2.

### Changed

- **File pointers leave the full-text index.** `project_index` rows are 60% of the table and 82% of
  the indexed characters, so an unrelated query ("how is the weather") matched 16 rows, 14 of them
  file pointers. They are still stored — their `l2` holds a copy of the source text and is, for files
  deleted from disk, the only remaining copy — but they are no longer searchable through `memory_search`.
  Reading a file is `read`/`grep`/`glob` work.

### Fixed (same release)

- **Import no longer aborts on any document containing a cold memory.** The import wrote `tier` but
  never `pool`, so a cold row arrived as `(active, 3)` and the new guard rolled the whole transaction
  back — backup restore was broken for every database with cold data. `pool` and `cold_since` are now
  derived from the tier on both the insert and update paths, so older documents import unchanged.
- `refreshThreadDigest` wrote `pool='active'` alone, so a digest row the tier pass had moved to
  `(cold, 3)` threw and that project's cross-session summary could never be regenerated.


### Notes on the unfinished parts

- `visibility` and `relevance_calibration` exist but nothing reads them yet, and `insertMemory` does
  not set `visibility`, so new rows take the `'project'` default. That is a known half-built state,
  not a finished feature. Whether to finish or remove them belongs with the retrieval change that
  would use them.

### Errata

- The design document's claim that the 22 `(active, 3)` rows matched no search path was wrong: the
  L3 predicate accepts `pool IN ('cold','active')`, so only the three `(cold, 2)` rows were truly
  unreachable. Its rebuild SQL never matched the real schema, and the `delete-all` "defect" that
  v11 was written against does not reproduce. All recorded in the document's 勘误 section.

### Notes

- The migration runs with the invariant guards dropped and rebuilds them afterwards: a migration
  legitimately passes through states the guards forbid, and re-running an older step on a current
  database would otherwise deadlock against guards it installed itself.
- Between v10 and v11 a mid-release build cleared the index with
  `INSERT INTO memories_fts(memories_fts) VALUES('delete-all')`, which does not clear an
  external-content FTS5 table. v11 recreates the table instead, which is the only reliable reset.
## 0.3.6 — 2026-11-23

### Changed

- **`keep` now answers one question: is this a memory at all?** The prompt previously asked the extractor to
  judge what would "still be useful", which quietly made it a value judgement — and value is measured later
  by whether a memory is actually used. Mundane but exact details (paths, ports, host aliases, flags,
  credential variable names) are now explicitly kept, while tool output, status reports, code and task
  restatement are explicitly discarded. A wrongly discarded detail cannot be recovered; a wrongly kept one
  is cheap.
- `extraction.admission.minTextLength` default 8 → 4. It was documented as a noise gate on the assumption
  that short means noise, which contradicts the rule above: a flag or a port is short and worth keeping.
  It is now a readability floor only.

### Fixed

- **`memory_links` used two opposite direction conventions.** `supersede` stored `from = new, to = old`
  (active voice) while `merged_into` stored `from = old, to = new` (passive). Both were internally
  consistent, so nothing failed — but any reader that trusted the naming would have resolved a superseded
  memory to the stale row and injected it. Supersede links are now named `superseded_by` and every relation
  points `from = replaced, to = replacement`, so a reader asks one question in one direction
  (`WHERE from_id = ?` → has this been replaced, and by what). The nine existing production rows were
  migrated and verified to point archived → active.

### Notes

- No retrieval code reads `memory_links` yet. The direction fix lands first so the reader that gets written
  cannot silently invert.
## 0.3.5 — 2026-11-23

### Fixed

- **Cross-scope recall no longer filters by scope ownership.** Scope records the working directory that
  was active when a memory was written, not who the knowledge belongs to, so operating knowledge
  accumulates under whichever repository happened to be open. Measured: 94 of the build-host and
  deployment memories were `scope='project'`, every one keyed to a single repository, and therefore
  unreachable from any other project. v0.3.4's channel filtered on `scope IN ('global','user')` and so
  missed exactly those rows — the `broad` role was a real gap, but the scope was the binding
  constraint. The channel now reads every active semantic memory the caller may read and lets the
  stricter relevance threshold (0.55) decide. The project channel still runs first at the looser
  threshold, so a repository's own context keeps priority, and its picks are excluded here.
- The candidate pool is bounded by count (800) rather than by recency. Ordering by `updated_at` would
  have silently dropped the older high-value operating knowledge this channel exists to surface.

### Notes

- Subagent scope isolation is unchanged: a subagent that may not read user-scope memory still cannot
  receive it through this channel, because the channel honours the caller's scopes even though it
  ignores scope *ownership*.
## 0.3.4 — 2026-11-23

### Added

- **Cross-scope recall.** A second, stricter retrieval channel over `global`/`user` operating
  knowledge plus the current project. Before this release a session opened in a project with no
  memories of its own received nothing at all: the project channel filters by `project_key`, so a
  measured session in another workspace had zero injected rows while 151 high-importance
  cross-project memories sat in the store unreachable — every one of them `role='broad'`, which has
  no automatic channel. Thresholds: 0.55 (stricter than the project channel's 0.35), 2 rows, 400
  tokens, rendered under `[L2 shared]`.
- **Adaptive gating.** Greetings, slash commands, bare acknowledgements and emoji-only turns skip
  automatic injection; a memory keyword anywhere in the message overrides the skip, so "继续上次那个"
  still receives memory. Pinned/core rows are never gated.
- **`memory-recall` skill.** Ships the when/how of searching memory in the skill catalog, so a
  `broad` memory — reachable only by an explicit search — has a documented route instead of relying
  on the agent guessing.
- Dream history now lists each role transition with its direction and the rule that caused it
  (capped at 20 per run, with the remainder reported), instead of only a count.

### Removed

- The v0.3.3 rotation slot. It selected from `role='project' AND project_key IN (current)`, which is
  empty in exactly the sessions that needed it, and it gave one role two different recall strategies.
  Replaced by the cross-scope channel above.
## 0.3.3 — 2026-11-23

### Added

- **Standing knowledge slot.** A second project channel that ignores query relevance and rotates
  through the eligible pool, so cross-topic operating knowledge is not permanently invisible. Before
  this release 221 of 415 `role='project'` memories had never been injected once: a "how to publish"
  memory scores below any relevance threshold unless you happen to ask about publishing. The slot
  takes one row per turn (350 tokens, carved out of the project budget — the automatic total does not
  grow) and orders candidates by never-injected first, then importance, then age. Rows render under
  `[L2 standing]` rather than `[L2 project]`, because the model should weigh background differently
  from context that matched the question.
- Four configuration keys: `injection.standingEnabled` (default on), `standingMaxItems` (1),
  `standingMaxTokens` (350), `standingMinImportance` (0.8).

### Fixed

- The rotation ordered on `last_injected_at IS NOT NULL`, a boolean. Once every eligible memory had
  been injected once, the ordering collapsed to `importance DESC` and the slot would have repeated the
  single highest-importance memory forever. It now orders on `COALESCE(last_injected_at, 0)`, so the
  least-recently-shown row goes next. Caught by an independent review agent on another machine before
  release, and pinned by a regression test that seeds three rows all already injected.

### Notes

- The slot needs no embedder: it does no similarity ranking, so it also works in a degraded
  embedding environment.
- Injection remains exposure, not use: standing rows only advance `last_injected_at`, never
  `hit_count` or `last_used_at`.
## 0.3.2 — 2026-11-19

### Changed

- The UI shows roles, not the old tier hierarchy. The Memories table has a `Role` column and a role
  filter (`core`/`project`/`broad`/`thread`) instead of the `Tier` column and tier filter; the Tiers
  tab is replaced by a **Roles** board with one column per role, per-role counts, a pinned count, a
  pin/unpin action with a lifetime, and the recent role transitions. `L1`/`L2`/`L3` now appear only
  where they still mean something: the injection-budget line in the memory detail and the store-health
  summary.
- The physical tier wording in the dream page is disambiguated: `Mechanical tier changes` (the
  mechanical phase) is listed separately from `Role changes` (dream phase A0).

### Removed

- The read-only tier board and its client entry points: `tierBoard`, `promote` and `demote` are gone
  from the remote surface, `client/pages/tiers.js` is deleted, and the manual tier nudging that only
  that page used is gone. Role changes now come from pin/unpin, restore and dream phase A0 only.

### Added

- End-to-end pin lifecycle tests: `untilDays` expiry demotion (keyed and keyless targets),
  `permanent` pins that never decay, `permanent + untilDays` honouring the explicit expiry,
  `memory_restore` bringing an archived project-scoped memory back into injection, and the no-op
  semantics of unpinning a row that is not pinned.

### Docs

- `triggerWords` documents the implemented matching rule (user turns only); the export format section
  states that `role`/`pinMode`/`coreUntil` are optional row fields, that older documents still import,
  and that older plugin versions are not guaranteed to read a newer document.
- README (both languages) describes roles as the user-facing model and keeps L1/L2/L3 as budget and
  cold-pool bookkeeping.

## 0.3.1 — 2026-11-19

### Added

- Dream history shows the model route each semantic phase actually used. A run stores
  `semantic.route: { provider, model }`; `DreamRunStatsView.semantic.route` projects it only when both
  halves are non-empty strings, and the Dream page renders it as "Route" / 「模型路由」 in the run detail.
  Runs written before the field existed carry no route, and neither the view nor the page invents one.
- `memory_restore({ id })` brings one archived memory back to `active` without pinning it — the agent-side
  counterpart of the Restore action on the Memories page. The retrieval role is derived from the project
  key (`project` when present, `broad` otherwise); `project_index` and `thread_digest` rows, and rows that
  are not archived, are refused with a reason. This gives back the memories that may not carry a pin
  (`project` scope above all).

### Fixed

- Export and import keep role and pin state. Every exported memory carries `role`, `pinMode` and
  `coreUntil`; the importer validates them (`role` in `core|project|thread|broad`, `pinMode` in
  `permanent|decaying|null`, a finite integer `coreUntil`) and writes them back, so a round trip no longer
  drops a pin lifetime. A document written before these fields existed still imports: a missing `role` is
  derived from scope/kind and a missing `pinMode` becomes `decaying` when the row is pinned and `null`
  otherwise. A row that claims `role='core'` without a pin (or without a pin mode) imports as `broad`
  with one warning instead of creating a core row the lifecycle cannot demote.
- Pinning restarts the decay clock. `pinMemory` stamps `last_used_at` with the pin time — a pin is a
  manual real use, not an injection — so the `dream.coreDecayDays` window counts from the pin and a
  memory that sat unused for months is not demoted by the next dream; existing decaying pins no longer
  demote immediately after the upgrade.
- `permanent + untilDays` honours the explicit expiry. Dream phase A0 checks `core_until` before the
  `permanent` flag, so a pin with both is demoted when it expires while a `permanent` pin without
  `untilDays` still never demotes for idleness.
- The suite and the vault error map are portable across hosts. Tests no longer assume win32 path
  spelling (`\tmp\x` is a relative name on POSIX) or creation order for equally scored candidates, and
  a vault key path that exists but is not a plain file now reports `protector-failed` instead of
  depending on the host's errno (`ENOTDIR` vs `ENOENT`). Linux CI gates the release.

## 0.3.0 — 2026-11-18

### Breaking changes

- `memory_save` no longer accepts `role: 'core'`. The enum is `project`, `thread` and `broad`; a
  core memory is created only by an explicit pin — `memory_pin` on an existing memory, or the new
  `memory_save({ pin: true })`. Callers and custom prompts that pass `role: 'core'` now fail
  validation, and no write can declare itself constitution-level content any more.
- `dream.semantic.enabled` is replaced by `dream.semantic.mode` (`extraction` | `session` | `off`,
  default `extraction`). The old key is not read: the plugin logs one deprecation warning and the
  phase falls back to the `extraction` route, so a configuration that relies on the old key silently
  changes behavior until it is migrated.
- Role layering is no longer decided at write time. `core` requires a pin, and every other role
  follows real use: a keyed `broad` memory with repeated hits inside `tiers.promoteWindowDays`
  becomes `project`, an unused `project` memory becomes `broad`, and a decaying or expired core pin
  demotes to `project`/`broad` — dream phase A0 applies these decisions.

### Added

- Schema v9 adds `pin_mode` (`permanent` | `decaying`, `NULL` when unpinned) and `core_until` (epoch
  milliseconds) to memories. The migration only adds columns, backfills `pin_mode='decaying'` on
  rows that are already pinned and repairs a pinned row whose role is not `core`; it never rewrites
  an existing `core` row or an index row.
- Pin lifetime: `memory_pin({ id, mode, untilDays })` selects `permanent` (never demotes) or
  `decaying` (the default; demoted after `dream.coreDecayDays` without real use), with an optional
  `untilDays` expiry that overrides the inactivity rule. `memory_save({ pin: true })` stores and
  pins in one transaction for `global`/`user` scopes. The memories and tier board pages let the user
  pick the lifetime and show the stored pin mode.
- Dream run stats record `semantic.mergeCandidates`: the number of pairs whose cosine similarity is
  in `[0.85, mergeThreshold)` and would merge under a lower threshold. It is visibility only — the
  default `0.9` threshold is unchanged and the counter never merges anything.
- `extraction.triggerWords`: literal phrases (`记住`, `remember`, `覚えて`, `기억해`, …) matched in the
  user turns of a finished turn force its candidates to be kept even when the extractor says
  `keep: false`, with an importance floor of `0.7` and a `triggerWord` audit flag.
- `dream.coldAfterDays`, `dream.coreDecayDays` and `dream.roleDecayDays` expose the inactivity clocks
  used by the behavior-driven lifecycle.
- Settings → Memory edits the three model routes: embedding (protocol, endpoint, model, dimensions,
  timeout, credential reference), rerank (protocol, endpoint, model, topN, timeout, blend weight,
  credential reference) and extraction (provider, model, temperature, input budget, debounce and
  candidate caps). A per-provider "Save API key" row writes the key to the DSH credential store and
  never echoes it back; the plugin configuration only stores the reference name.

### Changed

- Extraction now asks the model for a binary `keep` decision per candidate. `keep: false` is dropped
  before embedding and dedupe; a missing `keep` is treated as `true` for older model output. Because
  `keep` is the primary noise filter, `extraction.admission.minImportance` and
  `extraction.admission.minConfidence` now default to `0` (both remain configurable).
- Newly extracted memories are attributed by working directory: a turn with a normalizable `cwd`
  writes a `project` memory whether or not it ran in a subagent, instead of using delegation as the
  scope signal.
- `dream.llmMaxCalls` and `dream.llmMaxTokens` accept `0` as unlimited. Previously `0` reached the
  budget check as "stop at once"; "run no model calls" is now expressed by `semantic.mode: 'off'`.
- Development toolchain tracks DSH `0.2.2-rc.3` (was `0.2.1-rc.5`) so the plugin compiles against the
  release that actually runs it; the peer ranges stay broad and already accepted `rc.3`.
- The manifest test no longer pins an exact DSH version, so a host upgrade does not fail the suite for
  a version string that is still inside the peer range.

### Fixed

- `last_used_at` finally has a writer. A real use through the retrieval tools or a manual path stamps
  it (`memory_hits.kind IN ('tool','manual')`), while `inject` hits still only move
  `last_injected_at`. Cold archiving and the lifecycle read the same clock, so a memory found every
  day is no longer archived as "90 days unused".
- The pin chain is repaired end to end. Pinning writes `role='core'`, `pool='active'`,
  `status='active'`, clears `cold_since` and keeps `tier=1`, so a pinned cold or archived memory
  really becomes visible; unpinning restores `project` for keyed rows and `broad` otherwise; pins on
  project-scoped, `project_index` and `thread_digest` rows are refused instead of quietly writing
  nothing, and `project_index` rows cannot be unpinned.
- The memory browser renders again: pages receive a plain Remote view instead of `ctx.remote`, so
  the Cordis guard no longer rejects `remote.memory` — the namespace this plugin mounts itself and
  therefore cannot declare in its static `inject` list.
- The memory tab bar clears its active underline: every tab declares an explicit bottom border
  color and only the selected tab overrides it.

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
