/**
 * Vault page: status, first-run creation, unlock/lock, entry management and the
 * approval/audit trail.
 *
 * The page never displays a secret: `vaultList`/`vaultAudit` only ever carry
 * metadata, the add form masks its input and clears it after submit (success or
 * failure), and errors show a localized message plus the Host code - never the
 * value the user typed. Deleting asks for a second confirmation because it
 * destroys the only copy of a stored secret.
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
  SmallButton,
  Field,
  TextInput,
  Select,
  Checkbox,
  Badge,
  Section,
  DataTable,
  jsonText,
} = require('./shared.js')

/**
 * Largest backup file the page reads before sending it to the Host (50 MiB).
 *
 * The Host enforces the same cap; checking here avoids reading and serializing
 * a huge file into the RPC call only to be rejected.
 */
const MAX_BACKUP_FILE_BYTES = 50 * 1024 * 1024

/** Locale key of each stable vault failure code. */
const VAULT_ERROR_LABEL = {
  'vault-wrong-passphrase': 'vaultErrorWrongPassphrase',
  'vault-device-mismatch': 'vaultErrorDeviceMismatch',
  'vault-disabled': 'vaultErrorDisabled',
  'vault-not-initialized': 'vaultErrorNotInitialized',
  'vault-protector-failed': 'vaultErrorProtectorFailed',
  'vault-locked': 'vaultErrorLocked',
  'vault-not-found': 'vaultErrorNotFound',
  // Generic Host validation failure (empty input, a bad allowlist, …); the raw
  // English Host message is replaced by localized copy while the code stays on
  // the error for support.
  'memory/invalid-input': 'invalidInput',
}

/**
 * Locale key of one stable vault failure code, or `null` when unknown.
 *
 * @param {string} code Host failure code.
 * @returns {string|null} A `memory.*` locale key.
 */
function vaultErrorKey(code) {
  return Object.prototype.hasOwnProperty.call(VAULT_ERROR_LABEL, code)
    ? VAULT_ERROR_LABEL[code]
    : null
}

/**
 * Rebuild one thrown Remote failure with localized copy while keeping its code.
 *
 * The code stays on the error so `ErrorBox` still renders `(code)` for support,
 * and an unknown code falls back to the Host's own message.
 */
function localizedFailure(t, error) {
  if (!(error instanceof Error)) return error
  const code = typeof error.code === 'string' ? error.code : undefined
  const key = code === undefined ? null : vaultErrorKey(code)
  if (key === null) return error
  const localized = new Error(t(key))
  localized.code = code
  return localized
}

/** Read-only vault status card. */
function VaultStatusCard(props) {
  const t = props.t
  const status = props.status
  const tone = status.enabled === false ? 'warn' : status.unlocked ? 'on' : 'warn'
  const state =
    status.enabled === false
      ? t('vaultDisabled')
      : status.unlocked
        ? t('vaultUnlocked')
        : t('vaultLocked')
  return h(
    Section,
    { title: t('vaultTitle'), hint: t('vaultHint') },
    h(
      'div',
      { style: styles.toolbar },
      h(Badge, { tone }, state),
      status.initialized
        ? h(Badge, null, t('vaultInitialized'))
        : h(Badge, null, t('vaultNotInitialized')),
      h('span', { style: styles.muted }, `${t('vaultEntryCount')}: ${formatCount(status.entryCount)}`),
      status.protectorKind === undefined
        ? null
        : h('span', { style: styles.muted }, `${t('vaultProtector')}: ${status.protectorKind}`),
      status.writeKeyAvailable === true
        ? h(Badge, { tone: 'on' }, t('vaultWriteKeyAvailable'))
        : null,
      status.pendingAuthorizationCount === undefined || status.pendingAuthorizationCount === 0
        ? null
        : h(
            Badge,
            { tone: 'warn' },
            `${t('vaultPendingAuthorization')}: ${formatCount(status.pendingAuthorizationCount)}`,
          ),
    ),
    status.degradation === undefined
      ? null
      : h(
          'div',
          { style: styles.warning },
          `${t('vaultDegradation')}: ${status.degradation.message} (${status.degradation.requested} → ${status.degradation.effective})`,
        ),
    status.degraded === undefined
      ? null
      : h(
          'div',
          { style: styles.warning },
          `${t('vaultDegraded')}: ${formatCount(status.degraded.count)}`,
        ),
    h('p', { style: styles.hint }, t('vaultSecretsNote')),
  )
}

/**
 * Save one backup document through the browser's download path.
 *
 * The text is user data: it is written to a Blob and handed to an anchor
 * click, never logged and never rendered.
 *
 * @param {string} text Backup document or encryption envelope.
 * @param {string} filename Suggested file name.
 */
function downloadBackup(text, filename) {
  const blob = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // Revoke after the click had a chance to consume the URL.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/**
 * Vault page component rendered inside the memory tab shell.
 */
function VaultPage(props) {
  const t = props.t
  const remote = props.remote
  const ready = props.ready
  const [createPassphrase, setCreatePassphrase] = React.useState('')
  const [createConfirm, setCreateConfirm] = React.useState('')
  const [unlockPassphrase, setUnlockPassphrase] = React.useState('')
  const [entryLabel, setEntryLabel] = React.useState('')
  const [entrySecret, setEntrySecret] = React.useState('')
  const [busy, setBusy] = React.useState(null)
  const [actionError, setActionError] = React.useState(null)
  const [confirmingId, setConfirmingId] = React.useState(null)
  const [allowlistEditId, setAllowlistEditId] = React.useState(null)
  const [allowlistDraft, setAllowlistDraft] = React.useState('')
  const [commandEditId, setCommandEditId] = React.useState(null)
  const [commandDraft, setCommandDraft] = React.useState('')
  const [toast, setToast] = React.useState(null)
  // Minimal backup controls (Task 18): one passphrase field shared by export
  // and import, a vault-secrets opt-in and an import strategy.
  const [backupPassphrase, setBackupPassphrase] = React.useState('')
  const [backupIncludeVault, setBackupIncludeVault] = React.useState(false)
  const [backupStrategy, setBackupStrategy] = React.useState('merge')
  const [backupBusy, setBackupBusy] = React.useState(null)
  const [backupError, setBackupError] = React.useState(null)
  const [backupNotice, setBackupNotice] = React.useState(null)

  const call = React.useCallback(async () => {
    const status = await callRemote(remote, ready, 'vaultStatus', [], t)
    const list = await callRemote(remote, ready, 'vaultList', [], t)
    return { status, list }
  }, [remote, ready, t])
  const { data, error, loading, reload } = useRemoteCall(call, [])
  const auditCall = React.useCallback(
    () => callRemote(remote, ready, 'vaultAudit', [{ limit: 50 }], t),
    [remote, ready, t],
  )
  const audit = useRemoteCall(auditCall, [])
  const refresh = () => {
    reload()
    audit.reload()
  }

  React.useEffect(() => {
    if (toast === null) return undefined
    const timer = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(timer)
  }, [toast])

  /** Run one action with a shared busy flag, error box and refresh. */
  const run = async (key, action, noticeKey) => {
    setBusy(key)
    setActionError(null)
    try {
      await action()
      setToast(t(noticeKey))
      refresh()
    } catch (failure) {
      setActionError(localizedFailure(t, failure))
    } finally {
      setBusy(null)
    }
  }

  const onCreate = async () => {
    if (createPassphrase === '') {
      setActionError(new Error(t('vaultPassphraseRequired')))
      return
    }
    if (createPassphrase !== createConfirm) {
      setActionError(new Error(t('vaultPassphraseMismatch')))
      return
    }
    await run('create', async () => {
      await callRemote(remote, ready, 'vaultUnlock', [{ passphrase: createPassphrase }], t)
      setCreatePassphrase('')
      setCreateConfirm('')
    }, 'vaultCreatedNotice')
  }

  const onUnlock = async () => {
    if (unlockPassphrase === '') {
      setActionError(new Error(t('vaultPassphraseRequired')))
      return
    }
    await run('unlock', async () => {
      await callRemote(remote, ready, 'vaultUnlock', [{ passphrase: unlockPassphrase }], t)
      setUnlockPassphrase('')
    }, 'vaultUnlockedNotice')
  }

  const onLock = async () => {
    setBusy('lock')
    setActionError(null)
    try {
      await callRemote(remote, ready, 'vaultLock', [], t)
      setToast(t('vaultLockedNotice'))
      refresh()
    } catch (failure) {
      setActionError(localizedFailure(t, failure))
    } finally {
      setBusy(null)
    }
  }

  const onAdd = async () => {
    // Validate locally first: an empty form is a UI state, not a Host failure,
    // and letting it through only produced an unlocalized English error.
    if (entryLabel.trim() === '' || entrySecret.trim() === '') {
      setActionError(new Error(t('vaultEntryRequired')))
      return
    }
    setBusy('add')
    setActionError(null)
    try {
      await callRemote(
        remote,
        ready,
        'vaultAdd',
        [{ label: entryLabel.trim(), secret: entrySecret }],
        t,
      )
      setEntryLabel('')
      setToast(t('vaultEntryAdded'))
      refresh()
    } catch (failure) {
      setActionError(localizedFailure(t, failure))
    } finally {
      // The masked input is cleared whether the entry was stored or not.
      setEntrySecret('')
      setBusy(null)
    }
  }

  /** Input fields shared by the export and import calls; empty means "no passphrase". */
  const backupInput = () => {
    const input = {}
    if (backupPassphrase !== '') input.passphrase = backupPassphrase
    return input
  }

  /** Download the whole store as one backup document. */
  const onExportBackup = async () => {
    setBackupBusy('export')
    setBackupError(null)
    setBackupNotice(null)
    try {
      const result = await callRemote(
        remote,
        ready,
        'exportBackup',
        [{ ...backupInput(), ...(backupIncludeVault ? { includeVault: true } : {}) }],
        t,
      )
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      downloadBackup(result.text, `dsh-memory-backup-${stamp}.json`)
      const warnings = Array.isArray(result.warnings) ? result.warnings : []
      // Render what the Host actually wrote: a passphrase (with or without
      // included vault secrets) encrypts the whole document, and the notice
      // must not imply either more or less protection than that.
      const base =
        result.encrypted === true
          ? t('backupExportedEncryptedNotice')
          : t('backupExportedNotice')
      setBackupNotice(
        warnings.length === 0
          ? base
          : `${base} ${t('backupWarningLabel')}: ${warnings.join('; ')}`,
      )
    } catch (failure) {
      setBackupError(localizedFailure(t, failure))
    } finally {
      setBackupBusy(null)
    }
  }

  /** Read one chosen file and restore it into the store. */
  const onImportBackup = async (event) => {
    const file = event.target.files && event.target.files[0]
    if (!file) return
    // Local guard: never read or send a file the Host would reject anyway.
    if (typeof file.size === 'number' && file.size > MAX_BACKUP_FILE_BYTES) {
      setBackupError(new Error(t('backupFileTooLarge')))
      setBackupNotice(null)
      event.target.value = ''
      return
    }
    setBackupBusy('import')
    setBackupError(null)
    setBackupNotice(null)
    try {
      const text = await file.text()
      const result = await callRemote(
        remote,
        ready,
        'importBackup',
        [{ text, strategy: backupStrategy, ...backupInput() }],
        t,
      )
      const warnings = Array.isArray(result.warnings) ? result.warnings : []
      setBackupNotice(
        warnings.length === 0
          ? t('backupImportedNotice')
          : `${t('backupImportedNotice')} ${t('backupWarningLabel')}: ${warnings.join('; ')}`,
      )
      refresh()
    } catch (failure) {
      setBackupError(localizedFailure(t, failure))
    } finally {
      setBackupBusy(null)
      // Allow choosing the same file again after a failure.
      event.target.value = ''
    }
  }

  const onSaveAllowlist = async (id) => {
    const hosts = allowlistDraft
      .split(',')
      .map((host) => host.trim())
      .filter((host) => host !== '')
    await run(
      `allowlist:${id}`,
      async () => {
        await callRemote(remote, ready, 'vaultSetAllowlist', [{ id, hosts }], t)
        setAllowlistEditId(null)
      },
      'vaultAllowlistSaved',
    )
  }

  /**
   * Parse the text form of a program grant list.
   *
   * One grant per line: `program` or `program | arg1 arg2`. A pipe that is
   * absent means "any arguments". The Host validates the same shape again.
   */
  const parseCommandDraft = () =>
    commandDraft
      .split(';')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => {
        const [programPart, argsPart] = line.split('|')
        const program = (programPart || '').trim()
        const argsPrefix = (argsPart || '')
          .trim()
          .split(/\s+/)
          .filter((arg) => arg !== '')
        return argsPrefix.length === 0 ? { program } : { program, argsPrefix }
      })
      .filter((grant) => grant.program !== '')

  const formatCommandGrants = (grants) =>
    (Array.isArray(grants) ? grants : [])
      .map((grant) =>
        grant.argsPrefix === undefined || grant.argsPrefix.length === 0
          ? grant.program
          : `${grant.program} | ${grant.argsPrefix.join(' ')}`,
      )
      .join('; ')

  const onSaveCommands = async (id) => {
    const commandAllowlist = parseCommandDraft()
    await run(
      `commands:${id}`,
      async () => {
        await callRemote(remote, ready, 'vaultSetCommandAllowlist', [{ id, commandAllowlist }], t)
        setCommandEditId(null)
      },
      'vaultCommandsSaved',
    )
  }

  /**
   * The model's `proposedUse` metadata, if present.
   *
   * It is only a suggestion: nothing is authorized until the user adopts it
   * through one of the Remote methods below.
   */
  const proposedUseOf = (row) => {
    const meta = row === null || typeof row !== 'object' ? null : row.meta
    if (meta === null || typeof meta !== 'object') return undefined
    const proposed = meta.proposedUse
    return proposed !== null && typeof proposed === 'object' ? proposed : undefined
  }

  const proposedHostsOf = (row) => {
    const hosts = proposedUseOf(row)?.hosts
    return Array.isArray(hosts) ? hosts.filter((host) => typeof host === 'string') : []
  }

  const proposedCommandsOf = (row) => {
    const commands = proposedUseOf(row)?.commands
    return Array.isArray(commands)
      ? commands.filter((command) => command !== null && typeof command === 'object' && typeof command.program === 'string')
      : []
  }

  const onAdoptProposal = async (row) => {
    const hosts = proposedHostsOf(row)
    const commands = proposedCommandsOf(row)
    if (hosts.length === 0 && commands.length === 0) return
    await run(
      `adopt:${row.id}`,
      async () => {
        if (hosts.length > 0) {
          await callRemote(remote, ready, 'vaultSetAllowlist', [{ id: row.id, hosts }], t)
        }
        if (commands.length > 0) {
          await callRemote(remote, ready, 'vaultSetCommandAllowlist', [
            { id: row.id, commandAllowlist: commands },
          ], t)
        }
      },
      'vaultProposalAdopted',
    )
  }

  const status = data === undefined ? null : data.status
  const entries = data === undefined ? [] : data.list.items

  const entryColumns = [
    {
      key: 'name',
      label: t('vaultColLabel'),
      render: (row) => {
        const hosts = proposedHostsOf(row)
        const commands = proposedCommandsOf(row)
        const proposalText = [
          hosts.length === 0 ? null : hosts.join(', '),
          commands.length === 0 ? null : formatCommandGrants(commands),
        ]
          .filter((part) => part !== null)
          .join(' / ')
        return h(
          'div',
          null,
          row.name,
          row.auto ? h(Badge, { tone: 'on' }, t('vaultAuto')) : null,
          row.pending ? h(Badge, { tone: 'warn' }, t('vaultPending')) : null,
          proposalText === ''
            ? null
            : h(
                'div',
                { style: styles.muted },
                `${t('vaultProposedUse')}: ${proposalText}`,
                h(SmallButton, {
                  label: t('vaultAdoptProposal'),
                  disabled: busy !== null,
                  onClick: () => onAdoptProposal(row),
                }),
              ),
        )
      },
    },
    {
      key: 'sealKind',
      label: t('vaultColSeal'),
      render: (row) => {
        const seal = row.sealKind || 'mk'
        if (seal !== 'write-key-v1') return seal
        return `${seal} (${status !== null && status.unlocked ? t('vaultSealedReadable') : t('vaultSealedLocked')})`
      },
    },
    {
      key: 'allowlist',
      label: t('vaultColAllowlist'),
      render: (row) =>
        allowlistEditId === row.id
          ? h(
              'div',
              { style: styles.toolbar },
              h(TextInput, {
                value: allowlistDraft,
                placeholder: t('vaultAllowlistPlaceholder'),
                onChange: setAllowlistDraft,
              }),
              h(SmallButton, {
                label: busy === `allowlist:${row.id}` ? t('saving') : t('save'),
                disabled: busy !== null,
                onClick: () => onSaveAllowlist(row.id),
              }),
              h(SmallButton, {
                label: t('cancel'),
                disabled: busy !== null,
                onClick: () => setAllowlistEditId(null),
              }),
            )
          : h(
              'div',
              { style: styles.toolbar },
              h(
                'span',
                null,
                row.allowlist.length === 0 ? t('vaultAllowlistEmpty') : row.allowlist.join(', '),
              ),
              h(SmallButton, {
                label: t('vaultAllowlistEdit'),
                disabled: busy !== null,
                onClick: () => {
                  const hosts =
                    row.allowlist.length > 0 ? row.allowlist : proposedHostsOf(row)
                  setAllowlistDraft(hosts.join(', '))
                  setAllowlistEditId(row.id)
                },
              }),
            ),
    },
    {
      key: 'commandAllowlist',
      label: t('vaultColCommands'),
      render: (row) =>
        commandEditId === row.id
          ? h(
              'div',
              { style: styles.toolbar },
              h(TextInput, {
                value: commandDraft,
                placeholder: t('vaultCommandsPlaceholder'),
                onChange: setCommandDraft,
              }),
              h(SmallButton, {
                label: busy === `commands:${row.id}` ? t('saving') : t('save'),
                disabled: busy !== null,
                onClick: () => onSaveCommands(row.id),
              }),
              h(SmallButton, {
                label: t('cancel'),
                disabled: busy !== null,
                onClick: () => setCommandEditId(null),
              }),
            )
          : h(
              'div',
              { style: styles.toolbar },
              h(
                'span',
                null,
                row.commandAllowlist.length === 0
                  ? t('vaultCommandsEmpty')
                  : formatCommandGrants(row.commandAllowlist),
              ),
              h(SmallButton, {
                label: t('vaultCommandsEdit'),
                disabled: busy !== null,
                onClick: () => {
                  const grants =
                    row.commandAllowlist.length > 0
                      ? row.commandAllowlist
                      : proposedCommandsOf(row)
                  setCommandDraft(formatCommandGrants(grants))
                  setCommandEditId(row.id)
                },
              }),
            ),
    },
    { key: 'uses', label: t('vaultColUses'), render: (row) => formatCount(row.uses) },
    {
      key: 'createdAt',
      label: t('vaultColCreated'),
      render: (row) => formatTime(row.createdAt, t('none')),
    },
    {
      key: 'updatedAt',
      label: t('vaultColUpdated'),
      render: (row) => formatTime(row.updatedAt, t('none')),
    },
    {
      key: 'lastUsedAt',
      label: t('vaultColLastUsed'),
      render: (row) => formatTime(row.lastUsedAt, t('none')),
    },
    {
      key: 'actions',
      label: t('vaultColActions'),
      render: (row) =>
        h(
          'div',
          { style: styles.rowActions },
          h(SmallButton, {
            label: busy === `rotate:${row.id}` ? t('vaultRotating') : t('vaultRotate'),
            disabled: busy !== null,
            onClick: () =>
              run(`rotate:${row.id}`, async () => {
                await callRemote(remote, ready, 'vaultRotate', [{ id: row.id }], t)
              }, 'vaultEntryRotated'),
          }),
          confirmingId === row.id
            ? h(SmallButton, {
                label: t('confirmDelete'),
                variant: 'danger',
                disabled: busy !== null,
                onClick: () =>
                  run(`remove:${row.id}`, async () => {
                    await callRemote(remote, ready, 'vaultRemove', [{ id: row.id }], t)
                    setConfirmingId(null)
                  }, 'vaultEntryRemoved'),
              })
            : h(SmallButton, {
                label: t('delete'),
                variant: 'danger',
                disabled: busy !== null,
                onClick: () => setConfirmingId(row.id),
              }),
          confirmingId === row.id
            ? h(SmallButton, {
                label: t('cancel'),
                disabled: busy !== null,
                onClick: () => setConfirmingId(null),
              })
            : null,
        ),
    },
  ]

  const auditColumns = [
    { key: 'at', label: t('colTime'), render: (row) => formatTime(row.at, t('none')) },
    { key: 'action', label: t('vaultColAction'), render: (row) => row.action },
    {
      key: 'detail',
      label: t('vaultColDetail'),
      render: (row) => h('pre', { style: styles.pre }, jsonText(row.detail)),
    },
  ]

  /** The enabled-state body: create, unlock or manage. */
  let body
  if (status !== null && status.enabled === false) {
    body = h('div', { style: styles.notice }, t('vaultDisabledHint'))
  } else if (status !== null && status.lostKeyfile === true) {
    // A missing key file over existing ciphertext is not a first run: showing
    // the Create form here could permanently destroy the stored secrets.
    body = h(
      Section,
      { title: t('vaultLostKeyfileTitle'), hint: t('vaultLostKeyfileHint') },
      h('div', { style: styles.warning }, t('vaultLostKeyfileBody')),
    )
  } else if (status !== null && status.initialized !== true) {
    body = h(
      Section,
      { title: t('vaultCreateTitle'), hint: t('vaultCreateHint') },
      h(
        'div',
        { style: styles.grid },
        h(
          Field,
          { label: t('vaultPassphrase') },
          h(TextInput, {
            type: 'password',
            value: createPassphrase,
            onChange: setCreatePassphrase,
          }),
        ),
        h(
          Field,
          { label: t('vaultPassphraseConfirm') },
          h(TextInput, {
            type: 'password',
            value: createConfirm,
            onChange: setCreateConfirm,
          }),
        ),
      ),
      h(
        'div',
        null,
        h(Button, {
          label: busy === 'create' ? t('vaultCreating') : t('vaultCreateAction'),
          variant: 'primary',
          disabled: busy !== null,
          onClick: onCreate,
        }),
      ),
    )
  } else if (status !== null && !status.unlocked) {
    body = h(
      Section,
      { title: t('vaultUnlockTitle'), hint: t('vaultUnlockHint') },
      h(
        'div',
        { style: styles.toolbar },
        h(
          Field,
          { label: t('vaultPassphrase') },
          h(TextInput, {
            type: 'password',
            value: unlockPassphrase,
            onChange: setUnlockPassphrase,
          }),
        ),
        h(Button, {
          label: busy === 'unlock' ? t('vaultUnlocking') : t('vaultUnlock'),
          variant: 'primary',
          disabled: busy !== null,
          onClick: onUnlock,
        }),
      ),
    )
  } else if (status !== null) {
    body = h(
      React.Fragment,
      null,
      h(
        Section,
        { title: t('vaultEntriesTitle'), hint: t('vaultEntriesHint') },
        h(
          'div',
          { style: styles.toolbar },
          h(Button, {
            label: busy === 'lock' ? t('vaultLocking') : t('vaultLock'),
            disabled: busy !== null,
            onClick: onLock,
          }),
        ),
        h('p', { style: styles.hint }, t('vaultCommandsNote')),
        h(DataTable, {
          columns: entryColumns,
          rows: entries,
          rowKey: (row) => row.id,
          emptyLabel: t('vaultEmpty'),
        }),
      ),
      h(
        Section,
        { title: t('vaultAddTitle'), hint: t('vaultAddHint') },
        h(
          'div',
          { style: styles.grid },
          h(
            Field,
            { label: t('vaultLabel') },
            h(TextInput, { value: entryLabel, onChange: setEntryLabel }),
          ),
          h(
            Field,
            { label: t('vaultSecret'), hint: t('vaultSecretHint') },
            h(TextInput, {
              type: 'password',
              value: entrySecret,
              onChange: setEntrySecret,
            }),
          ),
        ),
        h(
          'div',
          null,
          h(Button, {
            label: busy === 'add' ? t('vaultAdding') : t('vaultAdd'),
            variant: 'primary',
            disabled: busy !== null,
            onClick: onAdd,
          }),
        ),
      ),
      h(
        Section,
        { title: t('backupTitle'), hint: t('backupHint') },
        backupError === null ? null : h(ErrorBox, { t, error: backupError }),
        h(
          'div',
          { style: styles.grid },
          h(
            Field,
            { label: t('backupPassphrase'), hint: t('backupPassphraseHint') },
            h(TextInput, {
              type: 'password',
              value: backupPassphrase,
              onChange: setBackupPassphrase,
            }),
          ),
          h(
            Field,
            { label: t('backupStrategy') },
            h(Select, {
              value: backupStrategy,
              onChange: setBackupStrategy,
              options: [
                { value: 'merge', label: t('backupStrategyMerge') },
                { value: 'replace', label: t('backupStrategyReplace') },
              ],
            }),
          ),
        ),
        h(
          'div',
          { style: styles.toolbar },
          h(Checkbox, {
            checked: backupIncludeVault,
            onChange: setBackupIncludeVault,
            label: t('backupIncludeVault'),
          }),
          h(Button, {
            label: backupBusy === 'export' ? t('backupExporting') : t('backupExport'),
            variant: 'primary',
            disabled: busy !== null || backupBusy !== null,
            onClick: onExportBackup,
          }),
        ),
        h('p', { style: styles.hint }, t('backupImportHint')),
        h('input', {
          type: 'file',
          accept: '.json,application/json',
          disabled: backupBusy !== null,
          onChange: onImportBackup,
          style: styles.input,
        }),
        backupNotice === null ? null : h('p', { style: styles.hint }, backupNotice),
      ),
    )
  } else {
    body = h(Loading, { t })
  }

  return h(
    'div',
    { style: styles.page },
    h('h1', { style: styles.pageTitle }, t('vaultTitle')),
    h('p', { style: styles.pageLead }, t('vaultIntro')),

    error !== undefined
      ? h(ErrorBox, { t, error, onRetry: refresh })
      : loading || data === undefined
        ? h(Loading, { t })
        : h(
            React.Fragment,
            null,
            h(VaultStatusCard, { t, status }),
            actionError === null ? null : h(ErrorBox, { t, error: actionError }),
            body,
            status.enabled === false
              ? null
              : h(
                  Section,
                  { title: t('vaultAuditTitle'), hint: t('vaultAuditHint') },
                  audit.error !== undefined
                    ? h(ErrorBox, { t, error: audit.error, onRetry: audit.reload })
                    : h(DataTable, {
                        columns: auditColumns,
                        rows: audit.data === undefined ? [] : audit.data.items,
                        rowKey: (row) =>
                          `${row.at}-${row.action}-${JSON.stringify(row.detail).slice(0, 40)}`,
                        emptyLabel: t('vaultNoAudit'),
                      }),
                ),
          ),

    h(Toast, { text: toast }),
  )
}

module.exports = { VaultPage, vaultErrorKey }
