/**
 * Local command execution with a vault secret (v0.8.1, design §4).
 *
 * `vault_use` only speaks HTTP; this module covers the local half: ssh,
 * databases, package managers and CLI tools. The trust model is the same as
 * `vault_use`: the **user** grants, per entry, which programs (and optional
 * argument prefixes) may receive the secret; the model decides when to call.
 *
 * Hard rules:
 *  - no shell: `spawn(program, argv, { shell: false })`, so nothing is
 *    re-parsed and no `{{secret}}` substitution happens in argv;
 *  - the secret travels only through an environment variable, stdin or a
 *    short-lived 0600 file;
 *  - interpreters are refused even when granted: granting `bash` or `node`
 *    would hand the plaintext to the model's own input;
 *  - output is redacted and bounded, and every call is audited without the
 *    value.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, isAbsolute, join, win32 } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getVaultEntry, touchVaultEntry, type VaultCommandGrant, type VaultRow } from '../store/vault.ts'
import { recordAudit } from '../store/audit.ts'
import { nowMs } from '../util/time.ts'
import { VaultError } from './keyguard.ts'
import { VaultEntryError, openEntryForRow, type VaultRuntime } from './use.ts'

/** Injection modes accepted from the model. */
export const VAULT_EXEC_INJECTIONS = ['env', 'stdin', 'file'] as const

/** One injection mode. */
export type VaultExecInjection = (typeof VAULT_EXEC_INJECTIONS)[number]

/** Default environment variable that receives the secret. */
export const VAULT_EXEC_DEFAULT_ENV = 'VAULT_SECRET'

/** Longest single argument `vault_exec` accepts, in characters. */
const MAX_ARG_CHARS = 4096

/** Most arguments `vault_exec` accepts. */
const MAX_ARGV = 64

/** How long a killed child may linger before SIGKILL. */
const KILL_GRACE_MS = 5_000

/** Placeholder replaced by the temporary secret file path. */
export const VAULT_EXEC_FILE_PLACEHOLDER = '{{vaultFile}}'

/**
 * Programs that are refused even when the user grants them.
 *
 * A shell or an interpreter turns "run this program" into "run arbitrary code
 * with the secret in scope", which is exactly the capability the user did not
 * grant. Patterns (not exact names) cover the versioned and aliased installs:
 * `python3.11`, `pythonw.exe`, `nodejs`, `pwsh7`, `wsl.exe`, and the wrappers
 * that exist only to launch another program (`env`, `busybox`, `timeout`,
 * `xargs`, `sudo`, …). This list
 * is defence in depth, not a complete sandbox: the real control is the user's
 * per-entry grant.
 */
const INTERPRETER_PATTERNS: readonly RegExp[] = [
  // sh, bash, ash, zsh, fish, dash, ksh, csh, tcsh
  /^(?:ba|a|z|fi|da|k|c|tc)?sh(?:\.exe)?$/i,
  /^(?:pwsh|powershell)[0-9.]*(?:\.exe)?$/i,
  /^cmd(?:\.exe)?$/i,
  // node, nodejs, node18, node.exe
  /^node(?:js)?[0-9.]*(?:\.exe)?$/i,
  // python, pythonw, python3, python3.11, py, pyw, py.exe
  /^(?:pythonw?|pyw?)[0-9.]*(?:\.exe)?$/i,
  /^(?:perl|ruby|php|lua)[0-9.]*(?:\.exe)?$/i,
  /^(?:deno|bun)[0-9.]*(?:\.exe)?$/i,
  /^(?:mshta|wscript|cscript)(?:\.exe)?$/i,
  // Launch wrappers: granting one is granting arbitrary execution.
  /^(?:wsl|env|eval|exec|xargs|parallel|timeout|nice|nohup|setsid|sudo|su|doas|runuser|chroot|busybox)(?:\.exe)?$/i,
]

/** Failure modes of one `vault_exec` call. */
export type VaultExecErrorCode =
  | 'vault-exec-disabled'
  | 'vault-exec-denied'
  | 'vault-exec-interpreter'
  | 'invalid-argument'
  | 'not-found'
  | 'vault-locked'
  | 'vault-exec-timeout'
  | 'vault-exec-spawn-failed'

/** Thrown for a `vault_exec` failure; never carries the secret. */
export class VaultExecError extends Error {
  /** Machine-readable failure classification. */
  readonly code: VaultExecErrorCode

  constructor(code: VaultExecErrorCode, message?: string) {
    super(message ?? defaultExecMessage(code))
    this.name = 'VaultExecError'
    this.code = code
  }
}

function defaultExecMessage(code: VaultExecErrorCode): string {
  switch (code) {
    case 'vault-exec-disabled':
      return 'vault_exec is disabled in this profile'
    case 'vault-exec-denied':
      return 'the entry is not authorized for this program and argument prefix'
    case 'vault-exec-interpreter':
      return 'interpreters and shells cannot be authorized for vault_exec'
    case 'invalid-argument':
      return 'vault_exec received an invalid argument'
    case 'not-found':
      return 'the vault entry does not exist'
    case 'vault-locked':
      return 'the vault is locked'
    case 'vault-exec-timeout':
      return 'the command did not finish within the timeout'
    default:
      return 'the command could not be started'
  }
}

/** Resolved configuration of the local executor. */
export interface VaultExecConfig {
  /** Whether `vault_exec` is registered at all. */
  enabled?: boolean
  /** Timeout used when the caller omits one. */
  defaultTimeoutMs?: number
  /** Ceiling a caller-supplied timeout is clamped to. */
  maxTimeoutMs?: number
  /** Bytes kept from each output stream. */
  maxOutputBytes?: number
}

/** One `vault_exec` request. */
export interface VaultExecInput {
  id: string
  argv: readonly string[]
  inject?: VaultExecInjection
  envName?: string
  cwd?: string
  timeoutMs?: number
}

/** What one `vault_exec` call produced; never contains the secret. */
export interface VaultExecResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  truncated: boolean
  program: string
  durationMs: number
}

/** Collaborators of {@link execVaultEntry}. */
export interface VaultExecDeps {
  db: DatabaseSync
  runtime: VaultRuntime
  config: VaultExecConfig
  now?: () => number
  audit?: (entry: {
    action: string
    memoryId?: string | null
    at?: number
    detail?: unknown
  }) => void
  /** Test seam: spawn implementation. */
  spawnImpl?: typeof spawn
}

/** Default configuration values; mirrors `config.vault.exec`. */
const DEFAULT_EXEC: Required<VaultExecConfig> = {
  enabled: false,
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 300_000,
  maxOutputBytes: 64 * 1024,
}

/**
 * Whether one program name is an interpreter or shell.
 *
 * @param program Program path or name.
 * @returns `true` when it must be refused regardless of grants.
 */
export function isInterpreterProgram(program: string): boolean {
  // Accept Windows and POSIX separators on every host: vault data can travel
  // between machines, and the interpreter refusal must not depend on the OS
  // that happens to run the check.
  const name = basename(program.replaceAll('\\', '/')).toLowerCase()
  return INTERPRETER_PATTERNS.some((pattern) => pattern.test(name))
}

/**
 * Resolve `argv[0]` to an absolute path, searching PATH when needed.
 *
 * The resolved path is what the grant check and the audit record use, so a
 * grant cannot be satisfied by a same-named program earlier in PATH after the
 * fact. A failure to resolve is reported as `vault-exec-spawn-failed`.
 *
 * @param program First argv element.
 * @returns An absolute path.
 * @throws {VaultExecError} `vault-exec-spawn-failed` when it cannot be found.
 */
export function resolveProgramPath(program: string): string {
  if (isAbsolute(program)) return program
  const path = process.env.PATH ?? process.env.Path ?? ''
  const separator = delimiter === ';' ? win32.delimiter : delimiter
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : ['']
  const dirs = path.split(separator).filter((dir) => dir !== '')
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = join(dir, `${program}${extension}`)
      if (existsSync(candidate)) return candidate
    }
  }
  throw new VaultExecError(
    'vault-exec-spawn-failed',
    `the program ${JSON.stringify(program)} was not found on PATH`,
  )
}

/**
 * Whether one argv is covered by a command grant.
 *
 * `program` compares case-insensitively (Windows paths); `argsPrefix` compares
 * exactly, element by element, and a grant without a prefix covers every
 * argument list for that program.
 *
 * @param grants Entry grants.
 * @param program Resolved absolute program path.
 * @param args Arguments after the program.
 * @returns `true` when at least one grant matches.
 */
export function isCommandGranted(
  grants: readonly VaultCommandGrant[],
  program: string,
  args: readonly string[],
): boolean {
  const normalized = program.replaceAll('/', '\\').toLowerCase()
  for (const grant of grants) {
    if (typeof grant.program !== 'string') continue
    if (grant.program.replaceAll('/', '\\').toLowerCase() !== normalized) continue
    const prefix = grant.argsPrefix ?? []
    if (prefix.length === 0) return true
    if (prefix.length > args.length) continue
    if (prefix.every((arg, index) => arg === args[index])) return true
  }
  return false
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new VaultExecError('invalid-argument', `vault_exec ${field} must be a non-empty string`)
  }
  return value
}

function resolveConfig(config: VaultExecConfig | undefined): Required<VaultExecConfig> {
  return {
    enabled: config?.enabled === true,
    defaultTimeoutMs:
      typeof config?.defaultTimeoutMs === 'number' && config.defaultTimeoutMs > 0
        ? Math.floor(config.defaultTimeoutMs)
        : DEFAULT_EXEC.defaultTimeoutMs,
    maxTimeoutMs:
      typeof config?.maxTimeoutMs === 'number' && config.maxTimeoutMs > 0
        ? Math.floor(config.maxTimeoutMs)
        : DEFAULT_EXEC.maxTimeoutMs,
    maxOutputBytes:
      typeof config?.maxOutputBytes === 'number' && config.maxOutputBytes > 0
        ? Math.floor(config.maxOutputBytes)
        : DEFAULT_EXEC.maxOutputBytes,
  }
}

function normalizeArgv(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGV) {
    throw new VaultExecError('invalid-argument', 'vault_exec argv must be a non-empty array')
  }
  const argv: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new VaultExecError('invalid-argument', 'vault_exec argv entries must be strings')
    }
    if (item.length > MAX_ARG_CHARS) {
      throw new VaultExecError('invalid-argument', 'vault_exec argument is too long')
    }
    if (item.includes('\u0000')) {
      throw new VaultExecError('invalid-argument', 'vault_exec arguments cannot contain NUL')
    }
    argv.push(item)
  }
  return argv
}

function normalizeInjection(value: unknown): VaultExecInjection {
  if (value === undefined) return 'env'
  if (typeof value !== 'string' || !VAULT_EXEC_INJECTIONS.includes(value as VaultExecInjection)) {
    throw new VaultExecError('invalid-argument', 'vault_exec inject must be env, stdin or file')
  }
  return value as VaultExecInjection
}

function normalizeEnvName(value: unknown): string {
  if (value === undefined) return VAULT_EXEC_DEFAULT_ENV
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new VaultExecError('invalid-argument', 'vault_exec envName is not a valid variable name')
  }
  return value
}

/** Process-wide queue: one child holding a secret at a time (design §4.4). */
let execQueue: Promise<unknown> = Promise.resolve()

/**
 * Run one task after every previously enqueued `vault_exec` task settled.
 *
 * Serial execution keeps at most one child environment or temp file holding a
 * plaintext secret in the process, and keeps the audit trail ordered.
 */
function withExecQueue<T>(task: () => Promise<T>): Promise<T> {
  const run = execQueue.then(task, task)
  execQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * Run one authorized program with a vault secret.
 *
 * The call is serialized with every other `vault_exec` call in this process.
 *
 * @param deps Database, unlocked runtime, configuration, clock and audit seams.
 * @param input Entry id, argv, injection mode, timeout and cwd.
 * @returns Exit code, bounded output, truncation flag and timing.
 * @throws {VaultExecError} disabled/denied/interpreter/invalid/timeout/spawn failures.
 * @throws {VaultError} `locked` when the vault is not unlocked.
 */
export async function execVaultEntry(
  deps: VaultExecDeps,
  input: VaultExecInput,
): Promise<VaultExecResult> {
  return withExecQueue(() => runVaultEntry(deps, input))
}

/** Body of one `vault_exec` call; runs inside the process-wide queue. */
async function runVaultEntry(
  deps: VaultExecDeps,
  input: VaultExecInput,
): Promise<VaultExecResult> {
  const config = resolveConfig(deps.config)
  if (!config.enabled) throw new VaultExecError('vault-exec-disabled')
  if (!deps.runtime.isUnlocked()) throw new VaultError('locked')
  const id = requireString(input?.id, 'id')
  const argv = normalizeArgv(input?.argv)
  const injection = normalizeInjection(input?.inject)
  const envName = normalizeEnvName(input?.envName)
  const now = deps.now ?? nowMs
  const audit = deps.audit ?? ((entry) => {
    recordAudit(deps.db, {
      actor: 'vault',
      action: entry.action,
      memoryId: entry.memoryId ?? null,
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
      ...(entry.at === undefined ? {} : { at: entry.at }),
    })
  })

  const entry = getVaultEntry(deps.db, id)
  if (entry === null) throw new VaultExecError('not-found')

  const program = resolveProgramPath(argv[0])
  if (isInterpreterProgram(program)) {
    audit({
      action: 'vault_exec',
      memoryId: id,
      at: now(),
      detail: { id, program, outcome: 'interpreter-denied', ok: false },
    })
    throw new VaultExecError('vault-exec-interpreter')
  }
  const args = argv.slice(1)
  if (!isCommandGranted(entry.commandAllowlist, program, args)) {
    audit({
      action: 'vault_exec',
      memoryId: id,
      at: now(),
      detail: { id, program, outcome: 'denied', ok: false },
    })
    throw new VaultExecError('vault-exec-denied')
  }

  let secret: string
  try {
    secret = openEntryForRow(deps.runtime, entry)
  } catch {
    audit({
      action: 'vault_exec',
      memoryId: id,
      at: now(),
      detail: { id, program, outcome: 'entry-unreadable', ok: false },
    })
    throw new VaultEntryError('entry-unreadable')
  }

  const timeoutMs = Math.min(
    typeof input?.timeoutMs === 'number' && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : config.defaultTimeoutMs,
    config.maxTimeoutMs,
  )

  let secretFile: { dir: string; path: string } | undefined
  let finalArgs = args
  if (injection === 'file') {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-vault-exec-'))
    const path = join(dir, `secret-${randomBytes(8).toString('hex')}.txt`)
    writeFileSync(path, secret, { mode: 0o600 })
    secretFile = { dir, path }
    finalArgs = args.map((arg) => arg.replaceAll(VAULT_EXEC_FILE_PLACEHOLDER, path))
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  if (injection === 'env') childEnv[envName] = secret

  const spawnImpl = deps.spawnImpl ?? spawn
  const started = now()
  const maxOutput = config.maxOutputBytes
  let stdout = ''
  let stderr = ''
  let truncated = false
  let timedOut = false

  try {
    const child = spawnImpl(program, finalArgs, {
      shell: false,
      env: childEnv,
      cwd: input?.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // The child may already be gone.
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already terminated.
        }
      }, KILL_GRACE_MS).unref()
    }, timeoutMs)
    timer.unref()

    const capture = (chunk: Buffer, target: 'stdout' | 'stderr'): void => {
      const current = target === 'stdout' ? stdout : stderr
      if (current.length >= maxOutput) {
        truncated = true
        return
      }
      const text = chunk.toString('utf8')
      const remaining = maxOutput - current.length
      const slice = text.length > remaining ? text.slice(0, remaining) : text
      if (slice.length < text.length) truncated = true
      if (target === 'stdout') stdout += slice
      else stderr += slice
    }
    child.stdout?.on('data', (chunk: Buffer) => capture(chunk, 'stdout'))
    child.stderr?.on('data', (chunk: Buffer) => capture(chunk, 'stderr'))

    if (injection === 'stdin') {
      child.stdin?.write(`${secret}\n`)
      child.stdin?.end()
    } else {
      child.stdin?.end()
    }

    const result = await new Promise<{ exitCode: number | null; signal: string | null }>(
      (resolve, reject) => {
        child.on('error', reject)
        child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
      },
    ).finally(() => clearTimeout(timer))

    const durationMs = now() - started
    touchVaultEntry(deps.db, entry.id, now())
    audit({
      action: 'vault_exec',
      memoryId: id,
      at: now(),
      detail: {
        id,
        program,
        args: finalArgs.map((arg) => (secretFile !== undefined && arg === secretFile.path ? '{{vaultFile}}' : arg)),
        inject: injection,
        exitCode: result.exitCode,
        signal: result.signal,
        durationMs,
        timedOut,
        ok: result.exitCode === 0 && !timedOut,
      },
    })
    if (timedOut) throw new VaultExecError('vault-exec-timeout')

    return {
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: redactOutput(stdout, secret),
      stderr: redactOutput(stderr, secret),
      truncated,
      program,
      durationMs,
    }
  } catch (error) {
    if (error instanceof VaultExecError) throw error
    if (error instanceof VaultError || error instanceof VaultEntryError) throw error
    throw new VaultExecError('vault-exec-spawn-failed')
  } finally {
    if (secretFile !== undefined) {
      try {
        rmSync(secretFile.dir, { recursive: true, force: true })
      } catch {
        // A leftover temp file is the OS's cleanup problem now.
      }
    }
  }
}

/** Replace every occurrence of the secret in captured output. */
function redactOutput(text: string, secret: string): string {
  return text.split(secret).join('[REDACTED:vault]')
}

/**
 * User-facing grants of one entry, for the Vault page.
 *
 * @param entry Vault row.
 * @returns Program grants the UI may edit.
 */
export function commandGrantsOf(entry: VaultRow): VaultCommandGrant[] {
  return entry.commandAllowlist.map((grant) => ({
    program: grant.program,
    ...(grant.argsPrefix === undefined ? {} : { argsPrefix: [...grant.argsPrefix] }),
  }))
}
