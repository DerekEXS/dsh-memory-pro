/**
 * Settings page of the memory plugin.
 *
 * Reads `getSettings()` from the `memory` Remote namespace, shows the public
 * summary (models, injection, retrieval, dream, project and vault state) and
 * edits the whitelisted subset through `setSettings()`. Immutable fields are
 * displayed read-only because they belong to the Loader config row.
 *
 * The page is a page module wrapped into the package-local `client.pages.js`
 * chunk by `client/build-pages.mjs`; see `client/pages/shared.js` for the loader
 * contract.
 */
const React = require('react')
const {
  h,
  styles,
  callRemote,
  useRemoteCall,
  ErrorBox,
  Loading,
  Button,
  Field,
  TextInput,
  NumberInput,
  Checkbox,
  Badge,
  Section,
  KeyValues,
} = require('./shared.js')

/** Mutable section descriptors: field path, control kind and locale key. */
const MUTABLE_SECTIONS = [
  {
    id: 'injection',
    titleKey: 'injectionTitle',
    hintKey: 'injectionHint',
    fields: [
      { path: 'injection.enabled', kind: 'boolean', labelKey: 'injectionEnabled' },
      { path: 'injection.l1MaxItems', kind: 'number', labelKey: 'l1MaxItems', min: 0, max: 1000 },
      { path: 'injection.l1MaxTokens', kind: 'number', labelKey: 'l1MaxTokens', min: 0, max: 100000 },
    ],
  },
  {
    id: 'retrieval',
    titleKey: 'retrievalTitle',
    hintKey: 'retrievalHint',
    fields: [
      { path: 'retrieval.topK', kind: 'number', labelKey: 'topK', min: 1, max: 100 },
      { path: 'retrieval.candidateLimit', kind: 'number', labelKey: 'candidateLimit', min: 1, max: 500 },
      { path: 'retrieval.decayHalfLifeDays', kind: 'number', labelKey: 'decayHalfLifeDays', min: 0, max: 3650 },
    ],
  },
  {
    id: 'project',
    titleKey: 'projectTitle',
    hintKey: 'projectHint',
    fields: [
      { path: 'project.enabled', kind: 'boolean', labelKey: 'projectEnabled' },
      { path: 'project.refreshMinutes', kind: 'number', labelKey: 'refreshMinutes', min: 1, max: 1440 },
    ],
  },
  {
    id: 'dream',
    titleKey: 'dreamTitle',
    hintKey: 'dreamHint',
    fields: [
      { path: 'dream.enabled', kind: 'boolean', labelKey: 'dreamEnabled' },
      { path: 'dream.idleMinutes', kind: 'number', labelKey: 'idleMinutes', min: 0, max: 1440 },
      { path: 'dream.dailyAt', kind: 'clock', labelKey: 'dailyAt' },
    ],
  },
]

/** Every mutable field flattened, for labels and the initial draft. */
const MUTABLE_FIELDS = MUTABLE_SECTIONS.reduce(
  (all, section) => all.concat(section.fields),
  [],
)

/** Mutable field path → locale key. */
const LABEL_BY_PATH = new Map(MUTABLE_FIELDS.map((field) => [field.path, field.labelKey]))

/** The editable draft of one settings snapshot. */
function draftOf(settings) {
  const draft = {}
  for (const field of MUTABLE_FIELDS) draft[field.path] = valueAt(settings, field.path)
  return draft
}

/** Read one dotted path from the settings view. */
function valueAt(settings, path) {
  let cursor = settings
  for (const key of path.split('.')) {
    if (cursor === undefined || cursor === null) return undefined
    cursor = cursor[key]
  }
  return cursor
}

/** Human label for a rejected/applied field path. */
function labelOf(t, path) {
  const key = LABEL_BY_PATH.get(path)
  return key === undefined ? path : t(key)
}

/** One mutable section with its controls. */
function MutableSection(props) {
  const section = props.section
  const draft = props.draft
  return h(
    Section,
    { title: props.t(section.titleKey), hint: props.t(section.hintKey) },
    h(
      'div',
      { style: styles.grid },
      section.fields.map((field) => {
        const value = draft[field.path]
        const label = props.t(field.labelKey)
        if (field.kind === 'boolean') {
          return h(Checkbox, {
            key: field.path,
            checked: value === true,
            label,
            onChange: (next) => props.onChange(field.path, next),
          })
        }
        if (field.kind === 'clock') {
          return h(
            Field,
            { key: field.path, label },
            h(TextInput, {
              type: 'time',
              value: typeof value === 'string' ? value : '',
              onChange: (next) => props.onChange(field.path, next),
            }),
          )
        }
        return h(
          Field,
          { key: field.path, label },
          h(NumberInput, {
            value: typeof value === 'number' ? value : '',
            min: field.min,
            max: field.max,
            onChange: (next) => props.onChange(field.path, next),
          }),
        )
      }),
    ),
  )
}

/** Read-only model routing summary. */
function ModelsSection(props) {
  const settings = props.data
  const t = props.t
  const models = settings.models
  return h(
    Section,
    { title: t('modelsTitle'), hint: t('modelsHint') },
    h(
      'div',
      { style: styles.grid },
      h(
        'div',
        null,
        h('div', { style: styles.label }, t('embeddingTitle')),
        h(KeyValues, {
          entries: [
            { key: 'enabled', label: t('enabled'), value: models.embedding.enabled ? t('yes') : t('no') },
            { key: 'protocol', label: t('protocol'), value: models.embedding.protocol },
            { key: 'model', label: t('model'), value: models.embedding.model || t('none') },
            { key: 'dimensions', label: t('dimensions'), value: String(models.embedding.dimensions) },
          ],
        }),
      ),
      h(
        'div',
        null,
        h('div', { style: styles.label }, t('rerankTitle')),
        h(KeyValues, {
          entries: [
            { key: 'enabled', label: t('enabled'), value: models.rerank.enabled ? t('yes') : t('no') },
            { key: 'protocol', label: t('protocol'), value: models.rerank.protocol },
            { key: 'model', label: t('model'), value: models.rerank.model || t('none') },
            { key: 'topN', label: t('rerankTopN'), value: String(models.rerank.topN) },
          ],
        }),
      ),
      h(
        'div',
        null,
        h('div', { style: styles.label }, t('extractionTitle')),
        h(KeyValues, {
          entries: [
            { key: 'enabled', label: t('enabled'), value: models.extraction.enabled ? t('yes') : t('no') },
            { key: 'model', label: t('model'), value: models.extraction.model || t('none') },
          ],
        }),
      ),
    ),
    h('p', { style: styles.hint }, t('modelsSecretNote')),
  )
}

/** Vault state card; the unlock flow itself arrives in a later milestone. */
function VaultSection(props) {
  const t = props.t
  const vault = props.data.vault
  const tone = vault.enabled === false ? 'warn' : vault.unlocked ? 'on' : 'warn'
  const state = vault.enabled === false ? t('vaultDisabled') : vault.unlocked ? t('vaultUnlocked') : t('vaultLocked')
  return h(
    Section,
    { title: t('vaultTitle'), hint: t('vaultHint') },
    h(
      'div',
      { style: styles.toolbar },
      h(Badge, { tone }, state),
      vault.initialized ? h(Badge, null, t('vaultInitialized')) : h(Badge, null, t('vaultNotInitialized')),
      vault.protectorKind === undefined
        ? null
        : h('span', { style: styles.muted }, `${t('vaultProtector')}: ${vault.protectorKind}`),
    ),
    vault.degradation === undefined
      ? null
      : h(
          'div',
          { style: styles.warning },
          `${t('vaultDegradation')}: ${vault.degradation.message} (${vault.degradation.requested} → ${vault.degradation.effective})`,
        ),
    vault.enabled !== false && vault.unlocked !== true
      ? h('p', { style: styles.hint }, t('vaultUnlockTodo'))
      : null,
    h(
      'div',
      { style: styles.toolbar },
      h(
        'span',
        { style: styles.muted },
        `${t('dataDir')}: ${props.data.paths.dataDir} · ${t('version')}: ${props.data.version}`,
      ),
    ),
  )
}

/**
 * Settings page component rendered in Settings → Memory and in the sidebar
 * route (the host passes the injected face as props).
 */
function SettingsPage(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const call = React.useCallback(
    () => callRemote(remote, ready, 'getSettings', [], t),
    [remote, ready, t],
  )
  const { data, error, loading, reload } = useRemoteCall(call, [])
  const [draft, setDraft] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [saveResult, setSaveResult] = React.useState(null)
  const [saveError, setSaveError] = React.useState(null)

  React.useEffect(() => {
    if (data !== undefined) setDraft(draftOf(data))
  }, [data])

  if (loading) return h('div', { style: styles.page }, h(Loading, { t }))
  if (error !== undefined) {
    return h('div', { style: styles.page }, h(ErrorBox, { t, error, onRetry: reload }))
  }
  if (data === undefined || draft === null) return h('div', { style: styles.page }, h(Loading, { t }))

  const onChange = (path, next) => {
    setDraft(Object.assign({}, draft, { [path]: next }))
    setSaveResult(null)
  }
  const onSave = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      const outcome = await callRemote(remote, ready, 'setSettings', [draft], t)
      setSaveResult(outcome)
      reload()
    } catch (failure) {
      setSaveError(failure)
    } finally {
      setSaving(false)
    }
  }
  const onReset = () => {
    setDraft(draftOf(data))
    setSaveResult(null)
    setSaveError(null)
  }

  return h(
    'div',
    { style: styles.page },
    h('h1', { style: styles.pageTitle }, t('settingsTitle')),
    h('p', { style: styles.pageLead }, t('settingsIntro')),

    h(ModelsSection, { t, data }),

    MUTABLE_SECTIONS.map((section) =>
      h(MutableSection, {
        key: section.id,
        t,
        section,
        draft,
        onChange,
      }),
    ),

    h(VaultSection, { t, data }),

    h(
      'div',
      { style: styles.section },
      h(
        'div',
        { style: styles.toolbar },
        h(Button, {
          label: saving ? t('saving') : t('saveSettings'),
          variant: 'primary',
          disabled: saving,
          onClick: onSave,
        }),
        h(Button, { label: t('reset'), onClick: onReset, disabled: saving }),
        h('span', { style: styles.toolbarSpacer }),
        h('span', { style: styles.muted }, t('saveNote')),
      ),
      saveError === null ? null : h(ErrorBox, { t, error: saveError }),
      saveResult === null
        ? null
        : h(
            'div',
            null,
            saveResult.applied.length === 0
              ? null
              : h(
                  'div',
                  { style: styles.notice },
                  `${t('appliedTitle')}: ${saveResult.applied.map((path) => labelOf(t, path)).join(', ')}`,
                ),
            saveResult.rejected.length === 0
              ? null
              : h(
                  'div',
                  { style: styles.warning },
                  `${t('rejectedTitle')}: ${saveResult.rejected.map((path) => labelOf(t, path)).join(', ')}`,
                ),
            // The Host returns a stable note code (`save-reloads`), never
            // English copy: the client renders its own localized sentence.
            h('p', { style: styles.hint }, t('saveNote')),
          ),
    ),
  )
}

module.exports = { SettingsPage }
