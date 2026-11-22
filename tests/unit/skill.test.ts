/**
 * The `memory-recall` skill is the discoverable half of recall: every `broad`
 * memory has no automatic injection channel, so if the catalog never mentions
 * searching, the agent has no reason to look. These tests pin both halves —
 * the shipped file parses, and mounting the plugin actually registers it on the
 * Host skill registry.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../../src/index.ts'
import { Config } from '../../src/config.ts'

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const createdDirs: string[] = []

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pro-skill-'))
  createdDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of createdDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A still-open handle on Windows is not a test failure.
    }
  }
})

test('the shipped memory-recall skill has the frontmatter the registry requires', () => {
  const raw = readFileSync(join(root, 'skills', 'memory-recall', 'SKILL.md'), 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  assert.notEqual(match, null, 'the file starts with a frontmatter block')

  const fields = Object.fromEntries(
    match![1]!
      .split(/\r?\n/)
      .map((line) => /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line))
      .filter((pair): pair is RegExpExecArray => pair !== null)
      .map((pair) => [pair[1]!, pair[2]!.trim()]),
  )
  assert.equal(fields['name'], 'memory-recall', 'the name is the kebab-case directory name')
  assert.ok(
    (fields['description'] ?? '').length > 40,
    'the description is long enough to tell a reader when to load it',
  )

  const body = match![2]!
  assert.ok(body.length > 500, 'the body carries the actual instructions, not a stub')
  for (const trigger of ['Before retrying', 'unfamiliar', 'refers to the past', 'assuming']) {
    assert.ok(body.includes(trigger), `the body names the trigger: ${trigger}`)
  }
  assert.ok(body.includes('pool: "cold"'), 'the body explains how to reach cold storage')
  assert.ok(body.includes('reference data'), 'the body keeps memory subordinate to observation')
})

test('mounting the plugin registers the skill on the Host skill registry', () => {
  const skills: Record<string, unknown>[] = []
  const disposers: Array<() => void> = []
  const ctx = {
    effect(effect: () => () => void) {
      disposers.push(effect())
      return () => {}
    },
    get(name: string) {
      if (name === 'skills') {
        return {
          register(skill: Record<string, unknown>) {
            skills.push(skill)
            return () => {}
          },
        }
      }
      if (name === 'commands') return undefined
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
    on() {
      return () => {}
    },
    tools: { register() {} },
    systemPrompt: { section() { return () => {} } },
  } as never

  apply(ctx, Config({ dataDir: makeDataDir(), embedding: { enabled: false } }))

  assert.equal(skills.length, 1, 'exactly one skill is registered')
  const skill = skills[0]!
  assert.equal(skill.name, 'memory-recall')
  assert.equal(skill.provider, 'dsh-memory-pro')
  assert.equal(skill.invocation, 'model')
  assert.equal(typeof skill.content, 'string')
  assert.ok(String(skill.content).includes('When to search'), 'the registered content is the body')
  const resourceBase = skill.resourceBase as { kind?: string; path?: string } | undefined
  assert.equal(resourceBase?.kind, 'directory')
  assert.ok(
    String(resourceBase?.path ?? '').endsWith(join('skills', 'memory-recall')),
    'relative references resolve against the skill directory',
  )

  for (const dispose of disposers) dispose()
})

test('a missing skills service does not stop the plugin from mounting', () => {
  const ctx = {
    effect(effect: () => () => void) {
      effect()
      return () => {}
    },
    get() {
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
    on() {
      return () => {}
    },
    tools: { register() {} },
    systemPrompt: { section() { return () => {} } },
  } as never

  // No throw: a host without the skill registry still gets tools and prompt text.
  apply(ctx, Config({ dataDir: makeDataDir(), embedding: { enabled: false } }))
})
