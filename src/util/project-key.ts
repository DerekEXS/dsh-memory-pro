/**
 * One canonical spelling of a project root (design §10, R14a): the key every
 * component derives and compares.
 *
 * A project key is stored in `memories.project_key` and compared against the
 * session cwd at injection and retrieval time. DSH reports that cwd in the
 * platform's native form (`E:\repo` on Windows), while the stored string is
 * produced by whichever component wrote the row, so historically the same
 * repository could appear as `E:\Repo`, `E:/Repo/` and `e:/Repo` — three keys
 * that are mutually invisible. This module is the single place that turns a
 * root into the key, so a project can never be split again:
 *
 * - the path is absolute (a relative root is resolved against the cwd);
 * - backslashes become `/`, so a Windows and a slash spelling agree;
 * - repeated separators collapse to one (`E://Repo//` → `e:/Repo`);
 * - a trailing separator is dropped;
 * - only a Windows drive letter is lowercased. The rest of the path keeps its
 *   case: Windows itself is case-insensitive, but the key is also compared on
 *   POSIX hosts and lowercasing the whole path would silently merge two
 *   distinct POSIX directories.
 *
 * A Windows absolute path is normalized even on a POSIX host, because a
 * database written on Windows can be read elsewhere (and tests must agree on
 * every platform). A UNC root keeps its leading `//`.
 */
import { resolve, win32 } from 'node:path'

/** `E:\…` or `E:/…`: a Windows absolute path, valid on every host. */
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/

/** `E:` alone: an already normalized Windows drive root. */
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:$/

/** `\\server\share` (or `//server/share`): a Windows UNC root. */
const UNC_ABSOLUTE = /^[\\/]{2}[^\\/]/

/** Only the drive letter is case-folded; the path keeps its case. */
const DRIVE_PREFIX = /^([A-Za-z]):/

/** Most root spellings the resolution cache keeps before it is dropped. */
const MAX_CACHED_ROOTS = 256

/** Resolved keys per input spelling; roots repeat on every turn. */
const cache = new Map<string, string>()

/**
 * Normalize one project root into the canonical project key.
 *
 * @param root Project root in native or slash form; a relative root is resolved.
 * @returns The canonical key, e.g. `e:/Repo`.
 * @throws {Error} when `root` is not usable (empty or not a string).
 */
export function normalizeProjectKey(root: string): string {
  const input = typeof root === 'string' ? root.trim() : ''
  if (input === '') throw new Error('project root must be a non-empty string')

  const cached = cache.get(input)
  if (cached !== undefined) return cached

  let key: string
  if (WINDOWS_DRIVE_ROOT.test(input)) {
    // `e:` is already the normalized form of the drive root; resolving it here
    // would make the result depend on the host's per-drive working directory.
    key = input
  } else {
    const absolute =
      WINDOWS_ABSOLUTE.test(input) || UNC_ABSOLUTE.test(input)
        ? win32.normalize(input)
        : resolve(input)
    key = absolute.replaceAll('\\', '/')
    const unc = key.startsWith('//')
    key = key.replace(/\/{2,}/g, '/')
    // Restore the UNC prefix the duplicate-slash collapse consumed.
    if (unc && !key.startsWith('//')) key = `/${key}`
    key = key.replace(/\/+$/, '')
  }
  key = key.replace(DRIVE_PREFIX, (_match, drive: string) => `${drive.toLowerCase()}:`)
  if (key === '') key = '/'

  // The cache only saves a syscall per turn; a long-lived process must not
  // accumulate one entry per spelling it ever saw.
  if (cache.size >= MAX_CACHED_ROOTS) cache.clear()
  cache.set(input, key)
  return key
}
