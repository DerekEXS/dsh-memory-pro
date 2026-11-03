import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimateTokens } from '../../src/util/token.ts'

test('estimateTokens counts one token per CJK character', () => {
  assert.equal(estimateTokens('记忆'), 2)
  assert.equal(estimateTokens('记忆注入预算'), 6)
})

test('estimateTokens counts other text at four characters per token, rounding up', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde'), 2)
  assert.equal(estimateTokens('hello world'), 3)
})

test('estimateTokens adds CJK characters and non-CJK runs without double counting', () => {
  // "记忆" is 2 tokens; " memory" is 7 characters -> ceil(7 / 4) = 2 tokens.
  assert.equal(estimateTokens('记忆 memory'), 4)
  // A newline belongs to the following non-CJK run: "\nmemory" is 7 characters.
  assert.equal(estimateTokens('记忆\nmemory'), 4)
})

test('estimateTokens never returns a negative or fractional count', () => {
  assert.equal(estimateTokens(' '), 1)
  assert.equal(Number.isInteger(estimateTokens('mixed 记忆 text')), true)
})
