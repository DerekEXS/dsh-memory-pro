/**
 * Cross-module markers shared by injection and extraction.
 *
 * These live in their own module so `src/events.ts` can recognize an injected
 * memory block without importing the injector, which also pulls in the
 * retrieval stack (embedder, vector index, FTS) and would make the lightweight
 * turn collector depend on the whole read path.
 */

/**
 * Marker kind written into the `source` of every injected memory message.
 *
 * A message carrying this kind is data the plugin wrote earlier, never user
 * input: injection and extraction both treat it as excludable. The value is
 * merge-extensible, so it is exported rather than inlined at the call sites.
 */
export const MEMORY_CONTEXT_KIND = 'memory-context'

/**
 * `kind` of a project knowledge pointer row.
 *
 * Project index rows live in `memories` for FTS and the project block, but they
 * are path pointers rather than memories: ordinary retrieval excludes them so a
 * default search is not flooded by hundreds of file summaries.
 */
export const PROJECT_INDEX_KIND = 'project_index'
