/**
 * Settings page of the memory plugin.
 *
 * Reads `getSettings()` from the `memory` Remote namespace, shows the public
 * summary (models, injection, retrieval, dream, project and vault state) and
 * edits the whitelisted subset through `setSettings()`. The three model
 * sections also store a provider key in the DSH credential store; the key value
 * is sent once and never read back or echoed. Immutable fields are displayed
 * read-only because they belong to the Loader config row.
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
  Select,
  Checkbox,
  Badge,
  Section,
} = require('./shared.js')

/**
 * Default credential references of the key rows.
 *
 * The DSH credential namespace validates references against its own grammar
 * (`[A-Za-z_][A-Za-z0-9_]*`), so the fallback looks like an environment
 * variable; a path-like name would be rejected by the Host. The row uses the
 * configured `apiKeyRef` whenever it is non-empty, because that is the name the
 * Host resolves on the next plugin load.
 */
const DEFAULT_EMBEDDING_KEY_REF = 'MEMORY_EMBEDDING_API_KEY'
const DEFAULT_RERANK_KEY_REF = 'MEMORY_RERANK_API_KEY'

/**
 * Point model fields at the `models` container of the `getSettings` view.
 *
 * The draft is keyed by the *config* path (`embedding.model`) because that is
 * what `setSettings` accepts, while the view groups model routing under
 * `models.embedding.model`. Without the extra view path every model draft would
 * start as `undefined` and the form would render empty.
 */
function modelViewFields(fields) {
  return fields.map((field) => Object.assign({}, field, { viewPath: `models.${field.path}` }))
}

/** Editable model sections: provider routing, endpoint, credential and tuning. */
const MODEL_SECTIONS = [
  {
    id: 'embedding',
    titleKey: 'embeddingModelTitle',
    hintKey: 'embeddingModelHint',
    apiKey: {
      refPath: 'embedding.apiKeyRef',
      defaultRef: DEFAULT_EMBEDDING_KEY_REF,
      hintKey: 'embeddingKeyHint',
    },
    fields: modelViewFields([
      { path: 'embedding.enabled', kind: 'boolean', labelKey: 'enabled' },
      {
        path: 'embedding.protocol',
        kind: 'select',
        labelKey: 'protocol',
        options: [
          { value: 'openai-compatible', labelKey: 'protocolOpenaiCompatible' },
          { value: 'dashscope', labelKey: 'protocolDashscope' },
          { value: 'custom', labelKey: 'protocolCustom' },
        ],
      },
      {
        path: 'embedding.baseURL',
        kind: 'text',
        labelKey: 'baseURL',
        placeholderKey: 'baseURLPlaceholder',
      },
      {
        path: 'embedding.model',
        kind: 'text',
        labelKey: 'model',
        placeholderKey: 'modelPlaceholder',
      },
      { path: 'embedding.dimensions', kind: 'number', labelKey: 'dimensions', min: 0, max: 8192 },
      {
        path: 'embedding.timeoutMs',
        kind: 'number',
        labelKey: 'timeoutMs',
        min: 1000,
        max: 120000,
      },
      {
        path: 'embedding.apiKeyRef',
        kind: 'text',
        labelKey: 'apiKeyRef',
        placeholderKey: 'apiKeyRefPlaceholder',
      },
    ]),
  },
  {
    id: 'rerank',
    titleKey: 'rerankModelTitle',
    hintKey: 'rerankModelHint',
    apiKey: {
      refPath: 'rerank.apiKeyRef',
      defaultRef: DEFAULT_RERANK_KEY_REF,
      hintKey: 'rerankKeyHint',
    },
    fields: modelViewFields([
      { path: 'rerank.enabled', kind: 'boolean', labelKey: 'enabled' },
      {
        path: 'rerank.protocol',
        kind: 'select',
        labelKey: 'protocol',
        options: [
          { value: 'dashscope', labelKey: 'protocolDashscope' },
          { value: 'jina', labelKey: 'protocolJina' },
          { value: 'cohere', labelKey: 'protocolCohere' },
          { value: 'tei', labelKey: 'protocolTei' },
          { value: 'generic', labelKey: 'protocolGeneric' },
        ],
      },
      {
        path: 'rerank.baseURL',
        kind: 'text',
        labelKey: 'baseURL',
        placeholderKey: 'baseURLPlaceholder',
      },
      {
        path: 'rerank.model',
        kind: 'text',
        labelKey: 'model',
        placeholderKey: 'modelPlaceholder',
      },
      { path: 'rerank.topN', kind: 'number', labelKey: 'rerankTopN', min: 1, max: 100 },
      {
        path: 'rerank.timeoutMs',
        kind: 'number',
        labelKey: 'timeoutMs',
        min: 1000,
        max: 120000,
      },
      {
        path: 'rerank.blendWeight',
        kind: 'number',
        labelKey: 'blendWeight',
        min: 0,
        max: 1,
        step: 0.01,
      },
      {
        path: 'rerank.apiKeyRef',
        kind: 'text',
        labelKey: 'apiKeyRef',
        placeholderKey: 'apiKeyRefPlaceholder',
      },
    ]),
  },
  {
    id: 'extraction',
    titleKey: 'extractionModelTitle',
    hintKey: 'extractionModelHint',
    noteKey: 'extractionNoKeyNote',
    fields: modelViewFields([
      { path: 'extraction.enabled', kind: 'boolean', labelKey: 'enabled' },
      {
        path: 'extraction.provider',
        kind: 'text',
        labelKey: 'provider',
        placeholderKey: 'providerPlaceholder',
      },
      {
        path: 'extraction.model',
        kind: 'text',
        labelKey: 'model',
        placeholderKey: 'extractionModelPlaceholder',
      },
      {
        path: 'extraction.temperature',
        kind: 'number',
        labelKey: 'temperature',
        min: 0,
        max: 2,
        step: 0.1,
      },
      {
        path: 'extraction.maxInputTokens',
        kind: 'number',
        labelKey: 'maxInputTokens',
        min: 100,
        max: 32000,
      },
      {
        path: 'extraction.minNewMessages',
        kind: 'number',
        labelKey: 'minNewMessages',
        min: 0,
        max: 100,
      },
      {
        path: 'extraction.debounceMs',
        kind: 'number',
        labelKey: 'debounceMs',
        min: 0,
        max: 600000,
      },
      {
        path: 'extraction.maxCandidates',
        kind: 'number',
        labelKey: 'maxCandidates',
        min: 1,
        max: 50,
      },
    ]),
  },
]

/** Mutable section descriptors: field path, control kind and locale key. */
const MUTABLE_SECTIONS = MODEL_SECTIONS.concat([
  {
    id: 'injection',
    titleKey: 'injectionTitle',
    hintKey: 'injectionHint',
    fields: [
      { path: 'injection.enabled', kind: 'boolean', labelKey: 'injectionEnabled' },
      { path: 'injection.l1MaxItems', kind: 'number', labelKey: 'l1MaxItems', min: 0, max: 1000 },
      { path: 'injection.l1MaxTokens', kind: 'number', labelKey: 'l1MaxTokens', min: 0, max: 100000 },
      {
        path: 'injection.promotedL1MaxItems',
        kind: 'number',
        labelKey: 'promotedL1MaxItems',
        min: 0,
        max: 100,
      },
      {
        path: 'injection.l1MinRelevance',
        kind: 'number',
        labelKey: 'l1MinRelevance',
        min: 0,
        max: 1,
        step: 0.05,
      },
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
      {
        path: 'dream.semantic.mode',
        kind: 'select',
        labelKey: 'dreamSemanticMode',
        options: [
          { value: 'extraction', labelKey: 'semanticModeExtraction' },
          { value: 'session', labelKey: 'semanticModeSession' },
          { value: 'off', labelKey: 'semanticModeOff' },
        ],
      },
      {
        path: 'dream.llmMaxCalls',
        kind: 'number',
        labelKey: 'llmMaxCalls',
        hintKey: 'llmMaxCallsHint',
        min: 0,
        max: 1000,
      },
      {
        path: 'dream.llmMaxTokens',
        kind: 'number',
        labelKey: 'llmMaxTokens',
        hintKey: 'llmMaxTokensHint',
        min: 0,
        max: 1000000,
      },
    ],
  },
])

/** Every mutable field flattened, for labels and the initial draft. */
const MUTABLE_FIELDS = MUTABLE_SECTIONS.reduce(
  (all, section) => all.concat(section.fields),
  [],
)

/** Mutable field path → locale key. */
const LABEL_BY_PATH = new Map(MUTABLE_FIELDS.map((field) => [field.path, field.labelKey]))

/**
 * The editable draft of one settings snapshot.
 *
 * Keys are config paths (`setSettings` speaks those); model fields read their
 * value from the `models.*` container of the view through `viewPath`.
 */
function draftOf(settings) {
  const draft = {}
  for (const field of MUTABLE_FIELDS) {
    draft[field.path] = valueAt(settings, field.viewPath === undefined ? field.path : field.viewPath)
  }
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

/**
 * Store one API key in the DSH credential store.
 *
 * The value crosses the wire once and is never read back: the result only says
 * whether the write happened, so the page cannot echo the key. A Remote
 * rejection carries the Host's message (which never contains the value); an
 * invalid reference is mapped to localized copy.
 *
 * @returns `{ ok: true }` or `{ ok: false, message }` with display copy.
 */
async function saveCredential(remote, ref, key, t) {
  const value = typeof key === 'string' ? key.trim() : ''
  if (value === '') return { ok: false, message: t('apiKeyRequired') }
  const credentials =
    remote === undefined || remote === null ? undefined : remote.credentials
  if (credentials === undefined || typeof credentials.set !== 'function') {
    return { ok: false, message: t('apiKeyUnavailable') }
  }
  try {
    const result = await credentials.set(ref, value)
    if (result !== null && typeof result === 'object' && result.ok === false) {
      const message =
        result.error !== undefined && typeof result.error.message === 'string'
          ? result.error.message
          : t('apiKeyFailed')
      return { ok: false, message }
    }
    return { ok: true }
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'gateway/bad-request') {
      return { ok: false, message: t('apiKeyRefInvalid') }
    }
    return {
      ok: false,
      message: error instanceof Error ? error.message : t('apiKeyFailed'),
    }
  }
}

/** One editable control of a mutable field. */
function FieldControl(props) {
  const field = props.field
  const value = props.value
  const t = props.t
  if (field.kind === 'boolean') {
    return h(Checkbox, {
      checked: value === true,
      label: t(field.labelKey),
      onChange: (next) => props.onChange(field.path, next),
    })
  }
  if (field.kind === 'clock') {
    return h(
      Field,
      { label: t(field.labelKey) },
      h(TextInput, {
        type: 'time',
        value: typeof value === 'string' ? value : '',
        onChange: (next) => props.onChange(field.path, next),
      }),
    )
  }
  if (field.kind === 'select') {
    return h(
      Field,
      { label: t(field.labelKey) },
      h(Select, {
        value: typeof value === 'string' ? value : '',
        options: (field.options || []).map((option) => ({
          value: option.value,
          label: t(option.labelKey),
        })),
        onChange: (next) => props.onChange(field.path, next),
      }),
    )
  }
  if (field.kind === 'text') {
    return h(
      Field,
      { label: t(field.labelKey) },
      h(TextInput, {
        value: typeof value === 'string' ? value : '',
        placeholder: field.placeholderKey === undefined ? undefined : t(field.placeholderKey),
        onChange: (next) => props.onChange(field.path, next),
      }),
    )
  }
  return h(
    Field,
    {
      label: t(field.labelKey),
      hint: field.hintKey === undefined ? undefined : t(field.hintKey),
    },
    h(NumberInput, {
      value: typeof value === 'number' ? value : '',
      min: field.min,
      max: field.max,
      step: field.step,
      onChange: (next) => props.onChange(field.path, next),
    }),
  )
}

/**
 * Per-provider "Save API key" row.
 *
 * The key is written to the DSH credential store under the reference the
 * configuration names (or the default reference when that field is empty), and
 * the field is filled with that reference so the next settings save persists
 * it. Saved/failed feedback is inline and localized; the value is cleared on
 * success and never rendered.
 */
function ApiKeyRow(props) {
  const t = props.t
  const [key, setKey] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [status, setStatus] = React.useState(null)
  const configuredRef = typeof props.currentRef === 'string' ? props.currentRef.trim() : ''
  const ref = configuredRef === '' ? props.defaultRef : configuredRef
  const onSave = async () => {
    if (saving) return
    setSaving(true)
    setStatus(null)
    try {
      const outcome = await saveCredential(props.remote, ref, key, t)
      if (outcome.ok) {
        setKey('')
        setStatus({ tone: 'ok', message: t('apiKeySaved') })
        if (ref !== configuredRef) props.onUseRef(ref)
      } else {
        setStatus({ tone: 'error', message: outcome.message })
      }
    } finally {
      setSaving(false)
    }
  }
  return h(
    'div',
    { style: styles.toolbar },
    h('span', { style: styles.label }, `${t('apiKeyRefInUse')}: ${ref}`),
    h('input', {
      type: 'password',
      style: styles.input,
      value: key,
      placeholder: t('apiKeyPlaceholder'),
      autoComplete: 'off',
      'aria-label': t('apiKey'),
      onChange: (event) => setKey(event.target.value),
    }),
    h(Button, {
      label: saving ? t('savingApiKey') : t('saveApiKey'),
      disabled: saving,
      onClick: onSave,
    }),
    status === null
      ? null
      : h(
          'span',
          {
            style: status.tone === 'ok' ? styles.notice : styles.warning,
            role: 'status',
            'aria-live': 'polite',
          },
          status.message,
        ),
    h('span', { style: styles.hint }, t(props.hintKey)),
  )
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
      section.fields.map((field) =>
        h(FieldControl, {
          key: field.path,
          t: props.t,
          field,
          value: draft[field.path],
          onChange: props.onChange,
        }),
      ),
    ),
    section.apiKey === undefined
      ? null
      : h(ApiKeyRow, {
          t: props.t,
          remote: props.remote,
          currentRef: draft[section.apiKey.refPath],
          defaultRef: section.apiKey.defaultRef,
          hintKey: section.apiKey.hintKey,
          onUseRef: (next) => props.onChange(section.apiKey.refPath, next),
        }),
    section.noteKey === undefined
      ? null
      : h('p', { style: styles.hint }, props.t(section.noteKey)),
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
    h('p', { style: styles.hint }, t('modelsSecretNote')),

    MUTABLE_SECTIONS.map((section) =>
      h(MutableSection, {
        key: section.id,
        t,
        section,
        draft,
        remote,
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

module.exports = {
  SettingsPage,
  MUTABLE_SECTIONS,
  MODEL_SECTIONS,
  DEFAULT_EMBEDDING_KEY_REF,
  DEFAULT_RERANK_KEY_REF,
  draftOf,
  saveCredential,
}
