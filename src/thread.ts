/**
 * Cross-session thread digest (v0.2 L3).
 *
 * One row per project/thread key, updated in place. The digest is deterministic
 * (no extra LLM call): it packages the most recent project memories into a tiny
 * "where were we" index that the next session can inject on its first turn.
 */
import type { DatabaseSync } from 'node:sqlite'
import { archiveMemory, buildSearchText, saveMemory } from './store/memories.ts'
import { nowMs } from './util/time.ts'

export interface ThreadDigestOptions {
  db: DatabaseSync
  projectKey: string
  threadKey?: string
  now?: number
  /**
   * Session whose memories must not enter the digest (v0.8.1, design §6.3).
   *
   * The digest is read by the next session; including the current session's own
   * rows would replay its temporary events, which is the noise A removes from
   * injection and C removes from the digest source.
   */
  excludeSessionId?: string
}

/**
 * Create or refresh the digest for one project thread.
 *
 * @returns The digest memory id, or `undefined` when there is nothing to index.
 */
export function refreshThreadDigest(options: ThreadDigestOptions): string | undefined {
  const { db, projectKey } = options
  const threadKey = options.threadKey?.trim() || projectKey
  const now = options.now ?? nowMs()
  const excludeSession = options.excludeSessionId?.trim() || null
  const recent = db
    .prepare(
      `SELECT l0, kind FROM memories
        WHERE pool = 'active' AND role = 'project' AND status = 'active'
          AND project_key = ? AND kind NOT IN ('project_index', 'thread_digest', 'event')
          AND (
            ? IS NULL
            OR json_valid(provenance) = 0
            OR COALESCE(json_extract(provenance, '$.sessionId'), '') <> ?
          )
        ORDER BY CASE kind
                   WHEN 'decision' THEN 0
                   WHEN 'lesson' THEN 1
                   WHEN 'preference' THEN 2
                   WHEN 'fact' THEN 3
                   ELSE 4
                 END,
                 updated_at DESC, importance DESC
        LIMIT 5`,
    )
    .all(projectKey, excludeSession, excludeSession) as Array<{ l0?: unknown; kind?: unknown }>
  if (recent.length < 2) {
    // One memory is not a thread, and none is not a thread either. An existing digest is retired
    // rather than rewritten from a near-empty source: the rows it summarised are gone, so a digest
    // rebuilt from them would sit in the injection path saying nothing — and if it is rebuilt empty
    // often enough, that is a row every turn pays for and nobody can act on.
    const existing = db
      .prepare(
        `SELECT id FROM memories
          WHERE kind = 'thread_digest' AND thread_key = ? AND project_key = ?
          LIMIT 1`,
      )
      .get(threadKey, projectKey) as { id?: unknown } | undefined
    if (typeof existing?.id !== 'string') return undefined
    archiveMemory(db, existing.id, now)
    return undefined
  }

  const name = projectKey.split('/').filter(Boolean).at(-1) ?? projectKey
  const l0 = `跨对话 · ${name}`
  const l1 = recent
    .map((row) => `- ${typeof row.l0 === 'string' ? row.l0 : ''}`)
    .filter((line) => line !== '- ')
    .join('\n')
  const searchText = buildSearchText({ l0, l1, tags: ['thread', 'cross-session'] })

  const existing = db
    .prepare(
      `SELECT id FROM memories
        WHERE kind = 'thread_digest' AND thread_key = ? AND project_key = ?
        LIMIT 1`,
    )
    .get(threadKey, projectKey) as { id?: unknown } | undefined
  if (typeof existing?.id === 'string') {
    db.prepare(
      `UPDATE memories
          SET l0 = ?, l1 = ?, search_text = ?, updated_at = ?, status = 'active',
              tier = 2, pool = 'active', cold_since = NULL, role = 'thread'
        WHERE id = ?`,
    ).run(l0, l1, searchText, now, existing.id)
    return existing.id
  }

  return saveMemory(db, {
    scope: 'project',
    kind: 'thread_digest',
    projectKey,
    threadKey,
    source: 'digest',
    role: 'thread',
    l0,
    l1,
    tags: ['thread', 'cross-session'],
    importance: 0.7,
    provenance: { threadKey, generatedAt: now, source: 'digest' },
  })
}
