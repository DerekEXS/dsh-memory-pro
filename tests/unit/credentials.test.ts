import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createKeyResolver } from '../../src/index.ts'

/** Minimal fake of the host context the resolver reads through `get`. */
function contextWith(credentials: unknown): Parameters<typeof createKeyResolver>[0] {
  return { get: (name: string) => (name === 'credentials' ? credentials : undefined) } as never
}

test('the key resolver reads the host resolve() shape', async () => {
  const resolver = createKeyResolver(
    contextWith({ resolve: async (ref: string) => ({ value: `key-${ref}`, source: 'store' }) }),
  )
  assert.equal(await resolver('BAILIAN_API_KEY'), 'key-BAILIAN_API_KEY')
})

test('the key resolver still accepts a legacy get() string and ignores empty values', async () => {
  const stringResolver = createKeyResolver(contextWith({ get: async () => '  legacy-key  ' }))
  assert.equal(await stringResolver('REF'), '  legacy-key  ')

  const emptyResolver = createKeyResolver(contextWith({ resolve: async () => ({ value: '  ' }) }))
  assert.equal(await emptyResolver('REF'), undefined)
})

test('the key resolver falls back to the environment and never throws', async () => {
  const ref = 'DSH_MEMORY_PRO_TEST_KEY'
  const previous = process.env[ref]
  process.env[ref] = 'env-key'
  try {
    const throwing = createKeyResolver(
      contextWith({
        resolve: async () => {
          throw new Error('store down')
        },
      }),
    )
    assert.equal(await throwing(ref), 'env-key')
  } finally {
    if (previous === undefined) delete process.env[ref]
    else process.env[ref] = previous
  }
})
