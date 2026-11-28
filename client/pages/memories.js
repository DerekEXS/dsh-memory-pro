/**
 * Memory browser page: search, filters, paging, detail, edit and delete.
 *
 * The page talks only to the `memory` Remote namespace. Browsing never records
 * a hit (search/list are read-only); editing rebuilds the FTS source text and
 * reports when the embedding became stale; deleting asks for a second
 * confirmation and appends an audit row on the Host.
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
  clampOffset,
  callRemote,
  useRemoteCall,
  ErrorBox,
  Loading,
  Toast,
  Button,
  Field,
  TextInput,
  NumberInput,
  Select,
  Badge,
  EvidenceIds,
  evidenceIdsOf,
  DataTable,
  Pagination,
  Modal,
  jsonText,
} = require('./shared.js')

/** Memory kinds accepted by the Host, used by the filter and the editor. */
const KINDS = ['fact', 'preference', 'decision', 'event', 'lesson', 'pattern', 'profile', 'project_index']

/** Locale keys of the kind labels. */
const KIND_LABEL = {
  fact: 'kindFact',
  preference: 'kindPreference',
  decision: 'kindDecision',
  event: 'kindEvent',
  lesson: 'kindLesson',
  pattern: 'kindPattern',
  profile: 'kindProfile',
  project_index: 'kindProjectIndex',
}

/** Locale keys of the scope labels. */
const SCOPE_LABEL = { global: 'scopeGlobal', user: 'scopeUser', project: 'scopeProject' }

/** Locale keys of the retrieval-role labels. */
const ROLE_LABEL = { core: 'roleCore', project: 'roleProject', broad: 'roleBroad', thread: 'roleThread' }

/** Locale keys of the status labels. */
const STATUS_LABEL = { active: 'statusActive', archived: 'statusArchived' }

/** Locale keys of the hit kinds. */
const HIT_LABEL = { inject: 'hitInject', tool: 'hitTool', manual: 'hitManual' }

/** Locale keys of the pin lifetimes. */
const PIN_MODE_LABEL = { permanent: 'pinModePermanent', decaying: 'pinModeDecaying' }

/**
 * Lifetime sent with a pin. `decaying` is the default: the pin is released once
 * the memory stops being used. `permanent` is exempt from every automatic
 * transition, which is why the dialog warns about it.
 */
const PIN_MODE_OPTS = { decaying: { mode: 'decaying' }, permanent: { mode: 'permanent' } }

/** Scopes whose memories may carry a user pin; project rows are found by key. */
const PINNABLE_SCOPES = ['global', 'user']

/** Kinds the Host refuses to pin: scanner index rows and dream digests. */
const NON_PINNABLE_KINDS = ['project_index', 'thread_digest']

/**
 * Whether the detail dialog may offer the Pin action for this row.
 *
 * The predicate mirrors the Host's refusal rules: project-scoped memories are
 * injected by project key, index rows are owned by the scanner and digests by
 * the dream task. A pinned row may be pinned again to change its lifetime.
 */
function pinnableMemory(data) {
  return (
    data.status === 'active' &&
    PINNABLE_SCOPES.includes(data.scope) &&
    !NON_PINNABLE_KINDS.includes(data.kind)
  )
}

/** Localized pin lifetime; an unpinned row has no lifetime to show. */
function pinModeText(t, mode) {
  const key = PIN_MODE_LABEL[mode]
  return key === undefined ? t('none') : t(key)
}

/** Join a tag list for one text input. */
function tagsText(tags) {
  return (tags || []).join(', ')
}

/** Parse a comma-separated tag input. */
function parseTags(text) {
  return String(text === undefined || text === null ? '' : text)
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '')
}

/** Label a filter value through the locale with a raw fallback. */
function labelled(t, table, value) {
  const key = table[value]
  return key === undefined ? value : t(key)
}

/** Display an optional value. */
function orNone(t, value) {
  return value === undefined || value === null || value === '' ? t('none') : String(value)
}

/** Bound a Host-supplied evidence snippet without splitting a surrogate pair. */
function evidenceSnippetText(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  const limit = 200
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  return `${text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit)}…`
}

/**
 * Keep evidence bodies out of the default provenance view. Source pointers and
 * summary revision metadata remain visible; only known original-text fields
 * are removed until the reader explicitly opens the evidence pane.
 */
function summaryProvenance(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const omitted = new Set(['grounding', 'speakerEvidence', 'evidence', 'originalEvidence'])
  const summary = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!omitted.has(key)) summary[key] = entry
  }
  return summary
}

/** Extract original text from the Remote detail shape, with forward-compatible fallbacks. */
function evidenceTextOf(response) {
  const source = response !== null && typeof response === 'object' ? response : {}
  const memory = source.memory !== null && typeof source.memory === 'object' ? source.memory : source
  if (typeof memory.l2 === 'string') return memory.l2
  if (typeof memory.evidence === 'string') return memory.evidence
  if (typeof memory.evidence?.text === 'string') return memory.evidence.text
  const provenance =
    memory.provenance !== null && typeof memory.provenance === 'object' ? memory.provenance : {}
  return typeof provenance.grounding === 'string' ? provenance.grounding : null
}

/** Summary cell with optional DEC/EVD identifiers and a bounded evidence snippet. */
function MemoryResultCell(props) {
  const row = props.row
  const ids = evidenceIdsOf(row)
  const snippet = evidenceSnippetText(row.evidenceSnippet)
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
    h('div', null, row.l0, row.pinned ? h(Badge, { tone: 'on' }, props.t('pinned')) : null),
    ids.decisionId === undefined && ids.evidenceId === undefined
      ? null
      : h('div', { style: styles.cardMeta }, h(EvidenceIds, { t: props.t, item: row })),
    snippet === ''
      ? null
      : h('p', { style: styles.hint }, `${props.t('evidenceSnippetLabel')}: ${snippet}`),
  )
}

/**
 * Detail dialog of one memory: summary, provenance, evidence, hits, edit and delete.
 */
function MemoryDetail(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const id = props.id
  const call = React.useCallback(
    () => callRemote(remote, ready, 'getMemory', [{ id }], t),
    [remote, ready, t, id],
  )
  const { data, error, loading, reload } = useRemoteCall(call, [id])
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [failure, setFailure] = React.useState(null)
  const [notice, setNotice] = React.useState(null)
  const [confirming, setConfirming] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [confirmingRestore, setConfirmingRestore] = React.useState(false)
  const [restoring, setRestoring] = React.useState(false)
  const [confirmingPin, setConfirmingPin] = React.useState(false)
  const [pinning, setPinning] = React.useState(false)
  const [pinMode, setPinMode] = React.useState('decaying')
  const [evidenceOpen, setEvidenceOpen] = React.useState(false)
  const [evidenceLoading, setEvidenceLoading] = React.useState(false)
  const [evidenceFailure, setEvidenceFailure] = React.useState(null)
  const [evidenceText, setEvidenceText] = React.useState(null)
  const evidenceRequest = React.useRef(0)

  // The selected memory can change while this dialog stays mounted. Never
  // carry a previously opened evidence body into the next memory's detail.
  React.useEffect(() => {
    evidenceRequest.current += 1
    setEvidenceOpen(false)
    setEvidenceLoading(false)
    setEvidenceFailure(null)
    setEvidenceText(null)
    return () => {
      evidenceRequest.current += 1
    }
  }, [id])

  React.useEffect(() => {
    if (data === undefined) return
    setDraft({
      l0: data.l0,
      l1: data.l1,
      tags: tagsText(data.tags),
      importance: data.importance,
      kind: data.kind,
    })
    setEditing(false)
  }, [data])

  /** Fetch the immutable original only after an explicit reader action. */
  const loadEvidence = async () => {
    const request = evidenceRequest.current + 1
    evidenceRequest.current = request
    setEvidenceOpen(true)
    setEvidenceLoading(true)
    setEvidenceFailure(null)
    try {
      const response = await callRemote(remote, ready, 'getMemory', [{ id, includeEvidence: true }], t)
      if (request !== evidenceRequest.current) return
      setEvidenceText(evidenceTextOf(response))
    } catch (failure) {
      if (request === evidenceRequest.current) setEvidenceFailure(failure)
    } finally {
      if (request === evidenceRequest.current) setEvidenceLoading(false)
    }
  }

  const toggleEvidence = () => {
    if (!evidenceOpen) {
      void loadEvidence()
      return
    }
    evidenceRequest.current += 1
    setEvidenceLoading(false)
    setEvidenceOpen(false)
  }

  const startEdit = () => {
    setNotice(null)
    setFailure(null)
    setEditing(true)
  }
  const cancelEdit = () => {
    setEditing(false)
    setFailure(null)
  }
  const onSave = async () => {
    if (draft === null || data === undefined) return
    if (typeof draft.importance !== 'number' || !Number.isFinite(draft.importance)) {
      setFailure(new Error(t('invalidImportance')))
      return
    }
    setSaving(true)
    setFailure(null)
    setNotice(null)
    try {
      // Send only the fields the user actually changed: an untouched content
      // field must not invalidate a healthy embedding.
      const patch = { id }
      if (draft.l0 !== data.l0) patch.l0 = draft.l0
      if (draft.l1 !== data.l1) patch.l1 = draft.l1
      if (parseTags(draft.tags).join(',') !== (data.tags || []).join(',')) patch.tags = parseTags(draft.tags)
      if (draft.importance !== data.importance) patch.importance = draft.importance
      if (draft.kind !== data.kind) patch.kind = draft.kind
      const outcome = await callRemote(remote, ready, 'updateMemory', [patch], t)
      setNotice(outcome.vectorStale ? t('vectorStaleNotice') : t('memorySaved'))
      setEditing(false)
      reload()
      props.onChanged()
    } catch (saveFailure) {
      setFailure(saveFailure)
    } finally {
      setSaving(false)
    }
  }
  const onDelete = async () => {
    setDeleting(true)
    setFailure(null)
    try {
      await callRemote(remote, ready, 'deleteMemory', [{ id }], t)
      props.onChanged()
      props.onDeleted()
      props.onClose()
    } catch (deleteFailure) {
      setFailure(deleteFailure)
      setDeleting(false)
    }
  }
  /**
   * Open the restore confirmation. Restore only unarchives: it keeps the tier
   * and role and writes no pin, so project-scoped rows can come back too.
   */
  const startRestore = () => {
    setFailure(null)
    setNotice(null)
    setConfirmingRestore(true)
  }
  /**
   * Restore an archived memory through `restore`, the Host's unarchive path.
   *
   * It is deliberately not `pin`: a pin grants the core role and the Host
   * refuses pins on project-scoped memories, which are the rows the main
   * session writes by default.
   */
  const onRestore = async () => {
    setRestoring(true)
    setFailure(null)
    setNotice(null)
    try {
      await callRemote(remote, ready, 'restore', [{ id }], t)
      setNotice(t('memoryRestored'))
      setConfirmingRestore(false)
      reload()
      props.onChanged()
    } catch (restoreFailure) {
      setFailure(restoreFailure)
    } finally {
      setRestoring(false)
    }
  }
  /** Open the pin dialog with the default (decaying) lifetime selected. */
  const startPin = () => {
    setPinMode('decaying')
    setFailure(null)
    setNotice(null)
    setConfirmingPin(true)
  }
  /** Pin one pinnable memory with the lifetime the user picked. */
  const onPin = async () => {
    setPinning(true)
    setFailure(null)
    setNotice(null)
    try {
      const opts = Object.assign({ id, pinned: true }, PIN_MODE_OPTS[pinMode])
      await callRemote(remote, ready, 'pin', [opts], t)
      setNotice(t('tierPinned'))
      setConfirmingPin(false)
      reload()
      props.onChanged()
    } catch (pinFailure) {
      setFailure(pinFailure)
    } finally {
      setPinning(false)
    }
  }
  const patch = (field, value) => setDraft(Object.assign({}, draft, { [field]: value }))
  const canPin = data !== undefined && pinnableMemory(data)
  const confirmingAny = confirming || confirmingRestore || confirmingPin

  const footer = h(
    React.Fragment,
    null,
    confirming
      ? h(Button, {
          label: deleting ? t('deleting') : t('confirmDelete'),
          variant: 'danger',
          disabled: deleting,
          onClick: onDelete,
        })
      : null,
    confirming
      ? h(Button, { label: t('cancel'), disabled: deleting, onClick: () => setConfirming(false) })
      : null,
    confirmingRestore
      ? h(Button, {
          label: restoring ? t('restoring') : t('confirmRestore'),
          variant: 'primary',
          disabled: restoring,
          onClick: onRestore,
        })
      : null,
    confirmingRestore
      ? h(Button, {
          label: t('cancel'),
          disabled: restoring,
          onClick: () => setConfirmingRestore(false),
        })
      : null,
    confirmingPin
      ? h(Button, {
          label: pinning ? t('pinning') : t('confirmPin'),
          variant: 'primary',
          disabled: pinning,
          onClick: onPin,
        })
      : null,
    confirmingPin
      ? h(Button, {
          label: t('cancel'),
          disabled: pinning,
          onClick: () => setConfirmingPin(false),
        })
      : null,
    !confirmingAny && editing
      ? h(Button, { label: saving ? t('saving') : t('save'), variant: 'primary', disabled: saving, onClick: onSave })
      : null,
    !confirmingAny && editing ? h(Button, { label: t('cancel'), disabled: saving, onClick: cancelEdit }) : null,
    !confirmingAny && !editing ? h(Button, { label: t('edit'), variant: 'primary', onClick: startEdit }) : null,
    !confirmingAny && !editing && canPin
      ? h(Button, { label: t('pin'), onClick: startPin })
      : null,
    !confirmingAny && !editing && data !== undefined && data.status === 'archived'
      ? h(Button, { label: t('restore'), onClick: startRestore })
      : null,
    !confirmingAny && !editing
      ? h(Button, { label: t('delete'), variant: 'danger', onClick: () => setConfirming(true) })
      : null,
    h(Button, { label: t('close'), onClick: props.onClose }),
  )

  let body
  if (loading) body = h(Loading, { t })
  else if (error !== undefined) body = h(ErrorBox, { t, error, onRetry: reload })
  else if (data === undefined) body = h(Loading, { t })
  else if (editing && draft !== null) {
    body = h(
      React.Fragment,
      null,
      h(Field, { label: t('l0Label') }, h(TextInput, { value: draft.l0, onChange: (next) => patch('l0', next) })),
      h(Field, { label: t('l1Label') }, h('textarea', {
        style: styles.textarea,
        value: draft.l1,
        onChange: (event) => patch('l1', event.target.value),
      })),
      h(
        'div',
        { style: styles.grid },
        h(Field, { label: t('tagsLabel'), hint: t('tagsHint') }, h(TextInput, {
          value: draft.tags,
          onChange: (next) => patch('tags', next),
        })),
        h(Field, { label: t('importanceLabel') }, h(NumberInput, {
          value: draft.importance,
          min: 0,
          max: 1,
          step: 0.05,
          onChange: (next) => patch('importance', next === null ? 0 : next),
        })),
        h(Field, { label: t('kindLabel') }, h(Select, {
          value: draft.kind,
          options: KINDS.map((kind) => ({ value: kind, label: t(KIND_LABEL[kind]) })),
          onChange: (next) => patch('kind', next),
        })),
      ),
    )
  } else {
    const ids = evidenceIdsOf(data)
    const provenance = summaryProvenance(data.provenance)
    body = h(
      React.Fragment,
      null,
      h(
        'div',
        { style: styles.kv },
        h('span', { style: styles.muted }, t('l0Label')),
        h('span', null, data.l0),
        h('span', { style: styles.muted }, t('l1Label')),
        h('span', { style: { whiteSpace: 'pre-wrap' } }, data.l1),
        ids.decisionId === undefined
          ? null
          : h('span', { style: styles.muted }, t('decisionIdLabel')),
        ids.decisionId === undefined ? null : h('span', null, ids.decisionId),
        ids.evidenceId === undefined
          ? null
          : h('span', { style: styles.muted }, t('evidenceIdLabel')),
        ids.evidenceId === undefined ? null : h('span', null, ids.evidenceId),
        h('span', { style: styles.muted }, t('tagsLabel')),
        h('span', null, data.tags.length === 0 ? t('none') : data.tags.join(', ')),
        h('span', { style: styles.muted }, t('provenanceLabel')),
        h(
          'span',
          null,
          h('pre', { style: styles.pre }, Object.keys(provenance).length === 0 ? t('none') : jsonText(provenance)),
        ),
        h('span', { style: styles.muted }, t('kindLabel')),
        h('span', null, labelled(t, KIND_LABEL, data.kind)),
        h('span', { style: styles.muted }, t('categoryLabel')),
        h('span', null, orNone(t, data.category)),
        h('span', { style: styles.muted }, t('confidenceLabel')),
        h('span', null, formatScore(data.confidence)),
        h('span', { style: styles.muted }, t('tierLabel')),
        h('span', null, `L${data.tier}`),
        h('span', { style: styles.muted }, t('scopeLabel')),
        h('span', null, labelled(t, SCOPE_LABEL, data.scope)),
        h('span', { style: styles.muted }, t('statusLabel')),
        h('span', null, labelled(t, STATUS_LABEL, data.status)),
        h('span', { style: styles.muted }, t('pinModeLabel')),
        h('span', null, pinModeText(t, data.pinMode)),
        h('span', { style: styles.muted }, t('importanceLabel')),
        h('span', null, formatScore(data.importance)),
        h('span', { style: styles.muted }, t('projectKeyLabel')),
        h('span', null, orNone(t, data.projectKey)),
        h('span', { style: styles.muted }, t('createdAt')),
        h('span', null, formatTime(data.createdAt, t('none'))),
        h('span', { style: styles.muted }, t('updatedAt')),
        h('span', null, formatTime(data.updatedAt, t('none'))),
        h('span', { style: styles.muted }, t('embeddingLabel')),
        h(
          'span',
          null,
          data.hasVector ? `${t('vectorReady')} (${orNone(t, data.embeddingSignature)})` : t('vectorMissing'),
        ),
      ),
      h(
        'div',
        { style: styles.toolbar },
        h(Button, {
          label: evidenceLoading ? t('loadingEvidence') : evidenceOpen ? t('hideEvidence') : t('viewEvidence'),
          disabled: evidenceLoading,
          onClick: toggleEvidence,
        }),
      ),
      evidenceOpen
        ? h(
            'section',
            { style: styles.section, 'aria-label': t('evidenceTitle') },
            h('h4', { style: styles.sectionTitle }, t('evidenceTitle')),
            h('div', { style: styles.warning }, t('evidenceReferenceWarning')),
            ids.evidenceId === undefined
              ? null
              : h('p', { style: styles.hint }, `${t('evidenceIdLabel')}: ${ids.evidenceId}`),
            evidenceLoading
              ? h(Loading, { t })
              : evidenceFailure !== null
                ? h(ErrorBox, { t, error: evidenceFailure, onRetry: loadEvidence })
                : evidenceText === null || evidenceText === ''
                  ? h('p', { style: styles.hint }, t('noEvidence'))
                  : h('pre', { style: styles.pre }, evidenceText),
          )
        : null,
      h('h4', { style: styles.sectionTitle }, `${t('hitsLabel')} (${formatCount(data.hitCount)})`),
      data.recentHits.length === 0
        ? h('p', { style: styles.hint }, t('noHits'))
        : h(
            'div',
            { style: styles.scrollList },
            data.recentHits.map((hit, index) =>
              h(
                'div',
                { key: `${hit.at}-${index}`, style: styles.toolbar },
                h(Badge, null, labelled(t, HIT_LABEL, hit.kind)),
                h('span', { style: styles.muted }, formatTime(hit.at, t('none'))),
              ),
            ),
          ),
    )
  }

  return h(
    Modal,
    {
      title: t('detailTitle'),
      onClose: props.onClose,
      footer,
      headActions: h('span', { style: styles.muted }, data === undefined ? '' : data.id),
    },
    confirming
      ? h('div', { style: styles.warning }, t('confirmDeleteHint'))
      : null,
    confirmingRestore
      ? h('div', { style: styles.warning }, t('confirmRestoreHint'))
      : null,
    confirmingPin
      ? h(
          React.Fragment,
          null,
          h('div', { style: styles.warning }, t('confirmPinHint')),
          h(
            Field,
            { label: t('pinModeLabel') },
            h(Select, {
              value: pinMode,
              options: ['decaying', 'permanent'].map((mode) => ({
                value: mode,
                label: t(PIN_MODE_LABEL[mode]),
              })),
              onChange: setPinMode,
            }),
          ),
          pinMode === 'permanent'
            ? h('div', { style: styles.warning }, t('pinPermanentWarning'))
            : null,
        )
      : null,
    failure === null ? null : h(ErrorBox, { t, error: failure }),
    notice === null ? null : h('div', { style: styles.notice }, notice),
    body,
  )
}

/** Build the Host filter input from the page state. */
function listInputOf(query, filters, tags, limit, offset) {
  const input = { status: filters.status === '' ? 'active' : filters.status, limit, offset }
  if (query !== '') input.query = query
  if (filters.scope !== '') input.scope = filters.scope
  if (filters.role !== '') input.role = filters.role
  if (filters.kind !== '') input.kind = filters.kind
  if (filters.project !== '') input.project = filters.project
  if (tags.length > 0) input.tags = tags
  return input
}

/**
 * Memory browser page: rendered as the sidebar route's main panel.
 */
function MemoriesPage(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const [queryDraft, setQueryDraft] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [filters, setFilters] = React.useState({
    scope: '',
    role: '',
    kind: '',
    status: 'active',
    project: '',
  })
  const [projectDraft, setProjectDraft] = React.useState('')
  const [tags, setTags] = React.useState([])
  const [tagsDraft, setTagsDraft] = React.useState('')
  const [limit, setLimit] = React.useState(20)
  const [offset, setOffset] = React.useState(0)
  const [selectedId, setSelectedId] = React.useState(null)
  const [toast, setToast] = React.useState(null)

  const call = React.useCallback(
    () =>
      callRemote(remote, ready, 'listMemories', [listInputOf(query, filters, tags, limit, offset)], t),
    [
      remote,
      ready,
      t,
      query,
      filters.scope,
      filters.role,
      filters.kind,
      filters.status,
      filters.project,
      tags,
      limit,
      offset,
    ],
  )
  const dependencies = [
    query,
    filters.scope,
    filters.role,
    filters.kind,
    filters.status,
    filters.project,
    tags,
    limit,
    offset,
  ]
  const { data, error, loading, reload } = useRemoteCall(call, dependencies)
  const statsCall = React.useCallback(
    () => callRemote(remote, ready, 'stats', [], t),
    [remote, ready, t],
  )
  const stats = useRemoteCall(statsCall, [])

  // A delete can shrink `total` below the current offset; move to the last
  // non-empty page instead of leaving the table on an empty winner.
  React.useEffect(() => {
    if (data === undefined) return
    const clamped = clampOffset(data.total, limit, offset)
    if (clamped !== offset) setOffset(clamped)
  }, [data, limit, offset])

  // The delete confirmation closes the dialog; its success is reported by the
  // localized toast the page owns (the deleted row is already gone).
  React.useEffect(() => {
    if (toast === null) return undefined
    const timer = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(timer)
  }, [toast])

  const setFilter = (key, value) => {
    setFilters(Object.assign({}, filters, { [key]: value }))
    setOffset(0)
  }
  const commitProject = () => {
    const next = projectDraft.trim()
    if (next !== filters.project) setFilter('project', next)
  }
  const commitTags = () => {
    const next = parseTags(tagsDraft)
    if (next.join(',') !== tags.join(',')) {
      setTags(next)
      setOffset(0)
    }
  }
  const submitSearch = () => {
    setQuery(queryDraft.trim())
    setOffset(0)
  }
  const resetAll = () => {
    setQueryDraft('')
    setQuery('')
    setFilters({ scope: '', role: '', kind: '', status: 'active', project: '' })
    setProjectDraft('')
    setTags([])
    setTagsDraft('')
    setLimit(20)
    setOffset(0)
  }
  const refresh = () => {
    reload()
    stats.reload()
  }

  const columns = [
    {
      key: 'l0',
      label: t('colMemory'),
      render: (row) => h(MemoryResultCell, { t, row }),
    },
    {
      key: 'role',
      label: t('roleLabel'),
      render: (row) => h(Badge, null, labelled(t, ROLE_LABEL, row.role)),
    },
    { key: 'scope', label: t('colScope'), render: (row) => labelled(t, SCOPE_LABEL, row.scope) },
    { key: 'kind', label: t('colKind'), render: (row) => labelled(t, KIND_LABEL, row.kind) },
    { key: 'importance', label: t('colImportance'), render: (row) => formatScore(row.importance) },
    {
      key: 'tags',
      label: t('colTags'),
      render: (row) => (row.tags.length === 0 ? t('none') : row.tags.join(', ')),
    },
    { key: 'hitCount', label: t('colHits'), render: (row) => formatCount(row.hitCount) },
    { key: 'status', label: t('colStatus'), render: (row) => labelled(t, STATUS_LABEL, row.status) },
    { key: 'updatedAt', label: t('colUpdated'), render: (row) => formatTime(row.updatedAt, t('none')) },
  ]

  return h(
    'div',
    { style: props.embedded === true ? styles.page : styles.mainPage },
    h('h1', { style: styles.pageTitle }, t('memoriesTitle')),
    h('p', { style: styles.pageLead }, t('listIntro')),

    h(
      'div',
      { style: styles.toolbar },
      h('input', {
        type: 'search',
        style: Object.assign({}, styles.input, { minWidth: 240, flex: '1 1 260px' }),
        placeholder: t('searchPlaceholder'),
        value: queryDraft,
        onChange: (event) => setQueryDraft(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter') submitSearch()
        },
      }),
      h(Button, { label: t('search'), variant: 'primary', onClick: submitSearch }),
      h(
        Select,
        {
          value: filters.scope,
          options: [{ value: '', label: t('allScopes') }].concat(
            Object.keys(SCOPE_LABEL).map((value) => ({ value, label: t(SCOPE_LABEL[value]) })),
          ),
          onChange: (value) => setFilter('scope', value),
        },
      ),
      h(Select, {
        value: filters.role,
        options: [{ value: '', label: t('allRoles') }].concat(
          Object.keys(ROLE_LABEL).map((value) => ({ value, label: t(ROLE_LABEL[value]) })),
        ),
        onChange: (value) => setFilter('role', value),
      }),
      h(Select, {
        value: filters.kind,
        options: [{ value: '', label: t('allKinds') }].concat(
          KINDS.map((value) => ({ value, label: t(KIND_LABEL[value]) })),
        ),
        onChange: (value) => setFilter('kind', value),
      }),
      h(Select, {
        value: filters.status,
        options: [
          { value: 'active', label: t('statusActive') },
          { value: 'archived', label: t('statusArchived') },
          { value: 'all', label: t('statusAll') },
        ],
        onChange: (value) => setFilter('status', value),
      }),
      h('input', {
        type: 'text',
        style: Object.assign({}, styles.input, { minWidth: 130, flex: '0 1 160px' }),
        placeholder: t('filterTags'),
        value: tagsDraft,
        onChange: (event) => setTagsDraft(event.target.value),
        onBlur: commitTags,
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commitTags()
          }
        },
      }),
      h('input', {
        type: 'text',
        style: Object.assign({}, styles.input, { minWidth: 130, flex: '0 1 180px' }),
        placeholder: t('filterProject'),
        value: projectDraft,
        onChange: (event) => setProjectDraft(event.target.value),
        onBlur: commitProject,
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commitProject()
          }
        },
      }),
      h(Button, { label: t('reset'), onClick: resetAll }),
      h(Button, { label: t('refresh'), onClick: refresh }),
    ),

    stats.error !== undefined
      ? h(ErrorBox, { t, error: stats.error, onRetry: stats.reload })
      : stats.data === undefined
        ? null
        : h(
            'div',
            { style: styles.toolbar },
            h('span', { style: styles.muted }, `${t('totalLabel')}: ${formatCount(stats.data.total)}`),
            h('span', { style: styles.muted }, `${t('vaultEntriesLabel')}: ${formatCount(stats.data.vaultEntries)}`),
            h(
              'span',
              { style: styles.muted },
              `${t('lastDreamLabel')}: ${
                stats.data.lastDream === null
                  ? t('none')
                  : `${formatTime(stats.data.lastDream.at, t('none'))} · ${stats.data.lastDream.trigger} · ${
                      stats.data.lastDream.ok ? t('yes') : t('no')
                    }`
              }`,
            ),
          ),

    error !== undefined
      ? h(ErrorBox, { t, error, onRetry: reload })
      : loading
        ? h(Loading, { t })
        : h(
            React.Fragment,
            null,
            h(DataTable, {
              columns,
              rows: data === undefined ? [] : data.items,
              rowKey: (row) => row.id,
              emptyLabel: t('emptyList'),
              onRowClick: (row) => setSelectedId(row.id),
            }),
            h(
              'div',
              { style: styles.toolbar },
              h(
                Select,
                {
                  value: String(limit),
                  options: ['10', '20', '50', '100'].map((value) => ({
                    value,
                    label: `${value} / ${t('page')}`,
                  })),
                  onChange: (value) => {
                    setLimit(Number(value))
                    setOffset(0)
                  },
                },
              ),
              h('span', { style: styles.toolbarSpacer }),
              h(Pagination, {
                t,
                total: data === undefined ? 0 : data.total,
                limit,
                offset,
                onChange: setOffset,
              }),
            ),
          ),

    selectedId === null
      ? null
      : h(MemoryDetail, {
          t,
          remote,
          ready,
          id: selectedId,
          onClose: () => setSelectedId(null),
          onChanged: refresh,
          onDeleted: () => setToast(t('memoryDeleted')),
        }),

    h(Toast, { text: toast }),
  )
}

module.exports = { MemoriesPage, MemoryDetail, MemoryResultCell, evidenceSnippetText }
