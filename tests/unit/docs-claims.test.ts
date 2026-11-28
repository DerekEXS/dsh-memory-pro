/**
 * Documentation/implementation consistency tests for the published tree.
 *
 * The release copy excludes internal design notes, so these tests read only the shipped user docs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relative}`, import.meta.url)), 'utf8')
}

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
      assert.equal(text.includes(claim), false, `${file} claims ${claim}, but only dpapi/passphrase/memory exist`)
    }
  }
})

test('user docs describe the real protector matrix and the non-Windows fallback', () => {
  assert.match(read('README.md'), /DPAPI/)
  assert.match(read('README.zh-CN.md'), /DPAPI/)
  for (const file of ['docs/en/security.md', 'docs/zh/security.md']) {
    assert.match(read(file), /DPAPI/)
    assert.match(read(file), /passphrase/i)
  }
})

test('user docs point at memory_reindex instead of promising automatic vector rebuilds', () => {
  for (const file of ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'docs/en/security.md', 'docs/zh/security.md']) {
    assert.match(read(file), /memory_reindex/, `${file} must tell the user how to rebuild vectors`)
  }
})

test('user docs document the export path confinement and the empty-passphrase rule', () => {
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = read(file)
    assert.match(text, /path-not-allowed/)
    assert.match(text, /exports\//)
  }
})

test('user docs state the Node 22.5 limitations and the non-blocking CI probe', () => {
  const installation = read('docs/en/installation.md')
  assert.match(installation, /type stripping/i)
  assert.match(installation, /node:sqlite/)
  const readme = read('README.md')
  assert.match(readme, /continue-on-error/)
  assert.match(readme, /22\.5/)
})

test('user docs state model import is UI/internal-only and refused with access-denied', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file)
    assert.match(text, /UI\/internal-only/, `${file} declares the import boundary`)
    assert.match(text, /access-denied/, `${file} names the refusal code`)
  }
})

test('user docs distinguish l0 injection from l1 detail', () => {
  for (const file of ['README.md', 'docs/en/configuration.md', 'docs/en/security.md']) {
    const text = read(file)
    assert.match(text, /only `l0`|renders only|l0`?.*inject/i, `${file} bounds injection to l0`)
    assert.match(text, /memory_get/, `${file} points l1 readers at memory_get`)
  }
})

test('user docs describe redacted restore reporting and immutable evidence', () => {
  for (const file of ['README.md', 'docs/en/security.md']) {
    const text = read(file)
    assert.match(text, /redaction rewrote metadata on N rows/, `${file} reports redaction rewrites`)
    assert.match(text, /immutable/, `${file} keeps evidence immutable`)
  }
})

test('package metadata excludes internal design docs from the published tarball', () => {
  const manifest = JSON.parse(read('package.json')) as { files?: string[] }
  const files = manifest.files ?? []
  assert.equal(files.includes('docs'), false)
  assert.ok(files.includes('docs/en'))
  assert.ok(files.includes('docs/zh'))
  assert.equal(files.includes('tests'), false)
})

test('CI installs without the optional native stack', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, /npm ci --omit=optional/)
})

test('the changelog records the 0.8.0 behavior changes without remote CI claims', () => {
  const changelog = read('CHANGELOG.md')
  assert.match(changelog, /## 0\.8\.0/)
  assert.match(changelog, /UI\/internal-only/)
  assert.match(changelog, /pin_mode/)
  assert.doesNotMatch(changelog, /remote CI[^\n]*(?:passed|green|succeeded)/i)
})
