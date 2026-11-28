import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../../src/config.ts'

test('Config resolves the design defaults for every group', () => {
  const config = Config({})

  assert.equal(config.dataDir, '')
  assert.equal(config.write.projectOnly, false)
  assert.equal(config.write.source, '')
  assert.deepEqual(config.access, {
    readScopes: ['global', 'user', 'project'],
    writeScopes: ['global', 'user', 'project'],
    allowDelete: true,
    allowUpdate: true,
    allowImport: true,
    allowExport: true,
  })
  assert.equal(config.injection.enabled, true)
  assert.equal(config.injection.injectMaxTokens, 1200)
  assert.equal(config.injection.l1MaxItems, 12)
  assert.equal(config.injection.l1MaxTokens, 1200)
  assert.equal(config.injection.order, 100)
  assert.equal(config.injection.subagentIncludeUser, false)
  assert.equal(config.tiers.l1IdleDays, 7)
  assert.equal(config.tiers.l2IdleDays, 30)
  assert.equal(config.tiers.promoteHits, 3)
  assert.equal(config.tiers.promoteWindowDays, 30)
  assert.equal(config.tiers.l3ReviveWindowDays, 30)
  assert.equal(config.tiers.hitDedupWindowMinutes, 30)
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
  assert.equal(config.extraction.minNewMessages, 2)
  assert.equal('thinking' in config.extraction, false)
  assert.equal('captureAssistant' in config.extraction, false)
  assert.equal(config.extraction.dedupThreshold, 0.7)
  assert.equal(config.extraction.dedupTopK, 3)
  assert.equal(config.extraction.admission.minImportance, 0)
  assert.equal(config.extraction.admission.minConfidence, 0)
  assert.equal(config.extraction.admission.minTextLength, 4)
  assert.equal(config.extraction.debounceMs, 3000)
  assert.equal(config.extraction.maxCandidates, 5)
  assert.equal(config.vault.enabled, true)
  assert.equal(config.vault.autoCapture, true)
  assert.equal(config.vault.keyProtector, 'auto')
  assert.equal(config.vault.autoLockMinutes, 15)
  assert.equal(config.vault.maxEntryBytes, 65536)
  assert.equal('passphraseCacheHours' in config.vault, false)
  assert.equal('revealRequiresApproval' in config.vault, false)
  assert.equal('useAllowlistRequired' in config.vault, false)
  assert.equal(config.dream.enabled, true)
  assert.equal(config.dream.dailyAt, '04:00')
  assert.equal(config.dream.idleMinutes, 15)
  assert.equal(config.dream.hitRetentionDays, 180)
  assert.equal(config.dream.vacuumEveryDays, 7)
  assert.equal(config.dream.llmMaxCalls, 20)
  assert.equal(config.dream.llmMaxTokens, 60000)
  assert.equal(config.dream.semantic.mode, 'extraction')
  assert.equal(config.dream.semantic.batchSize, 10)
  assert.equal(config.dream.semantic.maxRows, 500)
  assert.equal(config.dream.semantic.maxMerges, 10)
  assert.equal(config.dream.semantic.mergeThreshold, 0.9)
  assert.equal(config.dream.semantic.summaryMaxChars, 2000)
  assert.equal(config.retrieval.decayHalfLifeDays, 30)
  assert.equal(config.retrieval.importanceWeight, 0.2)
  assert.equal(config.retrieval.mmrLambda, 0.7)
  assert.equal(config.retrieval.minVectorSimilarity, 0.2)
  assert.equal(config.retrieval.candidateLimit, 50)
  assert.equal(config.retrieval.topK, 20)
  assert.deepEqual(config.retrieval.cold, {
    enabled: false,
    backend: 'auto',
    table: 'memories',
    maxEntries: 20000,
  })
  assert.equal(config.project.enabled, true)
  assert.equal(config.project.maxFiles, 500)
  assert.equal(config.project.maxFileBytes, 524288)
  assert.equal(config.project.gitignore, true)
  assert.deepEqual(config.project.ignoreDirs, [
    '.git',
    'node_modules',
    '.next',
    '.cache',
    'coverage',
    '__pycache__',
    '.venv',
    'tmp',
    'temp',
    '.tmp',
    '.temp',
    '.runs',
    '.paperclip',
  ])
  assert.ok(!config.project.ignoreDirs.includes('dist'), 'build output is not skipped by default')
  assert.ok(!config.project.ignoreDirs.includes('vendor'))
  assert.equal(config.project.projectMaxTokens, 600)
  assert.equal(config.project.refreshMinutes, 30)
  assert.deepEqual(config.project.docNames, ['AGENTS.md', 'CLAUDE.md', 'README.md'])
})

test('Config resolves project overrides while keeping the sibling defaults', () => {
  const config = Config({
    project: { maxFiles: 20, gitignore: false, docNames: ['AGENTS.md'], ignoreDirs: ['generated'] },
  })

  assert.equal(config.project.maxFiles, 20)
  assert.equal(config.project.gitignore, false)
  assert.deepEqual(config.project.docNames, ['AGENTS.md'])
  assert.deepEqual(config.project.ignoreDirs, ['generated'])
  assert.equal(config.project.maxFileBytes, 524288)
  assert.equal(config.project.projectMaxTokens, 600)
  assert.equal(config.project.refreshMinutes, 30)
  assert.equal(config.project.enabled, true)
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

test('Config resolves admission defaults below a partial extraction override', () => {
  const config = Config({ extraction: { dedupTopK: 5, admission: { minImportance: 0.5 } } })

  assert.equal(config.extraction.dedupTopK, 5)
  assert.equal(config.extraction.admission.minImportance, 0.5)
  assert.equal(config.extraction.admission.minConfidence, 0)
  assert.equal(config.extraction.admission.minTextLength, 4)
  assert.equal(config.extraction.maxCandidates, 5)
})

test('Config resolves vault overrides while keeping the sibling defaults', () => {
  const config = Config({
    vault: { keyProtector: 'passphrase', autoLockMinutes: 0, maxEntryBytes: 4096 },
  })

  assert.equal(config.vault.keyProtector, 'passphrase')
  assert.equal(config.vault.autoLockMinutes, 0)
  assert.equal(config.vault.maxEntryBytes, 4096)
  assert.equal(config.vault.enabled, true)
  assert.equal(config.vault.autoCapture, true)
  assert.equal('passphraseCacheHours' in config.vault, false)
  assert.equal('revealRequiresApproval' in config.vault, false)
  assert.equal('useAllowlistRequired' in config.vault, false)
})

test('Config resolves cold-index overrides while keeping the sibling defaults', () => {
  const config = Config({
    retrieval: {
      cold: { enabled: true, backend: 'lancedb', table: 'vectors', maxEntries: 10 },
    },
  })

  assert.equal(config.retrieval.cold.enabled, true)
  assert.equal(config.retrieval.cold.backend, 'lancedb')
  assert.equal(config.retrieval.cold.table, 'vectors')
  assert.equal(config.retrieval.cold.maxEntries, 10)
  assert.equal(config.retrieval.topK, 20)
  assert.equal(config.retrieval.minVectorSimilarity, 0.2)
})

test('Config accepts maxEntries 0 as "do not sync the mirror"', () => {
  const config = Config({ retrieval: { cold: { enabled: true, maxEntries: 0 } } })

  assert.equal(config.retrieval.cold.maxEntries, 0)
})

test('Config resolves the dream semantic mode in three tiers and rejects others', () => {
  assert.equal(Config({}).dream.semantic.mode, 'extraction')
  assert.equal(
    Config({ dream: { semantic: { mode: 'session' } } }).dream.semantic.mode,
    'session',
  )
  assert.equal(Config({ dream: { semantic: { mode: 'off' } } }).dream.semantic.mode, 'off')
  // `as never`: an invalid value on purpose; the schema must reject it at run time.
  assert.throws(() => Config({ dream: { semantic: { mode: 'nope' } } } as never))
})

test('Config resolves access overrides without changing the legacy write shorthand', () => {
  const config = Config({
    write: { projectOnly: true, source: 'acp' },
    access: {
      readScopes: ['project'],
      writeScopes: ['project'],
      allowDelete: false,
      allowUpdate: false,
      allowImport: false,
      allowExport: false,
    },
  })

  assert.equal(config.write.projectOnly, true)
  assert.equal(config.write.source, 'acp')
  assert.deepEqual(config.access, {
    readScopes: ['project'],
    writeScopes: ['project'],
    allowDelete: false,
    allowUpdate: false,
    allowImport: false,
    allowExport: false,
  })
  assert.equal(config.injection.decisions.enabled, false)
  assert.equal(config.injection.decisions.minScore, 0.35)
  assert.equal('threadIdleHours' in config.injection, false)
  assert.throws(() => Config({ access: { readScopes: ['thread'] } } as never))
})

test('Config fails closed for omitted capabilities in an explicit access block', () => {
  const config = Config({ access: { readScopes: ['project'], writeScopes: ['project'] } })
  assert.deepEqual(config.access, {
    readScopes: ['project'],
    writeScopes: ['project'],
    allowDelete: false,
    allowUpdate: false,
    allowImport: false,
    allowExport: false,
  })
  assert.deepEqual(Config({ access: {} }).access, {
    readScopes: ['global', 'user', 'project'],
    writeScopes: ['global', 'user', 'project'],
    allowDelete: false,
    allowUpdate: false,
    allowImport: false,
    allowExport: false,
  })
})

test('Config keeps removed keys visible so the loader can warn instead of silently accepting them', () => {
  const config = Config({
    injection: { threadIdleHours: 2 },
    extraction: { thinking: true, captureAssistant: true },
    vault: { passphraseCacheHours: 4, revealRequiresApproval: false, useAllowlistRequired: false },
  })

  assert.equal((config.injection as Record<string, unknown>).threadIdleHours, 2)
  assert.equal((config.extraction as Record<string, unknown>).thinking, true)
  assert.equal((config.extraction as Record<string, unknown>).captureAssistant, true)
  assert.equal((config.vault as Record<string, unknown>).passphraseCacheHours, 4)
  assert.equal((config.vault as Record<string, unknown>).revealRequiresApproval, false)
  assert.equal((config.vault as Record<string, unknown>).useAllowlistRequired, false)
})

test('Config keeps a legacy dream.semantic.enabled key so the loader can warn about it', () => {
  // The schema does not map the old key: it stays on the resolved object so
  // `apply` can report the deprecated key, but it never overrides `mode`.
  const config = Config({ dream: { semantic: { enabled: false } } })

  assert.equal('enabled' in config.dream.semantic, true)
  assert.equal(config.dream.semantic.mode, 'extraction')
})
