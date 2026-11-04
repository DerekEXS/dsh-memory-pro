import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  replaceSecrets,
  scanSecrets,
  type AutoCaptureHook,
} from '../../src/util/redact.ts'

/** One OpenAI-style project key. */
const OPENAI = 'sk-proj-abcdefghijklmnop1234'

/** One classic GitHub token. */
const GITHUB = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

/** One fine-grained GitHub token. */
const GITHUB_PAT = 'github_pat_11ABCDEFG0123456789abcdefghijklmnopqrstuvwxyz0123456789'

/** One AWS access key id. */
const AWS = 'AKIAIOSFODNN7EXAMPLE'

/** One Slack bot token. */
const SLACK = 'xoxb-123456789012-123456789012-abcdefghijklmnop'

/** One Google API key (AIza + 35 characters). */
const GOOGLE = `AIza${'a'.repeat(35)}`

/** One JSON Web Token. */
const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

/** One PEM private key block. */
const PRIVATE_KEY =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----'

/** One Authorization header value. */
const BEARER = `Bearer abcdefghijklmnop1234567890`

/** One connection URL carrying userinfo. */
const URL_USERINFO = 'postgres://dbuser:dbpassword@db.example.com:5432/app'

/** Every pattern name `scanSecrets` is expected to report. */
const PATTERN_NAMES = [
  'openai-key',
  'github-token',
  'aws-access-key',
  'slack-token',
  'google-api-key',
  'jwt',
  'private-key',
  'bearer-token',
  'url-userinfo',
]

test('scanSecrets finds every supported credential shape', () => {
  const text = [
    `key ${OPENAI}`,
    `token ${GITHUB}`,
    `pat ${GITHUB_PAT}`,
    `aws ${AWS}`,
    `slack ${SLACK}`,
    `google ${GOOGLE}`,
    `jwt ${JWT}`,
    `header ${BEARER}`,
    `dsn ${URL_USERINFO}`,
    PRIVATE_KEY,
  ].join('\n')

  const hits = scanSecrets(text)
  // Nine pattern classes; the text carries two GitHub tokens.
  assert.equal(hits.length, PATTERN_NAMES.length + 1)
  assert.deepEqual(
    [...new Set(hits.map((hit) => hit.pattern))].sort(),
    [...PATTERN_NAMES].sort(),
  )

  // Every hit is a literal slice of the input and the list is ordered.
  let previousStart = -1
  for (const hit of hits) {
    assert.equal(hit.value, text.slice(hit.start, hit.end))
    assert.ok(hit.start > previousStart, 'hits are ordered by start offset')
    previousStart = hit.start
  }
  assert.ok(hits.some((hit) => hit.value === PRIVATE_KEY), 'the private key spans its lines')
  assert.ok(hits.some((hit) => hit.value === BEARER), 'the bearer value keeps its prefix')
  assert.ok(
    hits.some((hit) => hit.value === 'postgres://dbuser:dbpassword@'),
    'the URL userinfo hit stops at the host',
  )
})

test('scanSecrets leaves ordinary prose alone', () => {
  const text = [
    'We use pnpm and TypeScript.',
    'The risk-assessment-framework discussion ended.',
    'Bear with me while I read https://example.com/docs.',
    'The Authorization header is documented, and sk-learn is a library.',
    'No secrets are present in this sentence.',
  ].join(' ')

  assert.deepEqual(scanSecrets(text), [])
  assert.deepEqual(scanSecrets(''), [])
})

test('scanSecrets merges overlapping hits into one span', () => {
  const text = `Authorization: Bearer ${JWT}`
  const hits = scanSecrets(text)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'bearer-token')
  assert.equal(hits[0].value, `Bearer ${JWT}`)
  assert.equal(hits[0].start, text.indexOf('Bearer'))
})

test('scanSecrets caps one scan at 200 hits', () => {
  const tokens = Array.from(
    { length: 250 },
    (_, index) => `sk-${String(index).padStart(24, '0')}`,
  )
  const text = tokens.join(' ')
  const hits = scanSecrets(text)

  assert.equal(hits.length, 200)
  assert.equal(hits[0].start, 0)
  assert.ok(hits[199].start < text.length)
})

test('an overflowing scan redacts the tail instead of leaking it', async () => {
  const tokens = Array.from(
    { length: 250 },
    (_, index) => `sk-${String(index).padStart(24, '0')}`,
  )
  const text = `${tokens.join(' ')} trailing words stay`
  const hits = scanSecrets(text)

  assert.equal(hits.length, 200)
  assert.equal(hits[199].pattern, 'multiple-secrets')
  const result = await replaceSecrets(text, hits)
  assert.doesNotMatch(result.text, /sk-\d{4}/, 'no credential survives the cap')
  assert.match(result.text, /\[REDACTED:multiple-secrets\]/)
  assert.match(result.text, /trailing words stay$/)
})

test('replaceSecrets falls back to redaction when no hook is configured', async () => {
  const text = `key=${OPENAI} done`
  const result = await replaceSecrets(text, scanSecrets(text))

  assert.equal(result.text, 'key=[REDACTED:openai-key] done')
  assert.deepEqual(result.placeholders, [
    { pattern: 'openai-key', placeholder: '[REDACTED:openai-key]' },
  ])
})

test('replaceSecrets captures through the hook and stitches the text', async () => {
  const calls: Array<{ value: string; pattern: string }> = []
  const hook: AutoCaptureHook = {
    async capture(secret) {
      calls.push({ value: secret.value, pattern: secret.pattern })
      return `{{vault:${calls.length}}}`
    },
  }
  const text = `a ${OPENAI} b ${GITHUB} c`
  const result = await replaceSecrets(text, scanSecrets(text), hook)

  assert.equal(result.text, 'a {{vault:1}} b {{vault:2}} c')
  assert.deepEqual(result.placeholders, [
    { pattern: 'openai-key', placeholder: '{{vault:1}}' },
    { pattern: 'github-token', placeholder: '{{vault:2}}' },
  ])
  assert.deepEqual(
    calls.map((call) => call.pattern),
    ['openai-key', 'github-token'],
  )
  assert.equal(calls[0].value, OPENAI)
  assert.equal(calls[1].value, GITHUB)
})

test('a failing hook degrades to redaction without leaking the secret', async () => {
  const hook: AutoCaptureHook = {
    async capture(secret) {
      // A vault failure must never surface the value it was handed.
      throw new Error(`vault rejected ${secret.value}`)
    },
  }
  const text = `x ${OPENAI} y`
  const result = await replaceSecrets(text, scanSecrets(text), hook)

  assert.equal(result.text, 'x [REDACTED:openai-key] y')
  assert.doesNotMatch(result.text, /abcdefghijklmnop/)
  assert.deepEqual(result.placeholders, [
    { pattern: 'openai-key', placeholder: '[REDACTED:openai-key]' },
  ])
})

test('a hook response that echoes the secret is rejected', async () => {
  const hook: AutoCaptureHook = {
    async capture(secret) {
      return `captured:${secret.value}`
    },
  }
  const text = `x ${OPENAI} y`
  const result = await replaceSecrets(text, scanSecrets(text), hook)

  assert.equal(result.text, 'x [REDACTED:openai-key] y')
  assert.doesNotMatch(result.text, /abcdefghijklmnop/)
})

test('replaceSecrets leaves text without hits untouched', async () => {
  let called = 0
  const hook: AutoCaptureHook = {
    async capture() {
      called += 1
      return '{{vault:unused}}'
    },
  }
  const result = await replaceSecrets('nothing to see here', [], hook)

  assert.equal(result.text, 'nothing to see here')
  assert.deepEqual(result.placeholders, [])
  assert.equal(called, 0)
})
