/**
 * Shared React helpers of the memory UI.
 *
 * This file is a page module: it is wrapped by `client/build-pages.mjs` into the
 * package-local `client.pages.js` chunk and materialized by `client/index.js`
 * through `require.async`. It uses CommonJS because that is the module form the
 * DSH browser loader can materialize; plain `node --check` still accepts it.
 *
 * No external dependencies beyond `react` (a platform seed word). Every visible
 * string comes from the caller's `t`, which is bound to the `memory` locale
 * namespace.
 */
const React = require('react')

const h = React.createElement

/**
 * Inline style tokens.
 *
 * Colors come from the host theme aliases (`--dsw-alias-*`) instead of literal
 * values, so the pages follow the light/dark theme and any user token override.
 * Backgrounds that need a translucent tint are built with `color-mix` over a
 * state alias rather than a hardcoded rgba. The token list was verified against
 * the installed `@deepseek-ai/dsh-client-ui-theme` bundle (`Theme.listTokens`
 * plus the plugin-manager/ACP client sources).
 */
const styles = {
  page: {
    display: 'flex',
    flexDirection: 'column',
    gap: 18,
    padding: '20px 24px 40px',
    fontSize: 13,
    lineHeight: 1.5,
    color: 'var(--dsw-alias-label-primary)',
  },
  pageTitle: {
    margin: 0,
    fontSize: 18,
    fontWeight: 600,
    color: 'var(--dsw-alias-label-primary)',
  },
  pageLead: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    padding: 16,
    border: '0.5px solid var(--dsw-alias-settings-card-stroke)',
    borderRadius: 'var(--dsw-radius-md)',
    background: 'var(--dsw-alias-settings-card-fill)',
  },
  sectionHead: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
  sectionTitle: {
    margin: 0,
    fontSize: 14,
    fontWeight: 600,
    color: 'var(--dsw-alias-label-primary)',
  },
  hint: { margin: 0, color: 'var(--dsw-alias-label-tertiary)', fontSize: 12.5 },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
    gap: 14,
  },
  field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 150 },
  label: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  input: {
    minWidth: 120,
    padding: '5px 8px',
    borderRadius: 'var(--dsw-radius-xs)',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 13,
    fontFamily: 'inherit',
  },
  textarea: {
    minWidth: 120,
    minHeight: 76,
    padding: '6px 8px',
    borderRadius: 'var(--dsw-radius-xs)',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 12.5,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    resize: 'vertical',
  },
  select: {
    padding: '5px 8px',
    borderRadius: 'var(--dsw-radius-xs)',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 13,
    fontFamily: 'inherit',
  },
  button: {
    padding: '5px 12px',
    borderRadius: 'var(--dsw-radius-sm)',
    border: '0.5px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 12.5,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  buttonPrimary: {
    background: 'var(--dsw-alias-button-primary-fill)',
    borderColor: 'var(--dsw-alias-button-primary-fill)',
    color: 'var(--dsw-alias-label-primary-foreground)',
  },
  buttonDanger: {
    background: 'var(--dsw-alias-state-error-primary)',
    borderColor: 'var(--dsw-alias-state-error-primary)',
    color: 'var(--dsw-alias-label-primary-foreground)',
  },
  toolbar: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  toolbarSpacer: { flex: '1 1 auto' },
  tableWrap: {
    overflowX: 'auto',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 'var(--dsw-radius-sm)',
  },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 },
  th: {
    textAlign: 'left',
    padding: '7px 9px',
    borderBottom: '1px solid var(--dsw-alias-border-l2)',
    fontWeight: 600,
    whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-label-secondary)',
    background: 'var(--dsw-alias-bg-layer-2)',
  },
  td: {
    padding: '6px 9px',
    borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
    verticalAlign: 'top',
  },
  clickableRow: { cursor: 'pointer' },
  badge: {
    display: 'inline-block',
    marginLeft: 4,
    padding: '0 7px',
    borderRadius: 999,
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-secondary)',
    fontSize: 11.5,
    whiteSpace: 'nowrap',
  },
  badgeOn: {
    background: 'var(--dsw-alias-state-success-tertiary)',
    color: 'var(--dsw-alias-label-primary)',
  },
  badgeWarn: {
    background: 'var(--dsw-alias-state-warn-tertiary)',
    color: 'var(--dsw-alias-label-primary)',
  },
  error: {
    padding: '8px 10px',
    borderRadius: 'var(--dsw-radius-sm)',
    border: '1px solid var(--dsw-alias-state-error-primary)',
    background:
      'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    fontSize: 12.5,
  },
  notice: {
    padding: '8px 10px',
    borderRadius: 'var(--dsw-radius-sm)',
    border: '1px solid var(--dsw-alias-state-success-primary)',
    background:
      'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
    whiteSpace: 'pre-wrap',
    fontSize: 12.5,
  },
  warning: {
    padding: '8px 10px',
    borderRadius: 'var(--dsw-radius-sm)',
    border: '1px solid var(--dsw-alias-state-warn-primary)',
    background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
    whiteSpace: 'pre-wrap',
    fontSize: 12.5,
  },
  muted: { color: 'var(--dsw-alias-label-tertiary)' },
  modalOverlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    background: 'var(--dsw-alias-bg-mask-2)',
  },
  modal: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    width: '100%',
    maxWidth: 880,
    maxHeight: '88vh',
    overflowY: 'auto',
    padding: 20,
    borderRadius: 'var(--dsw-radius-md)',
    border: '0.5px solid var(--dsw-alias-border-l3)',
    background: 'var(--dsw-alias-bg-overlay)',
    color: 'var(--dsw-alias-label-primary)',
    boxShadow: 'var(--dsw-elevation-prominent)',
  },
  modalHead: { display: 'flex', alignItems: 'center', gap: 10 },
  modalTitle: { margin: 0, fontSize: 15, fontWeight: 600 },
  modalFooter: { display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' },
  pre: {
    margin: 0,
    padding: 10,
    borderRadius: 'var(--dsw-radius-sm)',
    border: '0.5px solid var(--dsw-alias-border-l1)',
    background: 'var(--dsw-alias-markdown-code-block)',
    overflow: 'auto',
    maxHeight: 200,
    fontSize: 12,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  kv: {
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    gap: '5px 14px',
    fontSize: 12.5,
  },
  pagination: { display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end' },
  scrollList: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 200, overflowY: 'auto' },
  tabs: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: 2,
    flexWrap: 'wrap',
    padding: 'calc(14px + var(--dsh-frame-top-clearance, 0px)) 24px 0',
    borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
  },
  tab: {
    padding: '7px 12px',
    marginBottom: -1,
    border: 'none',
    borderBottom: '2px solid transparent',
    // The reset is explicit: React's inline-style diffing can leave a cleared
    // longhand behind a shorthand, so every tab always declares the color and
    // `tabActive` is the only thing that switches it. Exactly one tab is
    // underlined at a time.
    borderBottomColor: 'transparent',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    fontFamily: 'inherit',
    fontSize: 13,
    cursor: 'pointer',
  },
  tabActive: {
    color: 'var(--dsw-alias-label-primary)',
    borderBottomColor: 'var(--dsw-alias-label-primary)',
    fontWeight: 600,
  },
  columns: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
    gap: 14,
    alignItems: 'start',
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    padding: 12,
    border: '0.5px solid var(--dsw-alias-settings-card-stroke)',
    borderRadius: 'var(--dsw-radius-md)',
    background: 'var(--dsw-alias-settings-card-fill)',
  },
  columnHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  columnTitle: { margin: 0, fontSize: 13.5, fontWeight: 600 },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    padding: '8px 10px',
    border: '0.5px solid var(--dsw-alias-border-l1)',
    borderRadius: 'var(--dsw-radius-xs)',
    background: 'var(--dsw-alias-bg-layer-1)',
  },
  cardTitle: { fontSize: 12.5, wordBreak: 'break-word', color: 'var(--dsw-alias-label-primary)' },
  cardMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 8,
    fontSize: 11.5,
    color: 'var(--dsw-alias-label-tertiary)',
  },
  rowActions: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 },
  smallButton: {
    padding: '2px 8px',
    borderRadius: 'var(--dsw-radius-xs)',
    border: '0.5px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 11.5,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  toast: {
    position: 'fixed',
    left: '50%',
    bottom: 24,
    zIndex: 1100,
    transform: 'translateX(-50%)',
    padding: '8px 14px',
    borderRadius: 'var(--dsw-radius-sm)',
    background: 'var(--dsw-alias-toast-bg)',
    color: 'var(--dsw-alias-toast-label)',
    boxShadow: 'var(--dsw-elevation-prominent)',
    fontSize: 12.5,
  },
}

/**
 * Main-panel page style: the settings section is rendered inside its own frame,
 * but the sidebar `main` panel sits below the desktop title-bar caption buttons,
 * whose reserved top area is published as `--dsh-frame-top-clearance` (0 on
 * platforms without a custom title bar).
 */
styles.mainPage = Object.assign({}, styles.page, {
  paddingTop: 'calc(20px + var(--dsh-frame-top-clearance, 0px))',
})

/** Format an epoch-ms timestamp for display; unknown times read as an em dash. */
function formatTime(value, empty) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return empty || '—'
  try {
    return new Date(value).toLocaleString()
  } catch {
    return String(value)
  }
}

/** Format an importance-like value in [0, 1] as a percentage. */
function formatScore(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `${String(Math.round(value * 100))}%`
}

/** Format a count. */
function formatCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—'
}

/**
 * Call one `memory` Remote method and unwrap the `RemoteResult` envelope.
 *
 * The namespace is mounted by `apply` in `client/index.js`; `ready` is the
 * promise of that mount, so a page rendered during startup still waits for it.
 * A failure branch becomes a thrown `Error` carrying the Remote code, which the
 * page shows inline.
 */
async function callRemote(remote, ready, method, args, t) {
  if (ready !== undefined && ready !== null) await ready
  const namespace = remote === undefined || remote === null ? undefined : remote.memory
  if (namespace === undefined || typeof namespace[method] !== 'function') {
    const unavailable = new Error(t('remoteUnavailable'))
    unavailable.code = 'memory/remote-unavailable'
    throw unavailable
  }
  const result = await namespace[method].apply(namespace, args || [])
  if (result !== null && typeof result === 'object' && result.ok === false) {
    const failure = new Error(
      result.error !== undefined && typeof result.error.message === 'string'
        ? result.error.message
        : t('remoteFailed'),
    )
    if (result.error !== undefined && typeof result.error.code === 'string') {
      failure.code = result.error.code
    }
    throw failure
  }
  if (result !== null && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'value')) {
    return result.value
  }
  return result
}

/**
 * Run one Remote read and expose `{ data, error, loading, reload }`.
 *
 * The effect re-runs whenever one member of `deps` changes and whenever
 * `reload()` is called; a response that arrives after an unmount or after a
 * newer request started is discarded.
 */
function useRemoteCall(call, deps) {
  const [state, setState] = React.useState({ loading: true, data: undefined, error: undefined })
  const [nonce, setNonce] = React.useState(0)
  const reload = React.useCallback(() => {
    setNonce((current) => current + 1)
  }, [])
  const dependencyKey = JSON.stringify(deps || [])
  React.useEffect(() => {
    let alive = true
    setState({ loading: true, data: undefined, error: undefined })
    Promise.resolve()
      .then(call)
      .then(
        (data) => {
          if (alive) setState({ loading: false, data, error: undefined })
        },
        (error) => {
          if (alive) setState({ loading: false, data: undefined, error })
        },
      )
    return () => {
      alive = false
    }
    // `call` is intentionally not a dependency: pages pass a stable deps key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dependencyKey, nonce])
  return { loading: state.loading, data: state.data, error: state.error, reload }
}

/** Inline error with an optional retry action. */
function ErrorBox(props) {
  const error = props.error
  const message =
    error instanceof Error ? error.message : error === undefined ? '' : String(error)
  const code = error instanceof Error && typeof error.code === 'string' ? error.code : undefined
  return h(
    'div',
    { style: styles.error, role: 'alert' },
    h('div', null, message, code === undefined ? null : ` (${code})`),
    props.onRetry === undefined
      ? null
      : h(
          'div',
          { style: { marginTop: 8 } },
          h(Button, { onClick: props.onRetry, label: props.t('retry') }),
        ),
  )
}

/** Quiet loading placeholder. */
function Loading(props) {
  return h('p', { style: styles.muted }, props.label || props.t('loading'))
}

/**
 * Clamp a page offset to a page that still contains rows.
 *
 * Deleting the last row of the last page shrinks `total` under the current
 * `offset`; without this clamp the next render asks for an empty page and the
 * pagination label reads like "Page 2 / 1".
 *
 * @param total Total number of matching rows.
 * @param limit Current page size.
 * @param offset Requested offset.
 * @returns The offset of the last non-empty page, or 0 for an empty result.
 */
function clampOffset(total, limit, offset) {
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return 0
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return 0
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset <= 0) return 0
  const lastPageOffset = Math.max(0, Math.floor((total - 1) / limit) * limit)
  return Math.min(Math.floor(offset), lastPageOffset)
}

/** Transient status message; the caller owns auto-dismiss timing. */
function Toast(props) {
  if (props.text === undefined || props.text === null || props.text === '') return null
  return h('div', { style: styles.toast, role: 'status', 'aria-live': 'polite' }, props.text)
}

/** Themed button. */
function Button(props) {
  const variant = props.variant
  const style = Object.assign(
    {},
    styles.button,
    variant === 'primary' ? styles.buttonPrimary : null,
    variant === 'danger' ? styles.buttonDanger : null,
    props.disabled === true ? { opacity: 0.55, cursor: 'default' } : null,
    props.style,
  )
  return h(
    'button',
    {
      type: 'button',
      style,
      disabled: props.disabled === true,
      onClick: props.disabled === true ? undefined : props.onClick,
      title: props.title,
    },
    props.label,
  )
}

/** Compact inline action button used inside cards and table rows. */
function SmallButton(props) {
  const style = Object.assign(
    {},
    styles.smallButton,
    props.variant === 'danger' ? styles.buttonDanger : null,
    props.disabled === true ? { opacity: 0.55, cursor: 'default' } : null,
  )
  return h(
    'button',
    {
      type: 'button',
      style,
      disabled: props.disabled === true,
      title: props.title,
      onClick: props.disabled === true ? undefined : props.onClick,
    },
    props.label,
  )
}

/** Labeled form control. */
function Field(props) {
  return h(
    'label',
    { style: styles.field },
    h('span', { style: styles.label }, props.label),
    props.children,
    props.hint === undefined ? null : h('span', { style: styles.hint }, props.hint),
  )
}

/** Text input convenience wrapper. */
function TextInput(props) {
  return h('input', {
    type: props.type || 'text',
    style: styles.input,
    value: props.value,
    placeholder: props.placeholder,
    min: props.min,
    max: props.max,
    step: props.step,
    onChange: (event) => props.onChange(event.target.value),
  })
}

/** Number input that reports a parsed number (or the raw string while invalid). */
function NumberInput(props) {
  return h('input', {
    type: 'number',
    style: styles.input,
    value: props.value,
    min: props.min,
    max: props.max,
    step: props.step === undefined ? 1 : props.step,
    onChange: (event) => {
      const raw = event.target.value
      const parsed = Number(raw)
      props.onChange(raw === '' || !Number.isFinite(parsed) ? null : parsed)
    },
  })
}

/** Select control with `[{ value, label }]` options. */
function Select(props) {
  return h(
    'select',
    {
      style: props.style === undefined ? styles.select : Object.assign({}, styles.select, props.style),
      value: props.value,
      onChange: (event) => props.onChange(event.target.value),
    },
    (props.options || []).map((option) =>
      h('option', { key: option.value, value: option.value }, option.label),
    ),
  )
}

/** Checkbox row. */
function Checkbox(props) {
  return h(
    'label',
    { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' } },
    h('input', {
      type: 'checkbox',
      checked: props.checked,
      onChange: (event) => props.onChange(event.target.checked),
    }),
    h('span', null, props.label),
  )
}

/**
 * Controlled tab bar (`tabs` = `[{ key, labelKey }]`).
 *
 * The parent owns the active tab. Roving `tabIndex` keeps one stop in the tab
 * order; ArrowLeft/ArrowRight/Home/End select a sibling, which is the WAI-ARIA
 * tab pattern. The panel the parent renders next to this bar carries
 * `role="tabpanel"` with `id={`${idPrefix}-panel-${active}`}`.
 */
function Tabs(props) {
  const tabs = props.tabs || []
  const prefix = props.idPrefix || 'tab'
  const onChange = props.onChange
  const current = Math.max(0, tabs.findIndex((tab) => tab.key === props.active))
  const select = (index) => {
    const tab = tabs[index]
    if (tab === undefined) return
    onChange(tab.key)
    if (typeof document !== 'undefined' && document !== null) {
      const node = document.getElementById(`${prefix}-tab-${tab.key}`)
      if (node !== null && typeof node.focus === 'function') node.focus()
    }
  }
  const onKeyDown = (event) => {
    if (tabs.length === 0) return
    let next = null
    if (event.key === 'ArrowRight') next = (current + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    if (next === null) return
    event.preventDefault()
    select(next)
  }
  return h(
    'div',
    { style: styles.tabs, role: 'tablist', 'aria-label': props.t('tabsLabel'), onKeyDown },
    ...tabs.map((tab) =>
      h(
        'button',
        {
          key: tab.key,
          type: 'button',
          role: 'tab',
          id: `${prefix}-tab-${tab.key}`,
          'aria-selected': tab.key === props.active,
          'aria-controls': `${prefix}-panel-${tab.key}`,
          tabIndex: tab.key === props.active ? 0 : -1,
          style: Object.assign(
            {},
            styles.tab,
            tab.key === props.active ? styles.tabActive : null,
          ),
          onClick: () => select(tabs.indexOf(tab)),
        },
        props.t(tab.labelKey),
      ),
    ),
  )
}

/** Small status pill. */
function Badge(props) {
  const style = Object.assign({}, styles.badge, props.tone === 'on' ? styles.badgeOn : null, props.tone === 'warn' ? styles.badgeWarn : null)
  return h('span', { style }, props.children)
}

/** A non-empty string field, or `undefined` when the Host omitted it. */
function identifierText(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/**
 * Read DEC/EVD identifiers from either the v0.8 top-level projection or the
 * legacy/current provenance object. Keeping the fallback lets the browser show
 * identifiers before every Remote projection has been upgraded.
 */
function evidenceIdsOf(item) {
  const source = item !== null && typeof item === 'object' ? item : {}
  const provenance =
    source.provenance !== null && typeof source.provenance === 'object' && !Array.isArray(source.provenance)
      ? source.provenance
      : {}
  return {
    decisionId: identifierText(source.decisionId) ?? identifierText(provenance.decisionId),
    evidenceId: identifierText(source.evidenceId) ?? identifierText(provenance.evidenceId),
  }
}

/** Compact identifier for dense cards; the complete value remains in the tooltip. */
function compactIdentifier(value) {
  return value.length <= 24 ? value : `${value.slice(0, 15)}…${value.slice(-4)}`
}

/** DEC/EVD badges shared by search rows and the role board. */
function EvidenceIds(props) {
  const ids = evidenceIdsOf(props.item)
  return h(
    React.Fragment,
    null,
    ids.decisionId === undefined
      ? null
      : h(Badge, { title: ids.decisionId }, `${props.t('decisionIdShort')}: ${compactIdentifier(ids.decisionId)}`),
    ids.evidenceId === undefined
      ? null
      : h(Badge, { title: ids.evidenceId }, `${props.t('evidenceIdShort')}: ${compactIdentifier(ids.evidenceId)}`),
  )
}

/** Card-like section with an optional action row. */
function Section(props) {
  return h(
    'section',
    { style: styles.section },
    h(
      'div',
      { style: styles.sectionHead },
      h('h3', { style: styles.sectionTitle }, props.title),
      props.hint === undefined ? null : h('p', { style: styles.hint }, props.hint),
      h('span', { style: styles.toolbarSpacer }),
      props.actions,
    ),
    props.children,
  )
}

/** Simple key/value grid; values are React children. */
function KeyValues(props) {
  const entries = props.entries || []
  return h(
    'div',
    { style: styles.kv },
    entries.map((entry) =>
      h(React.Fragment, { key: entry.key }, h('span', { style: styles.muted }, entry.label), h('span', null, entry.value)),
    ),
  )
}

/**
 * Table over `columns` (`[{ key, label, render? }]`).
 *
 * A row is clickable when `onRowClick` is supplied; the whole row invokes it,
 * and keyboard users get it through a focusable row plus Enter/Space (the
 * button-in-cell alternative would split the click target from the row).
 */
function DataTable(props) {
  const columns = props.columns || []
  const rows = props.rows || []
  const clickable = typeof props.onRowClick === 'function'
  if (rows.length === 0) return h('p', { style: styles.hint }, props.emptyLabel || '')
  return h(
    'div',
    { style: styles.tableWrap },
    h(
      'table',
      { style: styles.table },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          columns.map((column) => h('th', { key: column.key, style: styles.th }, column.label)),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((row) =>
          h(
            'tr',
            {
              key: props.rowKey === undefined ? row.id : props.rowKey(row),
              style: clickable ? styles.clickableRow : undefined,
              tabIndex: clickable ? 0 : undefined,
              onClick: clickable ? () => props.onRowClick(row) : undefined,
              onKeyDown: clickable
                ? (event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    props.onRowClick(row)
                  }
                : undefined,
            },
            columns.map((column) =>
              h(
                'td',
                { key: column.key, style: styles.td },
                column.render === undefined ? row[column.key] : column.render(row),
              ),
            ),
          ),
        ),
      ),
    ),
  )
}

/** Offset/limit pagination; disabled at the edges. */
function Pagination(props) {
  const total = typeof props.total === 'number' ? props.total : 0
  const limit = props.limit
  const offset = props.offset
  const pages = Math.max(1, Math.ceil(total / limit))
  // The parent clamps `offset` after a delete; the label stays correct for the
  // render between the shrinking result and that clamp.
  const page = Math.min(Math.max(1, Math.floor(offset / limit) + 1), pages)
  return h(
    'div',
    { style: styles.pagination },
    h('span', { style: styles.muted }, `${props.t('page')} ${page} / ${pages}`),
    h(Button, {
      label: props.t('prev'),
      disabled: offset <= 0,
      onClick: () => props.onChange(Math.max(0, offset - limit)),
    }),
    h(Button, {
      label: props.t('next'),
      disabled: offset + limit >= total,
      onClick: () => props.onChange(offset + limit),
    }),
  )
}

/**
 * Modal dialog: overlay click and Escape close it, focus moves into the dialog
 * on mount and Tab wraps inside it, so the page behind stays unreachable.
 */
function Modal(props) {
  const dialogRef = React.useRef(null)
  const onClose = props.onClose
  React.useEffect(() => {
    const node = dialogRef.current
    if (node === null) return
    const first = firstFocusable(node)
    if (first !== undefined) first.focus()
    else node.focus()
  }, [])
  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])
  const trapTab = (event) => {
    if (event.key !== 'Tab') return
    const node = dialogRef.current
    if (node === null) return
    const focusable = focusableIn(node)
    if (focusable.length === 0) {
      event.preventDefault()
      node.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }
  return h(
    'div',
    {
      style: styles.modalOverlay,
      onClick: (event) => {
        if (event.target === event.currentTarget) onClose()
      },
    },
    h(
      'div',
      {
        ref: dialogRef,
        style: styles.modal,
        role: 'dialog',
        tabIndex: -1,
        'aria-modal': 'true',
        'aria-label': props.title,
        onKeyDown: trapTab,
      },
      h(
        'div',
        { style: styles.modalHead },
        h('h2', { style: styles.modalTitle }, props.title),
        h('span', { style: styles.toolbarSpacer }),
        props.headActions,
      ),
      props.children,
      props.footer === undefined ? null : h('div', { style: styles.modalFooter }, props.footer),
    ),
  )
}

/** Selector of the controls a dialog may focus, in document order. */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Every focusable control below one node. */
function focusableIn(node) {
  return Array.prototype.slice.call(node.querySelectorAll(FOCUSABLE_SELECTOR))
}

/** The first focusable control below one node. */
function firstFocusable(node) {
  return focusableIn(node)[0]
}

/** Pretty JSON of an unknown value. */
function jsonText(value) {
  if (value === undefined || value === null) return '—'
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

module.exports = {
  h,
  React,
  styles,
  formatTime,
  formatScore,
  formatCount,
  clampOffset,
  callRemote,
  useRemoteCall,
  ErrorBox,
  Loading,
  Toast,
  Button,
  SmallButton,
  Field,
  TextInput,
  NumberInput,
  Select,
  Checkbox,
  Tabs,
  Badge,
  EvidenceIds,
  evidenceIdsOf,
  Section,
  KeyValues,
  DataTable,
  Pagination,
  Modal,
  jsonText,
}

