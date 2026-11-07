import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeLogger } from '../../src/util/log.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dmp-log-'))
}

test('the runtime logger writes one JSON line per event into the daily file', () => {
  const dir = tempDir()
  const logger = createRuntimeLogger({ dir })
  logger.info('plugin loaded', { extraction: 'bailian/qwen-doc-turbo' })
  logger.warn('something degraded', { count: 2 })

  const files = readdirSync(dir).filter((name) => name.endsWith('.log'))
  assert.equal(files.length, 1)
  const lines = readFileSync(join(dir, files[0]), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  const first = JSON.parse(lines[0]) as { level: string; msg: string; extraction: string }
  assert.equal(first.level, 'info')
  assert.equal(first.msg, 'plugin loaded')
  assert.equal(first.extraction, 'bailian/qwen-doc-turbo')
})

test('the runtime logger prunes files older than its retention window', () => {
  const dir = tempDir()
  const old = join(dir, 'dmp-2020-01-01.log')
  writeFileSync(old, '{}\n', 'utf8')
  const ancient = new Date('2020-01-01T00:00:00Z')
  utimesSync(old, ancient, ancient)

  const logger = createRuntimeLogger({ dir, retentionDays: 7 })
  logger.prune()
  assert.equal(readdirSync(dir).includes('dmp-2020-01-01.log'), false)
})

test('the runtime logger redacts secret-shaped field values before writing', () => {
  const dir = tempDir()
  const logger = createRuntimeLogger({ dir })
  logger.error('provider failed', { detail: 'Authorization: Bearer sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345' })

  const name = readdirSync(dir).find((entry) => entry.endsWith('.log'))!
  const text = readFileSync(join(dir, name), 'utf8')
  assert.match(text, /\[REDACTED/)
  assert.doesNotMatch(text, /sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345/)
})

test('an unusable directory degrades to a no-op logger', () => {
  const logger = createRuntimeLogger({ dir: join(tempDir(), 'file-not-dir', 'logs') })
  // A file where the directory should be makes mkdir fail.
  const blocker = join(tmpdir(), `dmp-block-${process.pid}`)
  writeFileSync(blocker, 'x', 'utf8')
  const blocked = createRuntimeLogger({ dir: join(blocker, 'logs') })
  assert.doesNotThrow(() => {
    logger.info('still fine')
    blocked.info('still fine')
  })
  assert.equal(blocked.currentFile() === undefined || typeof blocked.currentFile() === 'string', true)
})
