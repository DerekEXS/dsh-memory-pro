import { randomBytes } from 'node:crypto'

/**
 * Generate a UUID v7 identifier: a time-ordered UUID whose first 48 bits are
 * the Unix epoch in milliseconds. The design assigns these ids to memories so
 * rows sort by creation time without a separate sequence.
 *
 * @param now Unix epoch in milliseconds; defaults to the current time.
 * @returns A lowercase RFC 9562 UUID v7 string.
 */
export function newId(now: number = Date.now()): string {
  const rand = randomBytes(16)
  const high = Math.floor(now / 0x1_0000_0000)
  const low = now >>> 0

  rand[0] = (high >>> 8) & 0xff
  rand[1] = high & 0xff
  rand[2] = (low >>> 24) & 0xff
  rand[3] = (low >>> 16) & 0xff
  rand[4] = (low >>> 8) & 0xff
  rand[5] = low & 0xff
  rand[6] = (rand[6] & 0x0f) | 0x70
  rand[8] = (rand[8] & 0x3f) | 0x80

  const hex = rand.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}
