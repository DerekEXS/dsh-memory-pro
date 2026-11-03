import type { Context } from '@deepseek-ai/cordis'
import type { PluginConfig } from './config.ts'
import { openDb, resolveDataDir } from './store/db.ts'
import { registerMemoryTools } from './tools.ts'

/** Plugin name shown by the Harness. */
export const name = 'dsh-memory-pro'

/** Services this plugin needs before `apply` runs. */
export const inject = ['tools']

export { Config } from './config.ts'

/**
 * Open the shared memory database, register the memory tools, and close the
 * database when the plugin fiber unloads.
 *
 * @param ctx Plugin context (must provide `ctx.tools`).
 * @param config Validated plugin configuration.
 */
export function apply(ctx: Context, config: PluginConfig): void {
  const db = openDb(resolveDataDir(config.dataDir))
  ctx.effect(() => () => {
    db.close()
  }, 'dsh-memory-pro: close memory database')
  registerMemoryTools(ctx, db)
}
