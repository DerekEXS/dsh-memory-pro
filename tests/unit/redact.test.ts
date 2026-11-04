import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  redactSecrets,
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

/** One GitHub refresh token (`ghr_` prefix). */
const GITHUB_REFRESH = 'ghr_abcdefghijklmnopqrstuvwxyz0123456789'

/** One AWS secret access key assignment (40-character value, context required). */
const AWS_SECRET = 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'

/** One HTTP Basic credential header. */
const BASIC = 'Authorization: Basic dXNlcjpwYXNzd29yZA=='

/** One PGP private key block (a PEM header the generic rule does not cover). */
const PGP_KEY =
  '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBFakeBlockBody0000\n-----END PGP PRIVATE KEY BLOCK-----'

/** One SSH2 encrypted private key block. */
const SSH2_KEY =
  '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END SSH2 ENCRYPTED PRIVATE KEY-----'

/** A PEM header whose END line never arrives. */
const UNTERMINATED_KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n'

/** A random-looking string that only the entropy rule can recognize. */
const ENTROPY_SECRET = 'Zx9Qw2Er7Ty4Ui1Op3As8Df6'

/** Every pattern name `scanSecrets` is expected to report. */
const PATTERN_NAMES = [
  'openai-key',
  'github-token',
  'aws-access-key',
  'aws-secret-key',
  'slack-token',
  'google-api-key',
  'authorization-basic',
  'jwt',
  'private-key',
  'private-key-unterminated',
  'bearer-token',
  'url-userinfo',
  'high-entropy',
]

test('scanSecrets finds every supported credential shape', () => {
  const text = [
    `key ${OPENAI}`,
    `token ${GITHUB}`,
    `pat ${GITHUB_PAT}`,
    `refresh ${GITHUB_REFRESH}`,
    `aws ${AWS}`,
    AWS_SECRET,
    `slack ${SLACK}`,
    `google ${GOOGLE}`,
    BASIC,
    `jwt ${JWT}`,
    `header ${BEARER}`,
    `dsn ${URL_USERINFO}`,
    PRIVATE_KEY,
    PGP_KEY,
    SSH2_KEY,
    `entropy ${ENTROPY_SECRET}`,
    UNTERMINATED_KEY,
  ].join('\n')

  const hits = scanSecrets(text)
  // Every class hits once, plus two more GitHub tokens and two more key blocks.
  assert.equal(hits.length, PATTERN_NAMES.length + 4)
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
  assert.ok(hits.some((hit) => hit.value === PGP_KEY), 'PGP key blocks are recognized')
  assert.ok(hits.some((hit) => hit.value === SSH2_KEY), 'SSH2 key blocks are recognized')
  assert.ok(hits.some((hit) => hit.value === BEARER), 'the bearer value keeps its prefix')
  assert.ok(hits.some((hit) => hit.value === BASIC), 'the Basic header keeps its prefix')
  assert.ok(
    hits.some((hit) => hit.value === 'postgres://dbuser:dbpassword@'),
    'the URL userinfo hit stops at the host',
  )
  assert.ok(
    hits.some((hit) => hit.pattern === 'aws-secret-key' && hit.value === AWS_SECRET),
    'the contextual AWS secret key is one span',
  )
  assert.ok(
    hits.some((hit) => hit.pattern === 'private-key-unterminated' && hit.value === UNTERMINATED_KEY),
    'an unterminated key header runs to the end of the text',
  )
  assert.ok(
    hits.some((hit) => hit.pattern === 'high-entropy' && hit.value === ENTROPY_SECRET),
    'the entropy rule catches a random-looking value',
  )
})

test('scanSecrets leaves ordinary prose alone', () => {
  const text = [
    'We use pnpm and TypeScript.',
    'The risk-assessment-framework discussion ended.',
    'Bear with me while I read https://example.com/docs.',
    'The Authorization header is documented, and sk-learn is a library.',
    'Use Bearer authentication-mechanisms for auth.',
    'The release is typescript-5.7.2-release-notes, a versioned slug.',
    'No secrets are present in this sentence.',
  ].join(' ')

  assert.deepEqual(scanSecrets(text), [])
  assert.deepEqual(scanSecrets(''), [])
})

test('the entropy rule ignores low-entropy tokens and tokens without digits', () => {
  const text = [
    'risk-assessment-framework',
    'aaaaaaaaaaaaaaaaaaaa1111',
    'abcdefghijklmnopqrst',
    'aaaa-bbbb-cccc-dddd-1111',
  ].join(' ')

  assert.deepEqual(scanSecrets(text), [])
})

test('the entropy rule catches random-looking tokens with a digit and a letter', () => {
  const text = `the value ${ENTROPY_SECRET} was pasted`
  const hits = scanSecrets(text)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'high-entropy')
  assert.equal(hits[0].value, ENTROPY_SECRET)
})

test('the entropy rule scans a long text in bounded windows', () => {
  // The token sits past the first 10k window, so windowed scanning must reach it.
  const padding = 'ordinary words that are not secrets '.repeat(330)
  const text = `${padding}${ENTROPY_SECRET}`
  assert.ok(text.length > 10_000)

  const hits = scanSecrets(text)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].value, ENTROPY_SECRET)
  assert.equal(hits[0].start, padding.length)
})

test('an unterminated private key is redacted to the end of the text', () => {
  const text = `${UNTERMINATED_KEY}the rest of the prose stays`
  const hits = scanSecrets(text)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'private-key-unterminated')
  assert.equal(hits[0].value, text)
})

test('an unterminated private key span is capped at 4096 characters', () => {
  const text = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(5000)}`
  const hits = scanSecrets(text)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'private-key-unterminated')
  assert.equal(hits[0].value.length, 4096)
})

test('a terminated private key is not widened by the unterminated rule', () => {
  const text = `${PRIVATE_KEY}\ntrailing prose stays`
  const hits = scanSecrets(text)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'private-key')
  assert.equal(hits[0].value, PRIVATE_KEY)
})

test('a GitHub refresh token is recognized', () => {
  const hits = scanSecrets(`token ${GITHUB_REFRESH}`)

  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'github-token')
  assert.equal(hits[0].value, GITHUB_REFRESH)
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

test('the synthetic overflow span is never handed to the vault hook', async () => {
  const tokens = Array.from(
    { length: 250 },
    (_, index) => `sk-${String(index).padStart(24, '0')}`,
  )
  const text = tokens.join(' ')
  const calls: string[] = []
  const hook: AutoCaptureHook = {
    async capture(secret) {
      calls.push(secret.pattern)
      return `{{vault:${calls.length}}}`
    },
  }

  const result = await replaceSecrets(text, scanSecrets(text), hook)

  assert.equal(calls.length, 199, 'the synthetic span is not offered to the vault')
  assert.ok(!calls.includes('multiple-secrets'))
  assert.equal(result.placeholders.length, 200)
  assert.equal(result.placeholders[199].placeholder, '[REDACTED:multiple-secrets]')
  assert.match(result.text, /\[REDACTED:multiple-secrets\]/)
})

test('a hook that returns an empty, oversized or non-string value is ignored', async () => {
  const responses: unknown[] = ['', '   ', 'v'.repeat(201), 42, null]
  for (const response of responses) {
    const hook = {
      async capture() {
        return response
      },
    } as unknown as AutoCaptureHook
    const text = `x ${OPENAI} y`
    const result = await replaceSecrets(text, scanSecrets(text), hook)

    assert.equal(result.text, 'x [REDACTED:openai-key] y', `unusable response: ${String(response)}`)
  }
})

test('replaceSecrets hands the caller context to the vault hook', async () => {
  const contexts: Array<string | undefined> = []
  const hook: AutoCaptureHook = {
    async capture(secret) {
      contexts.push(secret.context)
      return '{{vault:ctx}}'
    },
  }
  const text = `x ${OPENAI} y`

  await replaceSecrets(text, scanSecrets(text), hook, '{"sessionId":"s1","messageIds":["m1"]}')

  assert.deepEqual(contexts, ['{"sessionId":"s1","messageIds":["m1"]}'])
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

test('redactSecrets replaces hits synchronously with markers', () => {
  const text = `key ${OPENAI} and header ${BEARER}`

  assert.equal(
    redactSecrets(text),
    'key [REDACTED:openai-key] and header [REDACTED:bearer-token]',
  )
})

test('redactSecrets leaves text without hits untouched', () => {
  const text = 'The risk-assessment-framework is documented elsewhere.'

  assert.equal(redactSecrets(text), text)
  assert.equal(redactSecrets(''), '')
})

test('replaceSecrets reports how many captures fell back to a marker', async () => {
  const text = `a ${OPENAI} b ${GITHUB} c`
  const withoutHook = await replaceSecrets(text, scanSecrets(text))
  assert.equal(withoutHook.degraded, 2, 'no hook means both hits degraded')

  let attempts = 0
  const flaky: AutoCaptureHook = {
    async capture() {
      attempts += 1
      if (attempts === 1) throw new Error('vault is down')
      return '{{vault:second}}'
    },
  }
  const partlyCaptured = await replaceSecrets(text, scanSecrets(text), flaky)
  assert.equal(partlyCaptured.degraded, 1, 'only the failed capture is degraded')
  assert.match(partlyCaptured.text, /\{\{vault:second\}\}/)
})

test('the synthetic overflow span does not count as a degraded capture', async () => {
  const tokens = Array.from(
    { length: 250 },
    (_, index) => `sk-${String(index).padStart(24, '0')}`,
  )
  const text = tokens.join(' ')
  const hook: AutoCaptureHook = {
    async capture() {
      return '{{vault:ok}}'
    },
  }

  const result = await replaceSecrets(text, scanSecrets(text), hook)
  assert.equal(result.degraded, 0, 'the 200-span is redacted by design, not by failure')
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

test('the entropy rule ignores vault placeholders and canonical UUIDs (R16e)', () => {
  const uuid = '0190a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b'
  const text = [
    `captured as {{vault:${ENTROPY_SECRET}}}`,
    `memory ${uuid}`,
    `nested {{vault:${uuid}}}`,
  ].join(' ')

  assert.deepEqual(scanSecrets(text), [], 'placeholders and canonical UUIDs are not secrets')
  assert.equal(redactSecrets(text), text, 'redaction leaves them byte-identical')
})

test('a random token beside a placeholder is still detected', () => {
  const text = `{{vault:key-1}} then ${ENTROPY_SECRET}`
  const hits = scanSecrets(text)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].pattern, 'high-entropy')
  assert.equal(hits[0].value, ENTROPY_SECRET)
})

test('prefixed credential rules never rewrite a vault placeholder', () => {
  // The id alphabet allows `sk-proj-…`, so the placeholder itself looks exactly
  // like an OpenAI key to the prefix rule. The span must be skipped by every
  // rule, not only by the entropy heuristic.
  const placeholder = '{{vault:sk-proj-ABCdef0123456789abcdef}}'
  const text = `stored ${placeholder} and referenced again: ${placeholder}`
  assert.deepEqual(scanSecrets(text), [], 'no rule matches inside a placeholder')
  assert.equal(redactSecrets(text), text, 'redaction leaves the reference byte-identical')

  // A real key outside a placeholder is still detected and replaced.
  const real = 'sk-proj-REALKEY0123456789abcdef'
  const mixed = `key ${real} ref ${placeholder}`
  const hits = scanSecrets(mixed)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].value, real)
  const redacted = redactSecrets(mixed)
  assert.equal(redacted.includes(real), false, 'the real key is redacted')
  assert.equal(redacted.includes(placeholder), true, 'the reference survives untouched')
})
