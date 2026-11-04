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

/** Inline style tokens; theme-neutral and usable in light and dark pages. */
const styles = {
  page: {
    display: 'flex',
    flexDirection: 'column',
    gap: 18,
    padding: '20px 24px 40px',
    fontSize: 13,
    lineHeight: 1.5,
    color: 'inherit',
  },
  pageTitle: { margin: 0, fontSize: 18, fontWeight: 600 },
  pageLead: { margin: 0, opacity: 0.72 },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    padding: 16,
    border: '1px solid rgba(127, 127, 127, 0.32)',
    borderRadius: 10,
  },
  sectionHead: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
  sectionTitle: { margin: 0, fontSize: 14, fontWeight: 600 },
  hint: { margin: 0, opacity: 0.68, fontSize: 12.5 },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
    gap: 14,
  },
  field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 150 },
  label: { fontSize: 12, opacity: 0.75 },
  input: {
    minWidth: 120,
    padding: '5px 8px',
    borderRadius: 6,
    border: '1px solid rgba(127, 127, 127, 0.4)',
    background: 'transparent',
    color: 'inherit',
    fontSize: 13,
    fontFamily: 'inherit',
  },
  textarea: {
    minWidth: 120,
    minHeight: 76,
    padding: '6px 8px',
    borderRadius: 6,
    border: '1px solid rgba(127, 127, 127, 0.4)',
    background: 'transparent',
    color: 'inherit',
    fontSize: 12.5,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    resize: 'vertical',
  },
  select: {
    padding: '5px 8px',
    borderRadius: 6,
    border: '1px solid rgba(127, 127, 127, 0.4)',
    background: 'Canvas',
    color: 'CanvasText',
    fontSize: 13,
    fontFamily: 'inherit',
  },
  button: {
    padding: '5px 12px',
    borderRadius: 7,
    border: '1px solid rgba(127, 127, 127, 0.4)',
    background: 'rgba(127, 127, 127, 0.12)',
    color: 'inherit',
    fontSize: 12.5,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  buttonPrimary: {
    background: 'rgba(64, 128, 255, 0.22)',
    borderColor: 'rgba(64, 128, 255, 0.55)',
  },
  buttonDanger: {
    background: 'rgba(220, 70, 70, 0.2)',
    borderColor: 'rgba(220, 70, 70, 0.55)',
  },
  toolbar: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  toolbarSpacer: { flex: '1 1 auto' },
  tableWrap: {
    overflowX: 'auto',
    border: '1px solid rgba(127, 127, 127, 0.25)',
    borderRadius: 8,
  },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 },
  th: {
    textAlign: 'left',
    padding: '7px 9px',
    borderBottom: '1px solid rgba(127, 127, 127, 0.35)',
    fontWeight: 600,
    whiteSpace: 'nowrap',
    background: 'rgba(127, 127, 127, 0.08)',
  },
  td: {
    padding: '6px 9px',
    borderBottom: '1px solid rgba(127, 127, 127, 0.16)',
    verticalAlign: 'top',
  },
  clickableRow: { cursor: 'pointer' },
  badge: {
    display: 'inline-block',
    padding: '0 7px',
    borderRadius: 999,
    background: 'rgba(127, 127, 127, 0.18)',
    fontSize: 11.5,
    whiteSpace: 'nowrap',
  },
  badgeOn: { background: 'rgba(60, 170, 90, 0.24)' },
  badgeWarn: { background: 'rgba(220, 160, 40, 0.26)' },
  error: {
    padding: '8px 10px',
    borderRadius: 8,
    border: '1px solid rgba(220, 70, 70, 0.5)',
    background: 'rgba(220, 70, 70, 0.12)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    fontSize: 12.5,
  },
  notice: {
    padding: '8px 10px',
    borderRadius: 8,
    border: '1px solid rgba(60, 170, 90, 0.45)',
    background: 'rgba(60, 170, 90, 0.12)',
    whiteSpace: 'pre-wrap',
    fontSize: 12.5,
  },
  warning: {
    padding: '8px 10px',
    borderRadius: 8,
    border: '1px solid rgba(220, 160, 40, 0.5)',
    background: 'rgba(220, 160, 40, 0.12)',
    whiteSpace: 'pre-wrap',
    fontSize: 12.5,
  },
  muted: { opacity: 0.65 },
  modalOverlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    background: 'rgba(0, 0, 0, 0.45)',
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
    borderRadius: 12,
    border: '1px solid rgba(127, 127, 127, 0.4)',
    background: 'Canvas',
    color: 'CanvasText',
    boxShadow: '0 18px 48px rgba(0, 0, 0, 0.35)',
  },
  modalHead: { display: 'flex', alignItems: 'center', gap: 10 },
  modalTitle: { margin: 0, fontSize: 15, fontWeight: 600 },
  modalFooter: { display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' },
  pre: {
    margin: 0,
    padding: 10,
    borderRadius: 8,
    background: 'rgba(127, 127, 127, 0.12)',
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
}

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

/** Small status pill. */
function Badge(props) {
  const style = Object.assign({}, styles.badge, props.tone === 'on' ? styles.badgeOn : null, props.tone === 'warn' ? styles.badgeWarn : null)
  return h('span', { style }, props.children)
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
 * A row is clickable when `onRowClick` is supplied; the whole row invokes it.
 */
function DataTable(props) {
  const columns = props.columns || []
  const rows = props.rows || []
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
              style: props.onRowClick === undefined ? undefined : styles.clickableRow,
              onClick: props.onRowClick === undefined ? undefined : () => props.onRowClick(row),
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
  const page = Math.floor(offset / limit) + 1
  const pages = Math.max(1, Math.ceil(total / limit))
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

/** Modal dialog: overlay click and Escape close it. */
function Modal(props) {
  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props])
  return h(
    'div',
    {
      style: styles.modalOverlay,
      onClick: (event) => {
        if (event.target === event.currentTarget) props.onClose()
      },
    },
    h(
      'div',
      { style: styles.modal, role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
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
  callRemote,
  useRemoteCall,
  ErrorBox,
  Loading,
  Button,
  Field,
  TextInput,
  NumberInput,
  Select,
  Checkbox,
  Badge,
  Section,
  KeyValues,
  DataTable,
  Pagination,
  Modal,
  jsonText,
}

