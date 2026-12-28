/**
 * Documentation/implementation consistency tests (R18d).
 *
 * These read the shipped user documentation and assert the claims that earlier
 * rounds got wrong: no keychain/secret-tool protector that does not exist, no
 * "imports rebuild vectors" that does not happen, and an explicit pointer to
 * `memory_reindex` plus the real Node 22.5 / CI limitations.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Read one repository-relative file as UTF-8. */
function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relative}`, import.meta.url)), 'utf8')
}

/** Every user-facing document that must describe this implementation truthfully. */
const USER_DOCS = [
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'docs/en/installation.md',
  'docs/en/configuration.md',
  'docs/en/security.md',
  'docs/zh/installation.md',
  'docs/zh/configuration.md',
  'docs/zh/security.md',
] as const

test('user docs never claim protectors the build does not implement', () => {
  for (const file of USER_DOCS) {
    const text = read(file)
    for (const claim of ['Keychain', 'keychain', 'secret-tool', 'libsecret']) {
      assert.equal(
        text.includes(claim),
        false,
        `${file} claims "${claim}", but only dpapi/passphrase/memory exist`,
      )
    }
  }
})

test('user docs describe the real protector matrix and the non-Windows fallback', () => {
  const readme = read('README.md')
  assert.match(readme, /DPAPI/)
  assert.match(readme, /dpapi.*passphrase|`passphrase`/i)
  const zh = read('README.zh-CN.md')
  assert.match(zh, /DPAPI/)
  assert.match(zh, /passphrase/)
  for (const file of ['docs/en/security.md', 'docs/zh/security.md']) {
    const text = read(file)
    assert.match(text, /DPAPI/)
    assert.match(text, /passphrase/i)
  }
})

test('user docs point at memory_reindex instead of promising automatic vector rebuilds', () => {
  for (const file of ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'docs/en/security.md', 'docs/zh/security.md']) {
    assert.match(read(file), /memory_reindex/, `${file} must tell the user how to rebuild vectors`)
  }
  for (const file of USER_DOCS) {
    const text = read(file)
    assert.doesNotMatch(
      text,
      /vectors? (are|is) (automatically )?rebuilt|re-embedded after (an )?import|会自动重建|由 embedding 管线（或梦境）\s*重建|导入后.*自动重建/i,
      `${file} promises an automatic vector rebuild`,
    )
  }
})

test('user docs document the export path confinement and the empty-passphrase rule', () => {
  const readme = read('README.md')
  assert.match(readme, /path-not-allowed/, 'README.md must document the path-not-allowed failure')
  assert.match(readme, /exports\//, 'README.md must say exports live under <dataDir>/exports')
  assert.match(readme, /empty passphrase/i, 'README.md must say an empty passphrase is rejected')
  const zh = read('README.zh-CN.md')
  assert.match(zh, /path-not-allowed/, 'the Chinese README must document path-not-allowed')
  assert.match(zh, /exports\//, 'the Chinese README must say exports live under <dataDir>/exports')
  assert.match(zh, /空字符串/, 'the Chinese README must say an empty passphrase is rejected')
})

test('user docs state the Node 22.5 limitations and the non-blocking CI probe', () => {
  const installation = read('docs/en/installation.md')
  assert.match(installation, /type stripping/i)
  assert.match(installation, /node:sqlite/)
  const readme = read('README.md')
  assert.match(readme, /continue-on-error/)
  assert.match(readme, /22\.5/)
})

test('user docs describe the backup controls that the Vault page actually has', () => {
  const readme = read('README.md')
  assert.match(readme, /backup section/i)
  assert.match(readme, /exportBackup/)
  assert.match(readme, /importBackup/)
  const changelog = read('CHANGELOG.md')
  assert.match(changelog, /Vault (tab|page)/)
})

test('the Vault backup import refuses an oversized file before reading it (R18f)', () => {
  const page = read('client/pages/vault.js')
  assert.match(page, /MAX_BACKUP_FILE_BYTES = 50 \* 1024 \* 1024/, 'the 50 MiB guard exists')
  assert.match(page, /file\.size > MAX_BACKUP_FILE_BYTES/, 'the chosen file is checked before file.text()')
  assert.match(page, /backupFileTooLarge/, 'the rejection uses localized copy')
  for (const locale of ['client/locale/en.json', 'client/locale/zh.json']) {
    const copy = JSON.parse(read(locale)) as { memory?: Record<string, string> }
    assert.equal(
      typeof copy.memory?.backupFileTooLarge,
      'string',
      `${locale} defines the oversized-file message`,
    )
  }
})

test('user docs document the optional cold mirror and the dependency-free install', () => {
  for (const file of ['docs/en/configuration.md', 'docs/zh/configuration.md']) {
    const text = read(file)
    assert.match(text, /retrieval\.cold/, `${file} must document retrieval.cold`)
    assert.match(text, /@lancedb\/lancedb/, `${file} must name the optional dependency`)
    assert.match(text, /maxEntries/, `${file} must document the sync bound`)
  }
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = read(file)
    assert.match(text, /@lancedb\/lancedb/, `${file} must name the optional dependency`)
    assert.match(text, /npm ci --omit=optional/, `${file} must document the dependency-free install`)
  }
  for (const file of ['docs/en/installation.md', 'docs/zh/installation.md']) {
    assert.match(read(file), /--omit=optional/, `${file} must document the optional install path`)
  }
})

test('the changelog does not deny the shipped optional cold mirror (M8)', () => {
  const changelog = read('CHANGELOG.md')
  assert.doesNotMatch(
    changelog,
    /cold-pool vector index \(M8\) is not part of this release/i,
    'the cold mirror is wired and documented, just disabled by default',
  )
  assert.match(changelog, /M8[^\n]*wired|wired[^\n]*M8/i)
  assert.match(changelog, /disabled by default/i)
  assert.match(changelog, /@lancedb\/lancedb/)
})

test('the configuration docs describe the real l3FallbackThreshold and batchSize semantics', () => {
  for (const file of ['docs/en/configuration.md', 'docs/zh/configuration.md']) {
    const text = read(file)
    const threshold = text.split('\n').find((line) => line.includes('`l3FallbackThreshold`'))
    assert.ok(threshold, `${file} documents l3FallbackThreshold`)
    assert.match(threshold, /L2/, `${file} says l3FallbackThreshold cuts L2`)
    assert.match(threshold, /R8\/R10|绝对信号门|absolute/i, `${file} says L3 uses an absolute gate`)
    assert.doesNotMatch(
      threshold,
      /低于该值时视为"没有相关结果"并回退 L3。\s*\|$/,
      `${file} must not describe it as an L3 score gate`,
    )
    const batch = text.split('\n').find((line) => line.includes('`semantic.batchSize`'))
    assert.ok(batch, `${file} documents semantic.batchSize`)
    assert.match(batch, /事务|transaction/i, `${file} says batchSize bounds one write transaction`)
    assert.match(batch, /maxRows/, `${file} points at maxRows for the examined row count`)
  }
})

test('the docs tell the truth about the import path confinement and the vault-export approval', () => {
  for (const file of ['docs/en/security.md', 'docs/zh/security.md']) {
    const text = read(file)
    assert.match(text, /memory_import/, `${file} documents the import path rule`)
    assert.match(text, /<dataDir>\/exports/, `${file} confines imports to the exports directory`)
    assert.match(text, /includeVault/, `${file} mentions the vault-secrets export option`)
    assert.match(text, /approval-gated when `includeVault|`includeVault: true` 时\*\*必须审批\*\*/, `${file} says includeVault needs approval`)
  }
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = read(file)
    assert.match(text, /memory_import/, `${file} documents memory_import confinement`)
    assert.match(text, /includeVault[^\n]*审批|审批[^\n]*includeVault|includeVault[^\n]*approval|approval[^\n]*includeVault/i, `${file} documents the includeVault approval`)
  }
})

test('the backup page renders the encrypted flag and the locale copy explains the passphrase scope', () => {
  const page = read('client/pages/vault.js')
  assert.match(page, /result\.encrypted === true/, 'the page branches on the Host encrypted flag')
  for (const locale of ['client/locale/en.json', 'client/locale/zh.json']) {
    const copy = JSON.parse(read(locale)) as { memory?: Record<string, string> }
    assert.equal(
      typeof copy.memory?.backupExportedEncryptedNotice,
      'string',
      `${locale} has the encrypted-backup notice`,
    )
    const hint = copy.memory?.backupPassphraseHint ?? ''
    assert.match(hint, /whole document|整个文档/, `${locale} says the passphrase covers the whole document`)
    assert.match(
      hint,
      /memory text|记忆文本/,
      `${locale} says the memory text is covered (not only the vault blob)`,
    )
  }
})

test('CI installs without the optional native stack', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.match(
    ci,
    /npm ci --omit=optional/,
    'CI must exercise the dependency-free branch the tests run on',
  )
})

test('package metadata excludes internal design docs from the published tarball', () => {
  const manifest = JSON.parse(read('package.json')) as { files?: string[] }
  const files = manifest.files ?? []
  assert.equal(files.includes('docs'), false, '"docs" would publish internal design documents')
  assert.ok(files.includes('docs/en'))
  assert.ok(files.includes('docs/zh'))
})

test('gitignore keeps stores, vault keys and exports out of the repository', () => {
  const ignore = read('.gitignore')
  for (const pattern of ['memory.db*', 'vault-key.json', 'exports/']) {
    assert.ok(ignore.includes(pattern), `.gitignore must ignore ${pattern}`)
  }
})

test('current docs distinguish l0 injection from l1 detail (m8)', () => {
  const files = [
    'README.md',
    'README.zh-CN.md',
    'CHANGELOG.md',
    'docs/en/configuration.md',
    'docs/zh/configuration.md',
    'docs/en/security.md',
    'docs/zh/security.md',
  ]
  for (const file of files) {
    const text = read(file)
    assert.match(text, /(?:only|只(?:渲染|包含)) `?l0`?/i, `${file} says injection renders only l0`)
    assert.match(text, /`l1`[^\n]*(?:memory_get|详情)/, `${file} directs l1 readers to memory_get/details`)
    assert.doesNotMatch(
      text,
      /(?:Only|只渲染)\s+`?l0`?\s*\/\s*`?l1`?|Summaries \(l0\/l1\) are the injected layer|`l0`\/`l1`[^\n]*automatically injected|`l0`\/`l1`[^\n]*自动注入/i,
      `${file} must not call l0/l1 the automatically injected layer`,
    )
  }
})

test('current docs describe restricted ACL defaults and scoped maintenance (B1-B3, m1)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /desktop root[^\n]*trusted|trusted desktop root/i, `${file} identifies trusted desktop roots`)
    assert.match(text, /restricted[^\n]*import\/export[^\n]*default|import\/export[^\n]*default[^\n]*restricted|no delete\/update\/import\/export capability by default/i, `${file} closes restricted capabilities by default`)
    assert.match(text, /memory_stats[^\n]*actor-visible|memory_stats[^\n]*visible to the actor/i, `${file} scopes stats to actor-visible rows`)
    assert.match(text, /memory_reindex[^\n]*root\/UI-only|root\/UI-only[^\n]*memory_reindex/i, `${file} reserves reindex for root/UI`)
    assert.match(text, /whole-store[^\n]{0,120}root\/UI-only|root\/UI-only[^\n]{0,120}whole-store/i, `${file} reserves whole-store export/reindex for root/UI`)
    assert.match(text, /memory_import[^\n]{0,180}UI\/internal-only/i, `${file} reserves import for UI/internal`)
    assert.match(text, /(?:every|all|no) model(?: actor)?[^\n]{0,180}(?:memory_import|import)|memory_import[^\n]{0,180}(?:every|all|no) model/i, `${file} refuses model import, including trusted roots`)
    assert.match(text, /memory_export[^\n]{0,120}root\/UI-only|root\/UI-only[^\n]{0,120}memory_export/i, `${file} keeps export root/UI-only`)
    assert.match(text, /(?:no model|model[^\n]*cannot|never)[^\n]*global|visibility[^\n]*global[^\n]*(?:UI|internal)/i, `${file} prevents model global-visibility promotion`)
    assert.doesNotMatch(text, /readScopes\s*[∩&]\s*writeScopes|intersection of `readScopes` and `writeScopes`/i, `${file} must not conflate read and write scopes`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /桌面 root[^\n]*(?:可信|全权)|可信桌面 root/, `${file} identifies trusted desktop roots`)
    assert.match(text, /受限 actor[^\n]*(?:默认|缺省)[^\n]*(?:import\/export|delete\/update\/import\/export)/, `${file} closes restricted capabilities by default`)
    assert.match(text, /memory_stats[^\n]*actor 可见行|memory_stats[^\n]*actor-visible/, `${file} scopes stats to actor-visible rows`)
    assert.match(text, /memory_reindex[^\n]*root\/UI|root\/UI[^\n]*memory_reindex/, `${file} reserves reindex for root/UI`)
    assert.match(text, /整库[^\n]{0,160}root\/UI/, `${file} reserves whole-store export/reindex for root/UI`)
    assert.match(text, /memory_import[^\n]{0,180}UI\/internal/i, `${file} reserves import for UI/internal`)
    assert.match(text, /(?:所有|任何|全部)模型[^\n]{0,180}(?:memory_import|导入)|memory_import[^\n]{0,180}(?:所有|任何|全部)模型/i, `${file} refuses model import, including trusted roots`)
    assert.match(text, /memory_export[^\n]{0,120}root\/UI|root\/UI[^\n]{0,120}memory_export/i, `${file} keeps export root/UI-only`)
    assert.match(text, /(?:任何模型|模型 actor|模型不能)[\s\S]{0,160}(?:global visibility|`visibility: "global"`)/, `${file} prevents model global-visibility promotion`)
    assert.doesNotMatch(text, /readScopes\s*∩\s*writeScopes|读范围会与 `writeScopes` 取交集/, `${file} must not conflate read and write scopes`)
  }
})

test('ACL docs distinguish omitted access from explicit fail-closed capability defaults (B3, M4)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /(?:desktop root[^.]{0,120}trusted|desktop roots are trusted)/i, `${file} identifies the trusted desktop root`)
    assert.match(text, /(?:no `access` configuration|when `access` is omitted|`access` is omitted)/i, `${file} limits full root access to an omitted access block`)
    assert.match(text, /project-only[^.]{0,220}(?:delete\/update\/import\/export[^.]{0,100}(?:false|off)|all four capabilities off)/i, `${file} closes all restricted capabilities by default`)
    assert.match(text, /omitted `allow\*`[^.]{0,100}false/i, `${file} fails closed for omitted explicit-access flags`)
    assert.match(text, /before and after states[^.]{0,180}`writeScopes`/i, `${file} checks writeScopes on both update states`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /桌面 root[^。]{0,120}(?:可信|全权)/, `${file} identifies the trusted desktop root`)
    assert.match(text, /(?:未配置 `access`|省略 `access`)/, `${file} limits full root access to an omitted access block`)
    assert.match(text, /project-only[^。]{0,220}(?:delete\/update\/import\/export[^。]{0,100}(?:false|关)|四项能力全部关闭)/i, `${file} closes all restricted capabilities by default`)
    assert.match(text, /省略[^。]{0,40}`allow\*`[^。]{0,60}`false`/, `${file} fails closed for omitted explicit-access flags`)
    assert.match(text, /前后状态[^。]{0,180}`writeScopes`/, `${file} checks writeScopes on both update states`)
  }
})

test('evidence and UI docs pin the final projection and decision policy (M3, M7)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /`memory_search`.{0,700}`evidenceId`.{0,300}`decisionId`.{0,300}`evidenceMatch`.{0,300}`evidenceSnippet`/i, `${file} names the complete search evidence projection`)
    assert.match(text, /never (?:the )?full provenance/i, `${file} bounds search evidence`)
    assert.match(text, /(?:Default `memory_get`|`memory_get`[^.]{0,120}by default)[^.]{0,400}`speakerEvidence`[^.]{0,200}`evidenceHistory`/i, `${file} strips all default-get evidence fields`)
    assert.match(text, /`memory_get\(\{ includeEvidence: true \}\)`/, `${file} names the explicit full-evidence path`)
    assert.match(text, /decisions are extraction-only|decisions are created only by extraction/i, `${file} keeps decision creation in extraction`)
    assert.match(text, /cannot (?:create or promote|create\/promote) (?:a row to |`fact`\/`event` to )?`decision`/i, `${file} prevents UI decision promotion`)
    assert.match(text, /machine(?:-managed)? kind/i, `${file} prevents UI machine-kind mutation`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /`memory_search`.{0,700}`evidenceId`.{0,300}`decisionId`.{0,300}`evidenceMatch`.{0,300}`evidenceSnippet`/, `${file} names the complete search evidence projection`)
    assert.match(text, /绝不返回完整 provenance/, `${file} bounds search evidence`)
    assert.match(text, /(?:默认 `memory_get`|`memory_get`[^。]{0,160}默认省略)[^。]{0,400}`speakerEvidence`[^。]{0,200}`evidenceHistory`/, `${file} strips all default-get evidence fields`)
    assert.match(text, /`memory_get\(\{ includeEvidence: true \}\)`/, `${file} names the explicit full-evidence path`)
    assert.match(text, /decision 仅由 extraction 创建/, `${file} keeps decision creation in extraction`)
    assert.match(text, /不能(?:创建或提升为|把 `fact`\/`event` 创建或提升为) `decision`/, `${file} prevents UI decision promotion`)
    assert.match(text, /机器(?:管理的)? ?kind/, `${file} prevents UI machine-kind mutation`)
  }
})

test('Vault docs use global-unicast policy and an independent DNS timeout in the request budget (M6, m6)', () => {
  for (const file of ['docs/en/security.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /global[^.]{0,80}unicast|全局[^。]{0,80}单播/i, `${file} names the global-unicast default`)
    assert.match(text, /NAT64/, `${file} names NAT64`)
    assert.match(text, /CGNAT/, `${file} names CGNAT/tailnet`)
    assert.match(text, /10[- ]second[^.]{0,80}budget|10 秒[^。]{0,80}预算/i, `${file} puts DNS preflight inside the request budget`)
    assert.match(text, /DNS[^.]{0,100}(?:own|independent) timeout race|DNS[^。]{0,100}独立的超时竞速/, `${file} gives DNS an independent timeout`)
    assert.match(text, /explicit (?:private-network(?:\/CIDR)?|private networks)|显式私网/i, `${file} requires explicit private-network exceptions`)
  }
})

test('operational docs pin empty-batch claims and bounded unload (M1, M2)', () => {
  for (const file of ['README.md', 'CHANGELOG.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /empty extraction[^.]{0,220}(?:every|each) (?:user )?turn/i, `${file} claims every turn in an empty merged batch`)
    assert.match(text, /5[- ]second[^.]{0,220}(?:drain|budget)/i, `${file} names the 5-second unload budget`)
    assert.match(text, /(?:warning|warns)[^.]{0,180}(?:defer|delayed)|defer[^.]{0,180}(?:warning|active work)/i, `${file} warns and defers close after an unload timeout`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /空抽取[^。]{0,220}(?:每个|每一) (?:user )?turn/, `${file} claims every turn in an empty merged batch`)
    assert.match(text, /5 秒[^。]{0,120}(?:drain|预算)/, `${file} names the 5-second unload budget`)
    assert.match(text, /(?:告警[^。]{0,220}(?:延迟关闭数据库|数据库也会等它们)|数据库也会等它们[^。]{0,180}(?:结束后再关闭|在途任务))/, `${file} warns and defers close after an unload timeout`)
  }
})

test('UI backup import docs preserve validated structure and immutable evidence while redacting (m9)', () => {
  for (const file of ['README.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /(?:`?importBackup`?|Import)[^.]{0,80}recursively redacts/i, `${file} documents recursive UI import redaction`)
    assert.match(text, /format-validated DEC\/EVD/i, `${file} preserves only validated structural identifiers`)
    assert.match(text, /Session\/message\/turn ids[^.]{0,120}redacted/i, `${file} redacts untrusted source identifiers`)
    for (const field of ['evidenceId', 'decisionId', 'grounding', 'evidenceHistory', 'l2']) {
      assert.ok(text.includes(`\`${field}\``), `${file} names immutable field ${field}`)
    }
    assert.match(text, /cannot be overwritten by (?:an )?import/i, `${file} prevents import from overwriting existing evidence`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /(?:`importBackup`|导入)[^。]{0,80}递归打码/, `${file} documents recursive UI import redaction`)
    assert.match(text, /格式\s*校验的 DEC\/EVD/, `${file} preserves only validated structural identifiers`)
    assert.match(text, /session\/message\/turn id[^。]{0,120}打码/, `${file} redacts untrusted source identifiers`)
    for (const field of ['evidenceId', 'decisionId', 'grounding', 'evidenceHistory', 'l2']) {
      assert.ok(text.includes(`\`${field}\``), `${file} names immutable field ${field}`)
    }
    assert.match(text, /不能被导入覆盖/, `${file} prevents import from overwriting existing evidence`)
  }
})

test('the 2026-11-29 changelog entry covers every audit finding without claiming remote CI', () => {
  const changelog = read('CHANGELOG.md')
  const start = changelog.indexOf('## 0.8.0 audit fixes — 2026-11-29')
  assert.notEqual(start, -1, 'the dated audit-fix entry exists')
  const end = changelog.indexOf('\n## ', start + 1)
  const entry = changelog.slice(start, end === -1 ? undefined : end)
  for (const id of ['B1', 'B2', 'B3', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10']) {
    assert.match(entry, new RegExp(`\\*\\*${id}:\\*\\*`), `${id} is recorded in the audit-fix entry`)
  }
  assert.match(entry, /omitted `allow\*` flags to\s+`false`/i, 'B3 records explicit-access fail-closed defaults')
  assert.match(entry, /shared\s+5-second drain budget/i, 'M2 records the bounded unload budget')
  assert.match(entry, /defers database close until active\s+work settles/i, 'M2 records delayed database close')
  assert.match(entry, /`speakerEvidence` and `evidenceHistory`/, 'M7 records the complete default-get projection')
  assert.match(entry, /recursively redacts user-controlled strings/i, 'm9 records recursive UI import redaction')
  assert.match(entry, /import-immutable/, 'm9 records immutable imported evidence')
  assert.doesNotMatch(entry, /remote CI[^\n]*(?:passed|green|succeeded)|CI[^\n]*remote[^\n]*(?:passed|green|succeeded)/i, 'the entry does not invent a remote CI result')
})

test('the 2026-11-29 recheck changelog entry records R1-R8 without claiming remote CI', () => {
  const changelog = read('CHANGELOG.md')
  const start = changelog.indexOf('## 0.8.0 recheck fixes — 2026-11-29')
  assert.notEqual(start, -1, 'the dated recheck-fix entry exists')
  const end = changelog.indexOf('\n## ', start + 1)
  const entry = changelog.slice(start, end === -1 ? undefined : end)
  for (const id of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8']) {
    assert.match(entry, new RegExp(`\\*\\*${id}:\\*\\*`), `${id} is recorded in the recheck entry`)
  }
  assert.match(entry, /memory_import[\s\S]{0,180}UI\/internal-only[\s\S]{0,180}every model actor/i, 'R1 closes model import')
  assert.match(entry, /memory_export[\s\S]{0,100}remains root\/UI-only/i, 'R1 preserves root/UI export')
  assert.match(entry, /roll back the write transaction first[\s\S]{0,100}denial audit/i, 'R2 audits lifecycle denial after rollback')
  assert.match(entry, /`?SEARCH_OUTPUT`?\s+no longer declares `provenance`/i, 'R3 removes the stale schema field')
  assert.match(entry, /delayed database-close rejection is caught/i, 'R4 catches delayed close rejection')
  assert.match(entry, /every memory\/vault tool rejects? new work/i, 'R4 guards all tools')
  assert.match(entry, /end-to-end tests? holds? extraction[\s\S]{0,80}`vaultUnlock` open/i, 'R4 records the stuck extraction and Remote E2Es')
  assert.match(entry, /subagents default to project-only/i, 'R5 records the stricter subagent default')
  assert.match(entry, /keeps the existing original evidence[\s\S]{0,160}recomputes `search_text`/i, 'R6 preserves and reindexes existing l2')
  assert.match(entry, /conflict count plus at most three ids/i, 'R6 summarizes genuine conflicts')
  assert.match(entry, /same stable `access-denied` failure/i, 'R7 unifies capability failures')
  assert.match(entry, /full `memories` table[\s\S]{0,120}JavaScript/i, 'R8 discloses the full-table JS scan')
  assert.match(entry, /known performance headroom[\s\S]{0,100}not as an implemented/i, 'R8 does not claim optimization')
  assert.doesNotMatch(entry, /remote CI[^\n]*(?:passed|green|succeeded)|CI[^\n]*remote[^\n]*(?:passed|green|succeeded)/i, 'the recheck entry does not invent a remote CI result')
})

test('current ACL docs pin UI/internal import, root/UI export, project-only subagents and access-denied (R1, R5, R7)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /memory_import[\s\S]{0,140}UI\/internal-only[\s\S]{0,180}every model actor[\s\S]{0,100}trusted/i, `${file} denies import to every model, including trusted roots`)
    assert.match(text, /memory_export[\s\S]{0,120}(?:remains|is) root\/UI-only/i, `${file} keeps export root/UI-only`)
    assert.match(text, /subagents default to project-only|subagents[^.]{0,120}default to project-only/i, `${file} states the project-only subagent default`)
    assert.match(text, /do not inherit the session's global\/user scope|rather than inheriting the session's global\/user scope/i, `${file} removes the old session-ACL inheritance claim`)
    assert.match(text, /capability refusals[\s\S]{0,140}`access-denied`/i, `${file} documents stable capability failures`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /memory_import[\s\S]{0,140}UI\/internal[\s\S]{0,180}所有模型 actor[\s\S]{0,100}可信 root/i, `${file} denies import to every model, including trusted roots`)
    assert.match(text, /memory_export[\s\S]{0,120}仍仅 root\/UI/i, `${file} keeps export root/UI-only`)
    assert.match(text, /子代理默认 project-only/i, `${file} states the project-only subagent default`)
    assert.match(text, /不再继承 session 的 global\/user scope/i, `${file} removes the old session-ACL inheritance claim`)
    assert.match(text, /能力拒绝[\s\S]{0,140}`access-denied`/, `${file} documents stable capability failures`)
  }
})

test('operational docs pin post-rollback lifecycle audits, the closed search schema and stopping guards (R2-R4)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /roll back first[\s\S]{0,140}denial audit|rolls back first[\s\S]{0,140}denial audit|refusals roll back before[\s\S]{0,140}denial audit/i, `${file} audits lifecycle refusal after rollback`)
    assert.match(text, /SEARCH_OUTPUT[\s\S]{0,160}(?:omits|deletes|no longer declares)[\s\S]{0,40}`provenance`/i, `${file} aligns the search schema with runtime`)
    assert.match(text, /every (?:`?memory_\*`?\/`?vault_\*`?|memory\/vault) tool[\s\S]{0,140}every Remote method[\s\S]{0,100}(?:rejects?|refuses?) new work/i, `${file} guards tools and Remote during stopping`)
    assert.match(text, /`memory\/stopped`/, `${file} names the Remote stopping code`)
    assert.match(text, /delayed close rejection is caught|catches a delayed close rejection/i, `${file} catches delayed close rejection`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /先回滚[\s\S]{0,140}拒绝审计/, `${file} audits lifecycle refusal after rollback`)
    assert.match(text, /SEARCH_OUTPUT[\s\S]{0,160}删除了? `provenance`/, `${file} aligns the search schema with runtime`)
    assert.match(text, /所有 (?:`?memory_\*`?\/`?vault_\*`?|memory\/vault) 工具[\s\S]{0,140}全部 Remote 方法[\s\S]{0,100}拒绝新工作/, `${file} guards tools and Remote during stopping`)
    assert.match(text, /`memory\/stopped`/, `${file} names the Remote stopping code`)
    assert.match(text, /延迟 close 的 rejection (?:会被|被)捕获|捕获延迟 close 的 rejection/, `${file} catches delayed close rejection`)
  }
  for (const file of ['README.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /activity counter[\s\S]{0,180}database close still waits/i, `${file} drains admitted tool and Remote calls`)
    assert.match(text, /end-to-end tests?[\s\S]{0,220}(?:five-second|5-second|five second)/i, `${file} records the stuck extraction and Remote E2Es`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /活动计数[\s\S]{0,180}数据库也会等它们\s*结束后再关闭/, `${file} drains admitted tool and Remote calls`)
    assert.match(text, /挂起抽取与 `vaultUnlock`[\s\S]{0,160}E2E/, `${file} records the stuck extraction and Remote E2Es`)
  }
})

test('backup docs pin redacted-merge equivalence, retained l2 and genuine conflict reporting (R6)', () => {
  for (const file of ['README.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /incoming `l2` (?:equal to|equals) `redactSecrets\(existing\.l2\)`/i, `${file} names the redaction-only equivalence`)
    assert.match(text, /keeps? (?:the )?existing `l2`[\s\S]{0,140}recomputes? `search_text`/i, `${file} retains and reindexes existing evidence`)
    assert.match(text, /other fields (?:may|can|still) update|may update other fields/i, `${file} still applies non-evidence updates`)
    assert.match(text, /repeating that import is a no-op/i, `${file} records idempotent redacted merge`)
    assert.match(text, /genuine `l2` conflicts roll back[\s\S]{0,180}at most three ids/i, `${file} rolls back and summarizes real conflicts`)
    assert.match(text, /never (?:stored or incoming )?evidence (?:text|bodies) or secrets/i, `${file} keeps conflict errors value-free`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /incoming `l2` (?:恰好)?等于 `redactSecrets\(existing\.l2\)`/, `${file} names the redaction-only equivalence`)
    assert.match(text, /保留 existing `l2`[\s\S]{0,140}重算 `search_text`/, `${file} retains and reindexes existing evidence`)
    assert.match(text, /其他字段仍可更新/, `${file} still applies non-evidence updates`)
    assert.match(text, /重复导入成为 no-op/, `${file} records idempotent redacted merge`)
    assert.match(text, /真正的 `l2` 冲突会回滚整单[\s\S]{0,180}最多 3 个 id/, `${file} rolls back and summarizes real conflicts`)
    assert.match(text, /不包含\s*(?:已有或 incoming )?证据正文或 secret/, `${file} keeps conflict errors value-free`)
  }
})

test('stats docs disclose the restricted full-table JavaScript scan as known performance headroom (R8)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /full(?: `memories`)? table[\s\S]{0,120}(?:JavaScript|JS)/i, `${file} discloses the restricted scan`)
    assert.match(text, /known performance headroom|known-unoptimized|not query-optimized/i, `${file} labels the performance remainder`)
    assert.doesNotMatch(text, /restricted stats[^.]{0,120}(?:SQL|query)[- ]optimized/i, `${file} does not claim a stats optimization`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /(?:整个 `memories` 表|全表)[\s\S]{0,120}JS/, `${file} discloses the restricted scan`)
    assert.match(text, /已知性能余量|已知未优化|尚未做查询优化/, `${file} labels the performance remainder`)
    assert.doesNotMatch(text, /受限 stats[^。]{0,120}(?:SQL|查询)[- ]?优化(?:完成|已实现)/, `${file} does not claim a stats optimization`)
  }
})

test('the 2026-11-29 final polish changelog entry records R9-R11 and pinMode without claiming remote CI', () => {
  const changelog = read('CHANGELOG.md')
  const start = changelog.indexOf('## 0.8.0 final polish — 2026-11-29')
  assert.notEqual(start, -1, 'the dated final-polish entry exists')
  const end = changelog.indexOf('\n## ', start + 1)
  const entry = changelog.slice(start, end === -1 ? undefined : end)
  for (const id of ['R9', 'R10', 'R11']) {
    assert.match(entry, new RegExp(`\\*\\*${id}:\\*\\*`), `${id} is recorded in the final-polish entry`)
  }
  assert.match(entry, /\*\*pinMode:\*\*/, 'pinMode is recorded in the final-polish entry')
  const flat = entry.replace(/\s+/g, ' ')
  assert.match(flat, /tool description[\s\S]{0,120}UI\/internal-only[\s\S]{0,160}every model actor/i, 'R9 pins the model-visible description contract')
  assert.match(flat, /leaf-wise to `grounding` and `evidenceHistory`/i, 'R10 extends the equivalence leaf-wise to the immutable evidence fields')
  assert.match(flat, /genuine tampering is still rejected/i, 'R10 keeps refusing real tampering')
  assert.match(flat, /redaction rewrote metadata on N rows/, 'R11 names the value-free rewrite warning')
  assert.match(flat, /repeated no-op import reports no warning/i, 'R11 stays silent on a repeated no-op')
  assert.match(flat, /`pin_mode` NULL[\s\S]{0,160}repeated merge is a no-op/i, 'pinMode keeps the machine exemption NULL and idempotent')
  assert.match(flat, /legacy `pinned` row without a mode still lands as `decaying`/i, 'pinMode keeps the legacy decaying default')
  assert.match(flat, /irreversible/i, 'the entry says redaction cannot be undone')
  assert.match(flat, /project rescan/i, 'the entry names the project_index rebuild path')
  assert.match(flat, /memory_reindex/, 'the entry names the vector recovery path')
  assert.match(flat, /fresh unredacted merge skipped every row/i, 'the production-copy baseline is recorded')
  assert.match(flat, /updated: 3470[\s\S]{0,120}redaction rewrote metadata on 3470 rows/, 'the first redacted merge counts are recorded')
  assert.match(flat, /repeated redacted merge skipped every row and reported no warning/i, 'the repeated redacted merge is recorded as a silent no-op')
  assert.doesNotMatch(entry, /remote CI[^\n]*(?:passed|green|succeeded)|CI[^\n]*remote[^\n]*(?:passed|green|succeeded)/i, 'the final-polish entry does not invent a remote CI result')
})

test('current docs state the model-visible memory_import description contract (R9)', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /tool description[\s\S]{0,80}UI\/internal-only/i, `${file} says the tool description declares UI/internal-only`)
    assert.match(text, /tool description[\s\S]{0,160}`access-denied`/i, `${file} says the description states the access-denied refusal`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /工具描述[\s\S]{0,60}UI\/internal/, `${file} says the tool description declares UI/internal-only`)
    assert.match(text, /工具描述[\s\S]{0,120}`access-denied`/, `${file} says the description states the access-denied refusal`)
  }
})

test('backup docs pin leaf-wise evidence equivalence, the rewrite warning and the recovery paths (R10, R11)', () => {
  for (const file of ['README.md', 'docs/en/security.md', 'docs/en/configuration.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /leaf-wise[\s\S]{0,60}`grounding`[\s\S]{0,10}`evidenceHistory`/i, `${file} extends the redaction-only equivalence leaf-wise`)
    assert.match(text, /genuine tampering is still rejected/i, `${file} keeps refusing real tampering`)
    assert.match(text, /redaction rewrote metadata on N rows/, `${file} names the value-free rewrite warning`)
    assert.match(text, /repeated no-op import reports no warning/i, `${file} stays silent on a repeated no-op`)
    assert.match(text, /irreversible|one-way/i, `${file} says redaction cannot be undone`)
    assert.match(text, /`sessionId`\/message\/turn ids[\s\S]{0,120}cannot be recovered/i, `${file} says redacted source ids are unrecoverable`)
    assert.match(text, /`project_index`[\s\S]{0,120}rescan/i, `${file} says project_index rows are rebuilt by a rescan`)
    assert.match(text, /`l0`\/`l1`[\s\S]{0,120}clears? the stored vector/i, `${file} says l0/l1 redaction can clear the vector`)
    assert.match(text, /memory_reindex/, `${file} names memory_reindex as the vector recovery path`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/security.md', 'docs/zh/configuration.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /逐叶[\s\S]{0,60}`grounding`[\s\S]{0,10}`evidenceHistory`/, `${file} extends the redaction-only equivalence leaf-wise`)
    assert.match(text, /真实篡改仍(?:会)?被拒绝/, `${file} keeps refusing real tampering`)
    assert.match(text, /redaction rewrote metadata on N rows/, `${file} names the value-free rewrite warning`)
    assert.match(text, /重复(?:的)? no-op 导入不产生(?:该)?告警/, `${file} stays silent on a repeated no-op`)
    assert.match(text, /打码不可恢复|单向/, `${file} says redaction cannot be undone`)
    assert.match(text, /`sessionId`\/message\/turn id[\s\S]{0,120}(?:无法|不可)[\s\S]{0,12}(?:找回|恢复)/, `${file} says redacted source ids are unrecoverable`)
    assert.match(text, /`project_index`[\s\S]{0,120}重扫/, `${file} says project_index rows are rebuilt by a rescan`)
    assert.match(text, /`l0`\/`l1`[\s\S]{0,120}清空已存向量/, `${file} says l0/l1 redaction can clear the vector`)
    assert.match(text, /memory_reindex/, `${file} names memory_reindex as the vector recovery path`)
  }
})

test('docs pin the machine pinMode exemption, the idempotent merge and the legacy decaying default', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /`project_index`[\s\S]{0,12}`thread_digest`/, `${file} names both machine kinds`)
    assert.match(text, /dream exemption, not a user pin/i, `${file} calls the machine pin a dream exemption`)
    assert.match(text, /`pin_mode` NULL[\s\S]{0,160}repeated merge is a no-op/i, `${file} keeps machine pin_mode NULL and the merge idempotent`)
    assert.match(text, /legacy `pinned` row without a mode still lands as `decaying`/i, `${file} keeps the legacy decaying default`)
  }
  for (const file of ['README.zh-CN.md', 'docs/zh/configuration.md', 'docs/zh/security.md']) {
    const text = read(file).replace(/\s+/g, ' ')
    assert.match(text, /`project_index`[\s\S]{0,12}`thread_digest`/, `${file} names both machine kinds`)
    assert.match(text, /梦境豁免而非用户 pin/, `${file} calls the machine pin a dream exemption`)
    assert.match(text, /`pin_mode` NULL[\s\S]{0,160}重复 merge[\s\S]{0,20}no-op/, `${file} keeps machine pin_mode NULL and the merge idempotent`)
    assert.match(text, /legacy `pinned` 行没有 mode 时仍按 `decaying` 落地/, `${file} keeps the legacy decaying default`)
  }
})

