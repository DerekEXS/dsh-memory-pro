# Contributing

Thanks for considering a contribution to `dsh-memory-pro`. This project is a DSH plugin written in
TypeScript with no bundler and no runtime dependencies; the guidelines below keep it that way.

## Development setup

```bash
node --version        # must be >= 22.5 (node:sqlite); Node 24 is what CI uses by default
npm ci
npm run typecheck     # tsc --noEmit, strict mode
npm test              # node:test over tests/unit and tests/integration
npm run build         # emits dist/ for the DSH host
```

The test command runs TypeScript sources directly through Node's built-in type stripping (no ts-node,
no bundler). On very old Node 22.x releases that predate type stripping, use a current Node 22 or 24.

## Test-driven development

1. Write the failing test first and name the production change that would make it fail.
2. Run the test and confirm it fails for the expected reason (missing feature, not a typo).
3. Implement the smallest change that passes it.
4. Run the whole suite (`npm test`), `npm run typecheck` and `npm run build` before committing.

Tests must be honest:

- **No network.** Provider HTTP is injected (`fetchImpl`); the LLM, approval and vault session are
  scripted test doubles. New code that needs a provider takes it as a dependency.
- **Real storage.** Unit and integration tests use a real `node:sqlite` database (`:memory:` or a
  temporary file) and the real migrations. Do not mock SQLite.
- **Real cryptography in vault tests.** Use a fast scrypt cost (`N=2^10`) test seam rather than a
  fake cipher.
- **Deterministic.** Inject clocks and ids where behavior depends on them; do not sleep, poll or
  depend on wall-clock ordering.
- **Clean up.** Remove temporary directories and close every database handle.
- **Assert behavior, not implementation.** A test that only restates a constant or a private call is
  not useful.

## Code style

- TypeScript strict mode, ESM, `type: "module"`, explicit `.ts` import extensions (the build rewrites
  them).
- Keep public functions documented with JSDoc: purpose, parameters, return value and thrown errors.
  Comments are English, first person plural is avoided, and they explain *why*, not what the line
  already says.
- **No new runtime dependencies.** Storage is `node:sqlite`, cryptography is `node:crypto`, HTTP is
  the global `fetch`, file system is `node:fs`. Dev dependencies (TypeScript, type packages) are
  allowed with care.
- Parameterized SQL only. Never interpolate a value into a statement; column/table names come from
  constants.
- Never log memory text, secrets, provider keys, key references or ciphertext. New output paths must
  pass through the redaction helpers.
- Respect the existing architecture: pure logic in `src/`, store access in `src/store/`, adapters in
  `src/model/`, vault lifecycle in `src/vault/`, host surface in `src/index.ts` and `src/remote.ts`.
- New user-visible UI text goes through the client locale namespace (`client/locale/en.json` and
  `zh.json`); no hard-coded strings in pages.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add memory export tool
fix: fail closed on a lost vault key
docs: add english and chinese docs
test: cover import replace strategy
chore: bump dev dependencies
refactor: split retrieval scoring
```

- One logical change per commit; keep the subject imperative and under ~72 characters.
- Do not commit `node_modules/`, `dist/`, `.scratch/`, `tools/`, `vault-key.json`, database files,
  exported backup files or any credential. Check `git status` before committing.
- Update `CHANGELOG.md` for user-visible changes.
- Documentation is English-first with a Chinese counterpart (`README.md` + `README.zh-CN.md`,
  `docs/en/**` + `docs/zh/**`). Design documents under `docs/scratch/` stay in Chinese.

## OCR review gate

Every feature branch and milestone must be reviewed with the code review workflow before
merge. The gate is part of the definition of done, not an optional nicety.

1. `diff preview` — select the reviewable changed files for the branch/commit range. This does not call
   a model.
2. `review rules` — resolve the applicable review rules for the selected files.
3. **Review** — with the `code-review` skill loaded, review each selected file as the reviewer model.
   Focus on correctness, security (vault, redaction, approvals, SQL, path handling), test honesty and
   documentation accuracy.
4. **Fix and record** — fix the findings (or record a reasoned rejection), re-run the gate and keep the
   outcome with the branch/PR.
5. **Release** — repeat the review over the full release range before tagging.

A branch without a recorded gate result is not merged; a release without one is not cut.

## Release checklist

- [ ] `npm ci && npm test` green (no skipped failures hidden behind a red suite).
- [ ] `npm run typecheck` and `npm run build` clean.
- [ ] `npm pack --dry-run` lists only the published files: `dist/`, `client/`, `cordis.patch.yml`,
      `README*`, `docs/`, `CHANGELOG.md`, `CONTRIBUTING.md`, `LICENSE` (no `tests/`, no
      `.scratch/`, no `node_modules/`, no database or vault key files).
- [ ] Version bumped in `package.json` and `CHANGELOG.md` updated with a dated entry.
- [ ] README and both language documentation sets updated for any behavior/configuration change.
- [ ] OCR review gate passed over the release range.
- [ ] Browser verification done in DSH Web: settings section, all four Memory tabs, vault unlock/lock,
      dream run.
- [ ] No secrets, user data, session content or machine paths in the repository.

## Reporting issues

Please include the plugin version, Node version, DSH version, platform, the relevant configuration
(with credentials and secrets removed), and the exact tool call or UI action that failed. Redact any
memory text or path you do not want to share.
