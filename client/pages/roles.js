/**
 * Role board page: core/project/broad/thread columns, role counts and pin/unpin.
 *
 * The board reads `roleBoard` (active rows grouped by retrieval role, with the
 * project index left out) and acts through `pin`: a pin gives the row the core
 * role until the chosen lifetime ends, an unpin re-derives the role. Every
 * action reloads the board because the Host commits the pin, its audit row and
 * the role change in one transaction. The physical tier (L1/L2/L3) is only the
 * injection budget now, so it is not a column here.
 *
 * The bottom section lists the role transitions the A0 lifecycle pass recorded;
 * a manual tier move from v0.2 is not a role change and never appears.
 *
 * The page is a page module wrapped into the package-local `client.pages.js`
 * chunk by `client/build-pages.mjs`; see `client/pages/shared.js` for the loader
 * contract.
 */
const React = require('react')
const {
  h,
  styles,
  formatTime,
  formatScore,
  formatCount,
  callRemote,
  useRemoteCall,
  ErrorBox,
  Loading,
  Toast,
  Button,
  SmallButton,
  Select,
  Badge,
  EvidenceIds,
  evidenceIdsOf,
  DataTable,
  Section,
} = require('./shared.js')

/** Board columns, in display order. */
const ROLE_COLUMNS = ['core', 'project', 'broad', 'thread']

/** Locale key of each role name. */
const ROLE_LABEL = {
  core: 'roleCore',
  project: 'roleProject',
  broad: 'roleBroad',
  thread: 'roleThread',
}

/** Locale key of each lifecycle reason; an unknown reason renders verbatim. */
const REASON_LABEL = {
  'promote-hits': 'roleReasonPromoteHits',
  'core-idle': 'roleReasonCoreIdle',
  'core-expired': 'roleReasonCoreExpired',
  'project-idle': 'roleReasonProjectIdle',
}

/** Pin lifetime keys offered per row; the first is the default. */
const PIN_MODES = [
  { value: 'decaying', labelKey: 'pinModeDecaying' },
  { value: 'permanent', labelKey: 'pinModePermanent' },
]

/**
 * Localized role label; an unknown role falls back to its raw value so a role
 * this board has no copy for never renders as `undefined`.
 *
 * @param {(key: string) => string} t Bound locale lookup.
 * @param {string} role Role value from the Host.
 * @returns {string} Display label.
 */
function roleLabel(t, role) {
  const key = ROLE_LABEL[role]
  return key === undefined ? String(role) : t(key)
}

/**
 * Locale key of one lifecycle reason, or `null` for an unknown reason.
 *
 * @param {string} reason `detail.reason` from the audit row.
 * @returns {string|null} A `memory.*` locale key.
 */
function reasonKey(reason) {
  return Object.prototype.hasOwnProperty.call(REASON_LABEL, reason)
    ? REASON_LABEL[reason]
    : null
}

/**
 * Localized pin lifetime label; an unknown mode renders verbatim.
 *
 * @param {(key: string) => string} t Bound locale lookup.
 * @param {string} mode Pin lifetime value.
 * @returns {string} Display label.
 */
function pinModeLabel(t, mode) {
  if (mode === 'permanent') return t('pinModePermanent')
  if (mode === 'decaying') return t('pinModeDecaying')
  return String(mode)
}

/** One role column with its counted header and per-row pin actions. */
function RoleColumn(props) {
  const t = props.t
  const items = props.items || []
  return h(
    'div',
    { style: styles.column },
    h(
      'div',
      { style: styles.columnHead },
      h(
        'h3',
        { style: styles.columnTitle },
        `${roleLabel(t, props.role)} (${formatCount(props.count)})`,
      ),
    ),
    items.length === 0
      ? h('p', { style: styles.hint }, t('roleEmpty'))
      : h(
          'div',
          { style: styles.scrollList },
          items.map((item) => {
            const mode = props.modeOf(item.id)
            const ids = evidenceIdsOf(item)
            const importantDecision =
              item.kind === 'decision' && ids.decisionId !== undefined && ids.evidenceId !== undefined
            return h(
              'div',
              { key: item.id, style: styles.card },
              h('div', { style: styles.cardTitle }, item.l0),
              h(
                'div',
                { style: styles.cardMeta },
                h('span', null, `${t('colScope')}: ${item.scope}`),
                h('span', null, `${t('colKind')}: ${item.kind}`),
                h('span', null, `${t('colImportance')}: ${formatScore(item.importance)}`),
                h('span', null, `${t('lastHitLabel')}: ${formatTime(item.lastHitAt, t('none'))}`),
                h('span', null, `${t('colUpdated')}: ${formatTime(item.updatedAt, t('none'))}`),
                item.pinned ? h(Badge, { tone: 'on' }, t('pinned')) : null,
                item.pinMode === undefined || item.pinMode === null
                  ? null
                  : h('span', null, `${t('pinModeLabel')}: ${pinModeLabel(t, item.pinMode)}`),
              ),
              importantDecision
                ? h('div', { style: styles.cardMeta }, h(EvidenceIds, { t, item }))
                : null,
              h(
                'div',
                { style: styles.rowActions },
                item.pinned
                  ? h(SmallButton, {
                      label: t('unpin'),
                      disabled: props.busyId === item.id,
                      onClick: () => props.onUnpin(item.id),
                    })
                  : h(SmallButton, {
                      label: t('pin'),
                      disabled: props.busyId === item.id,
                      onClick: () => props.onPin(item.id),
                    }),
                item.pinned
                  ? null
                  : h(Select, {
                      value: mode,
                      options: PIN_MODES.map((option) => ({
                        value: option.value,
                        label: t(option.labelKey),
                      })),
                      onChange: (value) => props.onMode(item.id, value),
                    }),
              ),
              item.pinned || mode !== 'permanent'
                ? null
                : h('p', { style: styles.hint }, t('pinPermanentWarning')),
            )
          }),
        ),
  )
}

/**
 * Role board page component rendered inside the memory tab shell.
 */
function RolesPage(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const [perRole, setPerRole] = React.useState(20)
  const [pinModes, setPinModes] = React.useState({})
  const [busyId, setBusyId] = React.useState(null)
  const [actionError, setActionError] = React.useState(null)
  const [toast, setToast] = React.useState(null)

  const call = React.useCallback(
    () => callRemote(remote, ready, 'roleBoard', [{ perRole }], t),
    [remote, ready, t, perRole],
  )
  const { data, error, loading, reload } = useRemoteCall(call, [perRole])

  React.useEffect(() => {
    if (toast === null) return undefined
    const timer = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(timer)
  }, [toast])

  /** Lifetime the user picked for one row; decaying is the Host default. */
  const modeOf = (id) =>
    Object.prototype.hasOwnProperty.call(pinModes, id) ? pinModes[id] : 'decaying'
  const chooseMode = (id, mode) => {
    setPinModes((current) => Object.assign({}, current, { [id]: mode }))
  }

  const applyPin = async (input) => {
    setBusyId(input.id)
    setActionError(null)
    try {
      await callRemote(remote, ready, 'pin', [input], t)
      setToast(input.pinned ? t('tierPinned') : t('tierUnpinned'))
      reload()
    } catch (failure) {
      setActionError(failure)
    } finally {
      setBusyId(null)
    }
  }

  const pin = (id) => applyPin({ id, pinned: true, mode: modeOf(id) })
  const unpin = (id) => applyPin({ id, pinned: false })

  const changeColumns = [
    { key: 'at', label: t('colTime'), render: (row) => formatTime(row.at, t('none')) },
    { key: 'l0', label: t('colMemory'), render: (row) => row.l0 || t('none') },
    { key: 'from', label: t('colFromRole'), render: (row) => roleLabel(t, row.from) },
    { key: 'to', label: t('colToRole'), render: (row) => roleLabel(t, row.to) },
    {
      key: 'reason',
      label: t('colReason'),
      render: (row) => {
        const key = reasonKey(row.reason)
        return key === null ? row.reason : t(key)
      },
    },
  ]

  const counts = data === undefined ? null : data.counts

  return h(
    'div',
    { style: styles.page },
    h('h1', { style: styles.pageTitle }, t('rolesTitle')),
    h('p', { style: styles.pageLead }, t('rolesIntro')),

    h(
      'div',
      { style: styles.toolbar },
      h(Select, {
        value: String(perRole),
        options: ['5', '10', '20', '50'].map((value) => ({
          value,
          label: `${t('perRoleLabel')}: ${value}`,
        })),
        onChange: (value) => setPerRole(Number(value)),
      }),
      h(Button, { label: t('refresh'), onClick: reload }),
      h('span', { style: styles.toolbarSpacer }),
      data === undefined
        ? null
        : h(
            'span',
            { style: styles.muted },
            `${t('roleArchived')}: ${formatCount(counts.archived)} · ${t('rolePinnedCount')}: ${formatCount(
              data.pinnedCount,
            )}`,
          ),
    ),

    actionError === null ? null : h(ErrorBox, { t, error: actionError }),

    error !== undefined
      ? h(ErrorBox, { t, error, onRetry: reload })
      : loading
        ? h(Loading, { t })
        : h(
            React.Fragment,
            null,
            h(
              'div',
              { style: styles.columns },
              (ROLE_COLUMNS || []).map((role) =>
                h(RoleColumn, {
                  key: role,
                  t,
                  role,
                  count: counts[role],
                  items: data.columns[role],
                  busyId,
                  modeOf,
                  onMode: chooseMode,
                  onPin: pin,
                  onUnpin: unpin,
                }),
              ),
            ),
            h(
              Section,
              { title: t('roleChangesTitle'), hint: t('roleChangesHint') },
              h(DataTable, {
                columns: changeColumns,
                rows: data === undefined ? [] : data.recentChanges,
                rowKey: (row) => `${row.at}-${row.id}-${row.from}-${row.to}`,
                emptyLabel: t('noRoleChanges'),
              }),
            ),
          ),

    h(Toast, { text: toast }),
  )
}

module.exports = { RolesPage, roleLabel, reasonKey, pinModeLabel, ROLE_COLUMNS }