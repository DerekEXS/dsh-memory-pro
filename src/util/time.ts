/**
 * Current time as Unix epoch milliseconds. All timestamps in the store use this
 * unit so ordering and retention arithmetic stay integer-based.
 *
 * @returns The current Unix epoch in milliseconds.
 */
export function nowMs(): number {
  return Date.now()
}
