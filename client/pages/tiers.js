/**
 * Tier board page: L1/L2/L3 columns, manual promote/demote/pin and dream runs.
 *
 * The page reads `tierBoard` and acts through `promote`/`demote`/`pin`; every
 * action reloads the board because the Host commits the tier change and its
 * audit row in one transaction. "Run dream now" calls `dreamRun`, which reports
 * a busy/disabled schedule in-band (the page does not turn that into an error).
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
  DataTable,
  Section,
} = require('./shared.js')

/** Locale key of each tier label. */
const TIER_LABEL = { 1: 'tierL1', 2: 'tierL2', 3: 'tierL3' }

/** Locale key of each audit-reason label the board can display. */
const REASON_LABEL = {
  promote: 'tierReasonPromote',
  demote: 'tierReasonDemote',
  'l1-idle': 'tierReasonL1Idle',
  'l2-idle': 'tierReasonL2Idle',
  revive: 'tierReasonRevive',
  forget: 'tierReasonForget',
  pin: 'tierReasonPin',
  unpin: 'tierReasonUnpin',
  manual: 'tierReasonManual',
}

/**
 * Locale key of one audited tier transition, or `null` for an unknown action.
 *
 * @param {string} reason Audit action name.
 * @returns {string|null} A `memory.*` locale key.
 */
function reasonKey(reason) {
  return Object.prototype.hasOwnProperty.call(REASON_LABEL, reason)
    ? REASON_LABEL[reason]
    : null
}

/** Localized tier label. */
function tierLabel(t, tier) {
  const key = TIER_LABEL[tier]
  return key === undefined ? `L${tier}` : t(key)
}

/** One tier column with its counted header and per-row actions. */
function TierColumn(props) {
  const t = props.t
  const items = props.items || []
  return h(
    'div',
    { style: styles.column },
    h(
      'div',
      { style: styles.columnHead },
      h('h3', { style: styles.columnTitle }, tierLabel(t, props.tier)),
      h('span', { style: styles.muted }, formatCount(props.count)),
    ),
    items.length === 0
      ? h('p', { style: styles.hint }, t('tierEmpty'))
      : h(
          'div',
          { style: styles.scrollList },
          items.map((item) =>
            h(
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
              ),
              h(
                'div',
                { style: styles.rowActions },
                h(SmallButton, {
                  label: t('promote'),
                  title: item.tier === 1 ? t('tierBoundaryTop') : undefined,
                  disabled: item.pinned || item.tier === 1 || props.busy === item.id,
                  onClick: () => props.onAct('promote', item.id),
                }),
                h(SmallButton, {
                  label: t('demote'),
                  title: item.tier === 3 ? t('tierBoundaryBottom') : undefined,
                  disabled: item.pinned || item.tier === 3 || props.busy === item.id,
                  onClick: () => props.onAct('demote', item.id),
                }),
                h(SmallButton, {
                  label: item.pinned ? t('unpin') : t('pin'),
                  disabled: props.busy === item.id,
                  onClick: () => props.onPin(item.id, item.pinned !== true),
                }),
              ),
            ),
          ),
        ),
  )
}

/**
 * Tier board page component rendered inside the memory tab shell.
 */
function TiersPage(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const [perTier, setPerTier] = React.useState(20)
  const [busyId, setBusyId] = React.useState(null)
  const [actionError, setActionError] = React.useState(null)
  const [toast, setToast] = React.useState(null)
  const [runBusy, setRunBusy] = React.useState(false)

  const call = React.useCallback(
    () => callRemote(remote, ready, 'tierBoard', [{ perTier }], t),
    [remote, ready, t, perTier],
  )
  const { data, error, loading, reload } = useRemoteCall(call, [perTier])

  React.useEffect(() => {
    if (toast === null) return undefined
    const timer = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(timer)
  }, [toast])

  const act = async (method, id) => {
    setBusyId(id)
    setActionError(null)
    try {
      await callRemote(remote, ready, method, [{ id }], t)
      setToast(t(method === 'promote' ? 'tierPromoted' : 'tierDemoted'))
      reload()
    } catch (failure) {
      setActionError(failure)
    } finally {
      setBusyId(null)
    }
  }

  const pin = async (id, pinned) => {
    setBusyId(id)
    setActionError(null)
    try {
      await callRemote(remote, ready, 'pin', [{ id, pinned }], t)
      setToast(pinned ? t('tierPinned') : t('tierUnpinned'))
      reload()
    } catch (failure) {
      setActionError(failure)
    } finally {
      setBusyId(null)
    }
  }

  const runDream = async () => {
    setRunBusy(true)
    setActionError(null)
    try {
      // `dreamRun` reports busy/disabled/failure in-band; only transport and
      // validation failures throw.
      const outcome = await callRemote(remote, ready, 'dreamRun', [{ trigger: 'manual' }], t)
      if (outcome !== null && typeof outcome === 'object' && outcome.ok === true) {
        setToast(t('dreamRunDone'))
        reload()
      } else if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
        setToast(t('dreamRunBusy'))
      } else {
        setToast(t('dreamRunFailed'))
      }
    } catch (failure) {
      setActionError(failure)
    } finally {
      setRunBusy(false)
    }
  }

  const changeColumns = [
    { key: 'at', label: t('colTime'), render: (row) => formatTime(row.at, t('none')) },
    { key: 'l0', label: t('colMemory'), render: (row) => row.l0 || t('none') },
    {
      key: 'change',
      label: t('colChange'),
      render: (row) =>
        row.from === row.to
          ? tierLabel(t, row.from)
          : `${tierLabel(t, row.from)} → ${tierLabel(t, row.to)}`,
    },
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
  const columns =
    data === undefined
      ? null
      : [
          { tier: 1, count: counts.l1, items: data.columns.l1 },
          { tier: 2, count: counts.l2, items: data.columns.l2 },
          { tier: 3, count: counts.l3, items: data.columns.l3 },
        ]

  return h(
    'div',
    { style: styles.page },
    h('h1', { style: styles.pageTitle }, t('tiersTitle')),
    h('p', { style: styles.pageLead }, t('tiersIntro')),

    h(
      'div',
      { style: styles.toolbar },
      h(Select, {
        value: String(perTier),
        options: ['5', '10', '20', '50'].map((value) => ({
          value,
          label: `${t('perTierLabel')}: ${value}`,
        })),
        onChange: (value) => setPerTier(Number(value)),
      }),
      h(Button, { label: t('refresh'), onClick: reload }),
      h(Button, {
        label: runBusy ? t('dreamRunning') : t('runDreamNow'),
        variant: 'primary',
        disabled: runBusy,
        onClick: runDream,
      }),
      h('span', { style: styles.toolbarSpacer }),
      data === undefined
        ? null
        : h(
            'span',
            { style: styles.muted },
            `${t('tierArchived')}: ${formatCount(counts.archived)} · ${t('tierPinnedCount')}: ${formatCount(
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
              (columns || []).map((column) =>
                h(TierColumn, {
                  key: column.tier,
                  t,
                  tier: column.tier,
                  count: column.count,
                  items: column.items,
                  busy: busyId,
                  onAct: act,
                  onPin: pin,
                }),
              ),
            ),
            h(
              Section,
              { title: t('recentChangesTitle'), hint: t('recentChangesHint') },
              h(DataTable, {
                columns: changeColumns,
                rows: data === undefined ? [] : data.recentChanges,
                rowKey: (row) => `${row.at}-${row.id}-${row.reason}`,
                emptyLabel: t('noRecentChanges'),
              }),
            ),
          ),

    h(Toast, { text: toast }),
  )
}

module.exports = { TiersPage, reasonKey, tierLabel }
