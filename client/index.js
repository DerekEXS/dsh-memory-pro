/**
 * Browser half of `dsh-memory-pro`.
 *
 * The DSH client module system serves one client entry per package and lazily
 * materializes package-local chunks; a plain entry cannot synchronously require
 * sibling files. The entry therefore:
 *
 * 1. loads the generated `client.pages.js` chunk (authored pages under
 *    `client/pages/`, client copy from `client/locale/*.json`, wrapped by
 *    `client/build-pages.mjs` with `require.async`);
 * 2. mounts the `memory` Remote contribution so `ctx.remote.memory.*` exists,
 *    using hand-built strict descriptors for the Host SRC service (no generated
 *    artifact is shipped for a third-party plugin). Every descriptor codec is
 *    strict `mode`/`typeSymbol` plus a `create()` parser, which is what the
 *    Client Typert registry requires before it accepts a contribution; a codec
 *    without `create()` makes `$mount` reject and leaves the pages with no
 *    Remote namespace;
 * 3. registers the Settings section and the sidebar page pair
 *    (`sidebar.panellist` row + `main` panel keyed `memory`).
 *
 * All visible text flows through the client locale service under the `memory`
 * namespace.
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-pro',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace of this plugin; also the Remote wire namespace. */
    const NS = 'memory'
    /** The sidebar row id, main panel key and panel slot all share this id. */
    const PANEL_ID = 'memory'
    /** Order of this plugin's surfaces among the host's rows. */
    const PANEL_ORDER = 15
    /** Package name used by the Remote contribution and by plugin surfaces. */
    const PACKAGE = 'dsh-memory-pro'

    /**
     * Wire methods of the Host `memory` service.
     *
     * Every method declares `signal` as its final parameter, so the descriptor
     * carries the cancellation slot. Parameter names and order mirror the Host
     * implementation exactly: SRC dispatch derives its wire fields from the
     * Host method signature.
     */
    const REMOTE_METHODS = [
      { method: 'getSettings', parameters: [] },
      { method: 'setSettings', parameters: ['patch'] },
      { method: 'listMemories', parameters: ['input'] },
      { method: 'getMemory', parameters: ['input'] },
      { method: 'updateMemory', parameters: ['input'] },
      { method: 'deleteMemory', parameters: ['input'] },
      { method: 'searchMemories', parameters: ['input'] },
      { method: 'stats', parameters: [] },
      { method: 'tierBoard', parameters: ['input'] },
      { method: 'promote', parameters: ['input'] },
      { method: 'demote', parameters: ['input'] },
      { method: 'pin', parameters: ['input'] },
      { method: 'restore', parameters: ['input'] },
      { method: 'vaultStatus', parameters: [] },
      { method: 'vaultUnlock', parameters: ['input'] },
      { method: 'vaultLock', parameters: [] },
      { method: 'vaultList', parameters: [] },
      { method: 'vaultAdd', parameters: ['input'] },
      { method: 'vaultRotate', parameters: ['input'] },
      { method: 'vaultSetAllowlist', parameters: ['input'] },
      { method: 'vaultRemove', parameters: ['input'] },
      { method: 'vaultAudit', parameters: ['input'] },
      { method: 'exportBackup', parameters: ['input'] },
      { method: 'importBackup', parameters: ['input'] },
      { method: 'dreamRun', parameters: ['input'] },
      { method: 'dreamHistory', parameters: ['input'] },
      { method: 'health', parameters: [] },
    ]

    /** Tabs of the main memory panel, in display order. */
    const TABS = [
      { key: 'memories', labelKey: 'tabMemories' },
      { key: 'tiers', labelKey: 'tabTiers' },
      { key: 'vault', labelKey: 'tabVault' },
      { key: 'dream', labelKey: 'tabDream' },
    ]

    /**
     * A strict JSON codec for one wire field.
     *
     * The Gateway only mounts strict inputs, and the Client Typert registry
     * rejects every strict codec that has no `create()` factory
     * (`typert: <subject> strict codec has no create() factory`). The factory
     * returns the minimal schema-like parser: the Client never validates or
     * transforms arguments (the Host re-validates them against its SRC JSON
     * descriptors), so a pass-through `parse` is the honest shape.
     */
    function strictCodec(typeSymbol) {
      return {
        mode: 'strict',
        typeSymbol,
        create: () => ({ parse: (value) => value }),
      }
    }

    /** Build the consumer descriptor of one Host SRC method. */
    function descriptorOf(spec) {
      const endpoint = `${NS}/${spec.method}`
      return {
        id: `${PACKAGE}#${endpoint}`,
        service: NS,
        namespace: NS,
        method: spec.method,
        invocation: { kind: 'direct' },
        parameters: spec.parameters.map((name) => ({
          name,
          wire: name,
          source: 'json',
          codec: strictCodec(`${PACKAGE}#${endpoint}:${name}`),
        })),
        cancellation: { parameter: 'signal' },
        result: strictCodec(`${PACKAGE}#${endpoint}:result`),
      }
    }

    /** The mountable contribution that installs `ctx.remote.memory`. */
    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: REMOTE_METHODS.map(descriptorOf),
    }

    /**
     * Resolve one mounted Remote namespace without declaring it in `inject`.
     *
     * Cordis guards `ctx.remote.<namespace>` unless the consuming context
     * declares that namespace service. This plugin mounts `remote.memory`
     * itself, so a static `remote.memory` dependency would wait for a service
     * that only appears after `apply` runs (a deadlock). `ctx.get` reads the
     * service store directly and returns `undefined` until the mount resolves.
     *
     * @param ctx Browser plugin context.
     * @param name Service name, for example `remote.memory`.
     * @returns The mounted namespace service, or `undefined`.
     */
    function remoteNamespace(ctx, name) {
      if (typeof ctx.get !== 'function') return undefined
      try {
        return ctx.get(name)
      } catch {
        return undefined
      }
    }

    /**
     * The plain Remote view handed to every page.
     *
     * Both members resolve lazily: a page reads `memory` after awaiting
     * `ready`, so it observes the namespace mounted during startup, or
     * `undefined` when the mount failed and the page shows its localized
     * "unavailable" state. A lazy read also survives a namespace remount (for
     * example a host plugin reload) instead of pinning a disposed service.
     * `remote.credentials` is host-provided and declared in `inject`, so it is
     * guaranteed to exist while this plugin is loaded; the store never returns
     * a stored value.
     *
     * @param ctx Browser plugin context.
     */
    function remoteView(ctx) {
      return {
        get memory() {
          return remoteNamespace(ctx, 'remote.memory')
        },
        get credentials() {
          // Host-provided and declared in `inject`, so the guarded property is
          // the reliable read; `ctx.get` is only needed for the namespace this
          // plugin mounts itself.
          try {
            return ctx.remote === undefined || ctx.remote === null
              ? undefined
              : ctx.remote.credentials
          } catch {
            return undefined
          }
        },
      }
    }

    /**
     * Mount the memory namespace once, unless a generated contribution already
     * provides it. Mount failures are reported to the console and leave the
     * pages with their localized "remote unavailable" message instead of
     * preventing the settings page from opening.
     *
     * @returns a promise settled when the mount attempt finished.
     */
    async function mountMemoryNamespace(ctx) {
      const remote = ctx.remote
      if (remote === undefined || remote === null) return
      const existing = remoteNamespace(ctx, 'remote.memory')
      if (existing !== undefined && typeof existing.getSettings === 'function') return
      if (typeof remote.$mount !== 'function') return
      try {
        await remote.$mount(CONTRIBUTION)
      } catch (error) {
        // Keep the UI mountable; each page shows the localized failure inline.
        console.error('[dsh-memory-pro] memory Remote namespace mount failed', error)
      }
    }

    /** Sidebar glyph: an open book with a star, drawn in the host's icon size. */
    function MemoryIcon(props) {
      const size = props !== undefined && typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M12 4.2C9.9 3 7.5 2.5 5.2 2.9c-.6.1-1 .6-1 1.2v13.7c0 .6.4 1.1 1 1.2 2.3.4 4.7.9 6.8 2.1' }),
        h('path', { d: 'M12 4.2c2.1-1.2 4.5-1.7 6.8-1.3.6.1 1 .6 1 1.2v13.7c0 .6-.4 1.1-1 1.2-2.3.4-4.7.9-6.8 2.1' }),
        h('path', { d: 'M12 4.2v17.3' }),
        h('path', { d: 'M15.4 8.2l.7 1.5 1.6.2-1.2 1.2.3 1.6-1.4-.8-1.4.8.3-1.6-1.2-1.2 1.6-.2z' }),
      )
    }

    /**
     * Register the plugin surfaces. The page chunk is awaited first so both
     * components exist before a slot can render them.
     *
     * @param ctx browser plugin context providing `slots`, `locale` and `remote`.
     */
    async function apply(ctx) {
      const pages = await require.async('./client.pages.js')

      ctx.effect(() => ctx.locale.register(NS, pages.locale), 'dsh-memory-pro: locale')
      const t = ctx.locale.bind(NS)

      /**
       * The sidebar panel: a tab bar plus the selected page.
       *
       * The pages stay mount-on-switch, so switching tabs performs a fresh
       * Remote read (a tier change or unlock made elsewhere is not hidden by a
       * stale view). `embedded` tells the reused Memories page it is rendered
       * inside this shell, which already applies the frame clearance.
       */
      function MemoryTabsPage(props) {
        const [active, setActive] = React.useState('memories')
        const activePage =
          active === 'tiers'
            ? pages.tiers.TiersPage
            : active === 'vault'
              ? pages.vault.VaultPage
              : active === 'dream'
                ? pages.dream.DreamPage
                : pages.memories.MemoriesPage
        const shellStyle = Object.assign({}, pages.shared.styles.mainPage, {
          padding: 0,
          paddingTop: 0,
          gap: 0,
        })
        return h(
          'div',
          { style: shellStyle },
          h(pages.shared.Tabs, {
            t: props.t,
            tabs: TABS,
            active,
            onChange: setActive,
            idPrefix: PANEL_ID,
          }),
          h(
            'div',
            {
              id: `${PANEL_ID}-panel-${active}`,
              role: 'tabpanel',
              'aria-labelledby': `${PANEL_ID}-tab-${active}`,
            },
            h(activePage, Object.assign({}, props, { embedded: true })),
          ),
        )
      }

      // Start the namespace mount but do not block surface registration: a
      // failed mount still leaves Settings → Memory reachable with an inline
      // error, and each page awaits `ready` before its first Remote call.
      const ready = mountMemoryNamespace(ctx)
      // `remote.credentials` exists from startup (the settings controller
      // mounts it), so the static inject below is safe; the memory namespace is
      // resolved through `remoteView` because this plugin mounts it itself.
      const remote = remoteView(ctx)
      /** Props injected into every page component. */
      const face = () => ({ t, remote, ready })

      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: PANEL_ID,
                order: PANEL_ORDER,
                locale: NS,
                label: () => t('settingsTitle'),
                inject: face,
              },
              pages.settings.SettingsPage,
            ),
          ),
        'dsh-memory-pro: settings section',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('main', () =>
            ctx.slots.register(
              {
                name: 'main',
                key: PANEL_ID,
                locale: NS,
                inject: face,
              },
              MemoryTabsPage,
            ),
          ),
        'dsh-memory-pro: memory browser panel',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: PANEL_ORDER,
                locale: NS,
                label: () => t('title'),
              },
              MemoryIcon,
            ),
          ),
        'dsh-memory-pro: sidebar row',
      )
    }

    return {
      // `remote.credentials` is host-provided (the settings controller mounts
      // it before this plugin loads) and lets the model sections store a key
      // without ever writing it into the plugin config. `remote.memory` is
      // deliberately absent: this plugin mounts that namespace itself.
      inject: ['slots', 'locale', 'remote', 'remote.credentials'],
      apply,
    }
  },
})
