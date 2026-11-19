import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { projectKeyOf } from '../../src/project/index.ts'
import { normalizeProjectKey } from '../../src/util/project-key.ts'

const createdDirs: string[] = []

after(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
})

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-key-'))
  createdDirs.push(dir)
  return dir
}

test('normalizeProjectKey collapses every spelling of one Windows path to a single key', () => {
  assert.equal(normalizeProjectKey('E:\\Repo\\'), 'e:/Repo')
  assert.equal(normalizeProjectKey('E:/Repo'), 'e:/Repo')
  assert.equal(normalizeProjectKey('e:/Repo/'), 'e:/Repo')
  assert.equal(normalizeProjectKey('E://Repo//'), 'e:/Repo')
  assert.equal(normalizeProjectKey('E:\\Repo\\.'), 'e:/Repo', 'dot segments are removed')
  assert.equal(normalizeProjectKey('E:\\'), 'e:', 'a drive root loses its trailing slash')
  assert.equal(normalizeProjectKey('e:'), 'e:', 'an already normalized drive root is stable')
})

test('normalizeProjectKey resolves a relative root against the working directory', () => {
  const keyOf = (path: string): string =>
    resolve(path)
      .replaceAll('\\', '/')
      .replace(/^([A-Za-z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`)
  assert.equal(normalizeProjectKey('relative/repo'), keyOf('relative/repo'))
  assert.equal(normalizeProjectKey('./'), keyOf('.'))
})

test('normalizeProjectKey is idempotent for absolute project roots', () => {
  const root = makeDir()
  const key = normalizeProjectKey(root)
  const expected = resolve(root)
    .replaceAll('\\', '/')
    .replace(/^([A-Za-z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`)
  assert.equal(key, expected)
  assert.equal(normalizeProjectKey(key), key)
  assert.equal(normalizeProjectKey(`${key}/`), key)
  if (process.platform === 'win32') {
    // A leading backslash marks an absolute path only on Windows; on POSIX it
    // is an ordinary relative name, so `resolve()` would prefix the cwd. The
    // Windows drive-letter spelling is covered platform-independently below.
    assert.equal(normalizeProjectKey(key.replaceAll('/', '\\')), key)
  }
})

test('normalizeProjectKey lowercases only the drive letter and keeps the rest of the path case', () => {
  assert.equal(normalizeProjectKey('E:\\Repo\\Sub'), 'e:/Repo/Sub')
  const root = makeDir()
  const key = normalizeProjectKey(join(root, 'MixedCase'))
  assert.ok(key.endsWith('/MixedCase'), key)
})

test('normalizeProjectKey rejects an empty root instead of deriving a bogus key', () => {
  assert.throws(() => normalizeProjectKey(''), /project root/i)
  assert.throws(() => normalizeProjectKey('   '), /project root/i)
})

test('projectKeyOf delegates to the shared normalizeProjectKey', () => {
  const root = makeDir()
  assert.equal(projectKeyOf(root), normalizeProjectKey(root))
  assert.equal(projectKeyOf('E:\\Repo\\'), normalizeProjectKey('E:\\Repo\\'))
})
