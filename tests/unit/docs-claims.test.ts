/**
 * Documentation/implementation consistency tests.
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

test('the Vault backup import refuses an oversized file before reading it', () => {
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

test('the changelog does not deny the shipped optional cold mirror', () => {
  const changelog = read('CHANGELOG.md')
  assert.doesNotMatch(
    changelog,
    /cold-pool vector index is not part of this release/i,
    'the cold mirror is wired and documented, just disabled by default',
  )
  assert.match(changelog, /cold-pool vector index[^\n]*wired|wired[^\n]*cold-pool vector index/i)
  assert.match(changelog, /disabled by default/i)
  assert.match(changelog, /@lancedb\/lancedb/)
})

test('the configuration docs describe the real l3FallbackThreshold and batchSize semantics', () => {
  for (const file of ['docs/en/configuration.md', 'docs/zh/configuration.md']) {
    const text = read(file)
    const threshold = text.split('\n').find((line) => line.includes('`l3FallbackThreshold`'))
    assert.ok(threshold, `${file} documents l3FallbackThreshold`)
    assert.match(threshold, /L2/, `${file} says l3FallbackThreshold cuts L2`)
    assert.match(threshold, /absolute signal|绝对信号门|绝对信号/i, `${file} says L3 uses an absolute gate`)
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
  assert.equal(files.includes('docs'), false, '"docs" would publish the whole docs tree')
  assert.ok(files.includes('docs/en'))
  assert.ok(files.includes('docs/zh'))
})

test('gitignore keeps stores, vault keys and exports out of the repository', () => {
  const ignore = read('.gitignore')
  for (const pattern of ['memory.db*', 'vault-key.json', 'exports/']) {
    assert.ok(ignore.includes(pattern), `.gitignore must ignore ${pattern}`)
  }
})
