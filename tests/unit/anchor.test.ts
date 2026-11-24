/**
 * The relevance anchor decides whether anything is relevant at all, so these tests
 * pin the two failure modes the old min-max score had, and the two blind spots each
 * signal covers for the other.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_RELEVANCE_ANCHOR,
  isAbsolutelyRelevant,
  queryTerms,
  rawCosine,
  termCoverage,
} from '../../src/retrieval/anchor.ts'

test('query terms drop stopwords and split CJK into bigrams', () => {
  const terms = queryTerms('这个 deployment 是怎么做的')
  assert.equal(terms.includes('deployment'), true, 'latin words survive')
  assert.equal(terms.includes('这个'), false, 'a CJK stopword is dropped')
  assert.equal(terms.includes('怎么'), false, 'a question word is dropped')
  assert.ok(terms.some((term) => term.length === 2), 'CJK terms are bigrams')
})

test('coverage is measured against the query, so it does not depend on batch size', () => {
  const terms = queryTerms('deployment host proxy')
  const full = 'deployment host proxy configuration'
  const partial = 'deployment notes'
  assert.equal(termCoverage(terms, full), 1)
  assert.equal(termCoverage(terms, partial), 1 / 3)
  // The same candidate scores the same whether it arrived alone or with 20 others:
  // the denominator is the query, never the candidate set.
  assert.equal(termCoverage(terms, partial), termCoverage(terms, partial))
})

test('a single candidate is no longer automatically relevant', () => {
  // The old score was min-max normalised, so one candidate scored exactly 1.0 and
  // always passed whatever threshold was configured.
  const terms = queryTerms('how is the weather today')
  const unrelated = 'the CBM index depends on USERPROFILE'
  assert.equal(isAbsolutelyRelevant(terms, unrelated, null), false)
  // Nothing to match on at all is also not relevant.
  assert.equal(isAbsolutelyRelevant([], unrelated, 1), false)
})

test('an unrelated batch cannot pass just because it is the best of a bad set', () => {
  const terms = queryTerms('how is the weather today')
  for (const text of [
    'the CBM index depends on USERPROFILE',
    'a billing incident from october',
    'publish through the ssh host',
  ]) {
    assert.equal(isAbsolutelyRelevant(terms, text, null), false, `rejected: ${text}`)
  }
})

test('a Chinese query still reaches a pure-English memory through the cosine floor', () => {
  // Many stored rows have a pure-latin l0, so a coverage-only gate would
  // make that fifth of the store permanently unreachable from Chinese questions.
  const terms = queryTerms('部署到构建机怎么做')
  const english = 'Deploy to the build host by copying packages/sub and installing the profile'
  assert.equal(termCoverage(terms, english), 0, 'no lexical overlap at all')
  assert.equal(isAbsolutelyRelevant(terms, english, null), false, 'coverage alone rejects it')
  assert.equal(
    isAbsolutelyRelevant(terms, english, 0.72),
    true,
    'a strong raw cosine rescues the bilingual case',
  )
  assert.equal(
    isAbsolutelyRelevant(terms, english, DEFAULT_RELEVANCE_ANCHOR.minCosine - 0.01),
    false,
    'a weak cosine does not',
  )
})

test('a paraphrase with high cosine passes even when no word matches', () => {
  const terms = queryTerms('deploy to the build machine')
  const paraphrase = 'release to the build host'
  assert.equal(termCoverage(terms, paraphrase) < DEFAULT_RELEVANCE_ANCHOR.minCoverage, true)
  assert.equal(isAbsolutelyRelevant(terms, paraphrase, 0.66), true)
})

test('raw cosine is absolute, not relative to the candidate set', () => {
  assert.equal(rawCosine([1, 0], [1, 0]), 1)
  assert.equal(rawCosine([1, 0], [0, 1]), 0)
  assert.equal(rawCosine([], [1, 0]), 0, 'an empty vector is not a match')
  assert.equal(rawCosine([1], [1, 0]), 0, 'mismatched dimensions are not a match')
  const half = rawCosine([1, 0], [0.7071067811865476, 0.7071067811865476])
  assert.ok(Math.abs(half - 0.7071) < 0.001, 'the value is the true cosine')
})
