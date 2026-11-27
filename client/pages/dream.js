/**
 * Dream/health page: store health, provider configuration, the last run and the
 * run history, plus a manual "run dream now" button.
 *
 * `health` is the read-only aggregate (database/WAL size, counts, vault state,
 * provider configuration); `dreamHistory` lists stored runs with bounded stats
 * and error text. `dreamRun` reports busy/disabled/failure in-band, so those are
 * shown as a toast rather than a thrown error.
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
  formatCount,
  callRemote,
  useRemoteCall,
  ErrorBox,
  Loading,
  Toast,
  Button,
  Badge,
  Section,
  KeyValues,
  DataTable,
} = require('./shared.js')

/** Locale key of each dream trigger label. */
const TRIGGER_LABEL = {
  manual: 'dreamTriggerManual',
  daily: 'dreamTriggerDaily',
  idle: 'dreamTriggerIdle',
}

/** Locale key of each hit kind. */
const HIT_LABEL = { inject: 'hitInject', tool: 'hitTool', manual: 'hitManual' }

/** Locale key of each stable health-alert code. */
const ALERT_LABEL = {
  'vault-degraded': 'alertVaultDegraded',
  'vault-lost-keyfile': 'alertVaultLostKeyfile',
  'embedding-not-configured': 'alertEmbeddingNotConfigured',
  'rerank-not-configured': 'alertRerankNotConfigured',
  'extraction-not-configured': 'alertExtractionNotConfigured',
  'dream-last-failed': 'alertDreamLastFailed',
  'db-too-large': 'alertDbTooLarge',
  'wal-too-large': 'alertWalTooLarge',
}

/**
 * Locale key of one health-alert code, or `null` for an unknown code.
 *
 * @param {string} code Host alert code.
 * @returns {string|null} A `memory.*` locale key.
 */
function alertKey(code) {
  return Object.prototype.hasOwnProperty.call(ALERT_LABEL, code)
    ? ALERT_LABEL[code]
    : null
}

/** Localized hit-kind label with a raw fallback. */
function hitLabel(t, kind) {
  const key = HIT_LABEL[kind]
  return key === undefined ? kind : t(key)
}

/** Localized detail suffix of one alert (`detail` is data, not UI copy). */
function alertDetail(t, alert) {
  if (typeof alert.detail !== 'string' || alert.detail === '') return ''
  if (alert.code === 'db-too-large' || alert.code === 'wal-too-large') {
    return ` · ${formatBytes(Number(alert.detail))}`
  }
  if (alert.code === 'vault-lost-keyfile') {
    return ` · ${t('vaultEntryCount')}: ${formatCount(Number(alert.detail))}`
  }
  return ` · ${alert.detail}`
}

/** Format a byte count with binary units; unknown values read as an em dash. */
function formatBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/** Localized trigger label with a raw fallback. */
function triggerLabel(t, trigger) {
  const key = TRIGGER_LABEL[trigger]
  return key === undefined ? trigger : t(key)
}

/** Localized duration; `null` (an unfinished run) reads as an em dash. */
function formatDuration(t, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return t('none')
  return `${formatCount(Math.round(value))} ${t('milliseconds')}`
}

/** One-line summary of a stored dream run's stats. */
function statsText(t, stats) {
  if (stats === null || typeof stats !== 'object') return t('none')
  const parts = [
    `${t('dreamStatTierChanges')}: ${formatCount(stats.tierChanges)}`,
    `${t('dreamStatRoleChanges')}: ${formatCount(stats.roleChanges)}`,
    `${t('dreamStatForgotten')}: ${formatCount(stats.forgotten)}`,
    `${t('dreamStatHitsPruned')}: ${formatCount(stats.hitsPruned)}`,
    stats.vacuumed === true ? t('dreamStatVacuumed') : t('dreamStatNotVacuumed'),
  ]
  if (stats.semantic !== null && typeof stats.semantic === 'object') {
    parts.push(
      `${t('dreamStatSemantic')}: ${formatCount(stats.semantic.merges)}/${formatCount(
        stats.semantic.superseded,
      )}/${formatCount(stats.semantic.summarized)}`,
    )
    // The near-duplicate report: pairs a lower threshold would have merged. It is counted
    // even when nothing is merged, so it belongs next to the merge counts.
    parts.push(`${t('dreamStatMergeCandidates')}: ${formatCount(stats.semantic.mergeCandidates)}`)
    // The stored route is optional history: a run from before it existed simply
    // has no line, never a made-up provider/model.
    const route = stats.semantic.route
    if (
      route !== null &&
      typeof route === 'object' &&
      typeof route.provider === 'string' &&
      route.provider !== '' &&
      typeof route.model === 'string' &&
      route.model !== ''
    ) {
      parts.push(`${t('dreamStatRoute')}: ${route.provider}/${route.model}`)
    }
  }
  return parts.join(' · ')
}

/**
 * Reason lines of one stored run's role transitions.
 *
 * A bare count cannot be acted on: "roleChanges: 3" says nothing about whether
 * something was promoted for real use or demoted for idleness. Each line names
 * the memory, the direction and the rule, so a surprising run can be explained
 * without opening the database.
 */
function roleChangeLines(t, stats) {
  const details = stats.roleChangeDetails
  if (!Array.isArray(details) || details.length === 0) return []
  const lines = details.map((entry) => {
    const from = typeof entry.from === 'string' ? entry.from : '?'
    const to = typeof entry.to === 'string' ? entry.to : '?'
    const reasonKey = ROLE_CHANGE_REASON_KEY[entry.reason]
    const reason = reasonKey === undefined ? String(entry.reason ?? '') : t(reasonKey)
    return `${from} → ${to} (${reason}) · ${String(entry.id ?? '').slice(0, 8)}`
  })
  const truncated = stats.roleChangeDetailsTruncated
  if (typeof truncated === 'number' && truncated > 0) {
    lines.push(`${t('dreamRoleChangesTruncated')}: ${formatCount(truncated)}`)
  }
  return lines
}

/** Locale key of one role-transition reason. */
const ROLE_CHANGE_REASON_KEY = {
  'promote-hits': 'roleReasonPromoteHits',
  'core-idle': 'roleReasonCoreIdle',
  'core-expired': 'roleReasonCoreExpired',
  'project-idle': 'roleReasonProjectIdle',
}

/** Field row of one provider configuration flag. */
function providerText(t, provider) {
  return provider.configured === true ? t('configured') : t('notConfigured')
}

/**
 * Dream and health page component rendered inside the memory tab shell.
 */
function DreamPage(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const [runBusy, setRunBusy] = React.useState(false)
  const [actionError, setActionError] = React.useState(null)
  const [toast, setToast] = React.useState(null)

  const healthCall = React.useCallback(
    () => callRemote(remote, ready, 'health', [], t),
    [remote, ready, t],
  )
  const health = useRemoteCall(healthCall, [])
  const historyCall = React.useCallback(
    () => callRemote(remote, ready, 'dreamHistory', [{ limit: 20 }], t),
    [remote, ready, t],
  )
  const history = useRemoteCall(historyCall, [])
  const refresh = () => {
    health.reload()
    history.reload()
  }

  React.useEffect(() => {
    if (toast === null) return undefined
    const timer = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(timer)
  }, [toast])

  const runDream = async () => {
    setRunBusy(true)
    setActionError(null)
    try {
      const outcome = await callRemote(remote, ready, 'dreamRun', [{ trigger: 'manual' }], t)
      if (outcome !== null && typeof outcome === 'object' && outcome.ok === true) {
        setToast(t('dreamRunDone'))
        refresh()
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

  const columns = [
    {
      key: 'trigger',
      label: t('dreamColTrigger'),
      render: (row) => triggerLabel(t, row.trigger),
    },
    {
      key: 'startedAt',
      label: t('dreamColStarted'),
      render: (row) => formatTime(row.startedAt, t('none')),
    },
    {
      key: 'durationMs',
      label: t('dreamColDuration'),
      render: (row) => formatDuration(t, row.durationMs),
    },
    {
      key: 'ok',
      label: t('dreamColStatus'),
      render: (row) =>
        row.ok
          ? h(Badge, { tone: 'on' }, t('yes'))
          : h(Badge, { tone: 'warn' }, t('no')),
    },
    {
      key: 'stats',
      label: t('dreamColStats'),
      render: (row) => statsText(t, row.stats),
    },
    {
      // v0.3.4: a bare roleChanges count cannot be acted on, so each transition
      // gets its own line naming the direction and the rule that caused it.
      key: 'roleChanges',
      label: t('dreamColRoleChanges'),
      render: (row) => {
        const lines = roleChangeLines(t, row.stats)
        return lines.length === 0 ? t('none') : lines.join('\n')
      },
    },
    {
      key: 'errors',
      label: t('dreamColErrors'),
      render: (row) => (row.errors === null ? t('none') : row.errors),
    },
  ]

  const healthView = health.data
  const alerts =
    healthView === undefined || !Array.isArray(healthView.alerts) ? [] : healthView.alerts
  const recentHits =
    healthView === undefined || !Array.isArray(healthView.recentHits) ? [] : healthView.recentHits
  const recentHitColumns = [
    { key: 'at', label: t('colTime'), render: (row) => formatTime(row.at, t('none')) },
    { key: 'l0', label: t('colMemory'), render: (row) => row.l0 || t('none') },
    { key: 'kind', label: t('colKind'), render: (row) => hitLabel(t, row.kind) },
  ]
  const healthEntries =
    healthView === undefined
      ? []
      : [
          {
            key: 'dbBytes',
            label: t('healthDbBytes'),
            value: formatBytes(healthView.dbBytes),
          },
          {
            key: 'walBytes',
            label: t('healthWalBytes'),
            value: formatBytes(healthView.walBytes),
          },
          {
            key: 'memories',
            label: t('healthMemories'),
            value: formatCount(healthView.counts.memories),
          },
          {
            key: 'byTier',
            label: t('healthByTier'),
            value: [
              `${t('tierL1')} ${formatCount(healthView.counts.byTier[1])}`,
              `${t('tierL2')} ${formatCount(healthView.counts.byTier[2])}`,
              `${t('tierL3')} ${formatCount(healthView.counts.byTier[3])}`,
            ].join(' · '),
          },
          {
            key: 'byStatus',
            label: t('healthByStatus'),
            value: [
              `${t('statusActive')} ${formatCount(healthView.counts.byStatus.active)}`,
              `${t('statusArchived')} ${formatCount(healthView.counts.byStatus.archived)}`,
            ].join(' · '),
          },
          {
            key: 'projectIndex',
            label: t('healthProjectIndex'),
            value: formatCount(healthView.counts.projectIndex),
          },
          {
            key: 'vault',
            label: t('healthVault'),
            value:
              healthView.vault.enabled === false
                ? t('vaultDisabled')
                : `${healthView.vault.unlocked ? t('vaultUnlocked') : t('vaultLocked')} · ${t(
                    'vaultEntryCount',
                  )}: ${formatCount(healthView.vault.entryCount)}`,
          },
          {
            key: 'embedding',
            label: t('healthProviderEmbedding'),
            value: providerText(t, healthView.providers.embedding),
          },
          {
            key: 'rerank',
            label: t('healthProviderRerank'),
            value: providerText(t, healthView.providers.rerank),
          },
          {
            key: 'extraction',
            label: t('healthProviderExtraction'),
            value: providerText(t, healthView.providers.extraction),
          },
          {
            key: 'lastRun',
            label: t('dreamLastRun'),
            value:
              healthView.dream.lastRun === null
                ? t('none')
                : `${formatTime(healthView.dream.lastRun.at, t('none'))} · ${triggerLabel(
                    t,
                    healthView.dream.lastRun.trigger,
                  )} · ${healthView.dream.lastRun.ok ? t('yes') : t('no')} · ${formatDuration(
                    t,
                    healthView.dream.lastRun.durationMs,
                  )}`,
          },
        ]

  return h(
    'div',
    { style: styles.page },
    h('h1', { style: styles.pageTitle }, t('dreamPageTitle')),
    h('p', { style: styles.pageLead }, t('dreamPageIntro')),

    actionError === null ? null : h(ErrorBox, { t, error: actionError }),

    health.error !== undefined
      ? h(ErrorBox, { t, error: health.error, onRetry: health.reload })
      : health.loading || healthView === undefined
        ? h(Loading, { t })
        : h(
            React.Fragment,
            null,
            h(
              Section,
              { title: t('healthTitle'), hint: t('healthHint') },
              h('div', { style: styles.grid }, h(KeyValues, { entries: healthEntries })),
            ),
            h(
              Section,
              { title: t('healthAlertsTitle'), hint: t('healthAlertsHint') },
              alerts.length === 0
                ? h('p', { style: styles.hint }, t('noHealthAlerts'))
                : h(
                    'div',
                    { style: styles.scrollList },
                    alerts.map((alert, index) => {
                      const key = alertKey(alert.code)
                      return h(
                        'div',
                        {
                          key: `${alert.code}:${index}`,
                          style: alert.severity === 'error' ? styles.error : styles.warning,
                        },
                        `${key === null ? alert.code : t(key)}${alertDetail(t, alert)}`,
                      )
                    }),
                  ),
            ),
            h(
              Section,
              { title: t('healthRecentHitsTitle'), hint: t('healthRecentHitsHint') },
              h(DataTable, {
                columns: recentHitColumns,
                rows: recentHits,
                rowKey: (row) => `${row.at}-${row.id}-${row.kind}`,
                emptyLabel: t('noRecentHits'),
              }),
            ),
          ),

    h(
      Section,
      {
        title: t('dreamHistoryTitle'),
        hint: t('dreamHistoryHint'),
        actions: h(Button, {
          label: runBusy ? t('dreamRunning') : t('dreamRunNow'),
          variant: 'primary',
          disabled: runBusy,
          onClick: runDream,
        }),
      },
      history.error !== undefined
        ? h(ErrorBox, { t, error: history.error, onRetry: history.reload })
        : history.loading
          ? h(Loading, { t })
          : h(DataTable, {
              columns,
              rows: history.data === undefined ? [] : history.data.items,
              rowKey: (row) => String(row.id),
              emptyLabel: t('noDreamRuns'),
            }),
    ),

    h(Toast, { text: toast }),
  )
}

module.exports = { DreamPage, formatBytes, alertKey, alertDetail }
