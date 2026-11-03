import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../../src/config.ts'

test('Config resolves the design defaults for every group', () => {
  const config = Config({})

  assert.equal(config.dataDir, '')
  assert.equal(config.injection.enabled, true)
  assert.equal(config.injection.injectMaxTokens, 1200)
  assert.equal(config.injection.l1MaxItems, 12)
  assert.equal(config.injection.order, 100)
  assert.equal(config.injection.subagentIncludeUser, false)
  assert.equal(config.tiers.l1IdleDays, 7)
  assert.equal(config.tiers.l2IdleDays, 30)
  assert.equal(config.tiers.promoteHits, 3)
  assert.equal(config.tiers.forgetAfterDays, 90)
  assert.equal(config.embedding.enabled, true)
  assert.equal(config.embedding.protocol, 'openai-compatible')
  assert.equal(config.embedding.dimensions, 1024)
  assert.equal(config.embedding.batchSize, 16)
  assert.equal(config.embedding.timeoutMs, 20000)
  assert.equal(config.rerank.enabled, true)
  assert.equal(config.rerank.topN, 20)
  assert.equal(config.rerank.blendWeight, 0.6)
  assert.equal(config.extraction.enabled, true)
  assert.equal(config.extraction.model, 'session')
  assert.equal(config.extraction.maxInputTokens, 6000)
  assert.equal(config.extraction.dedupThreshold, 0.7)
  assert.equal(config.vault.enabled, true)
  assert.equal(config.vault.autoCapture, true)
  assert.equal(config.vault.revealRequiresApproval, true)
  assert.equal(config.dream.enabled, true)
  assert.equal(config.dream.dailyAt, '04:00')
  assert.equal(config.dream.idleMinutes, 15)
})

test('Config keeps sibling defaults when one group is partially overridden', () => {
  const config = Config({ embedding: { model: 'text-embedding-v4' } })

  assert.equal(config.embedding.model, 'text-embedding-v4')
  assert.equal(config.embedding.dimensions, 1024)
  assert.equal(config.embedding.enabled, true)
  assert.equal(config.rerank.enabled, true)
  assert.equal(config.vault.autoCapture, true)
  assert.equal(config.tiers.l1IdleDays, 7)
})
