// Thin wrapper around the Salesforce CLI (`sf`). Every call runs with `--json` and returns the
// parsed envelope, so the rest of the worker never parses human-readable output.

import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export class SfError extends Error {
  /**
   * @param {string} kind machine-readable reason, such as `sf_missing` or `invalid_params`
   * @param {string} message text shown to the person
   * @param {unknown} [data] extra details, such as a parsed CLI result
   */
  constructor(kind, message, data) {
    super(message)
    this.kind = kind
    this.data = data
  }
}

const isWindows = process.platform === 'win32'

/** Folders where installers and package managers usually put `sf`, added after the worker's PATH. */
export function extraPathDirs(platform = process.platform, env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  if (platform === 'win32') {
    return [
      env.APPDATA && path.win32.join(env.APPDATA, 'npm'),
      env.ProgramFiles && path.win32.join(env.ProgramFiles, 'sf', 'bin'),
      env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'sf', 'client', 'bin')
    ].filter(Boolean)
  }
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/local/sf/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.local', 'share', 'sf', 'client', 'bin')
  ]
}

/** Environment for every `sf` call: no update checks, no telemetry, errors as JSON on stdout. */
export function sfEnv(env = process.env) {
  const sep = isWindows ? ';' : ':'
  const current = env.PATH ?? env.Path ?? ''
  const extra = extraPathDirs().filter((dir) => !current.split(sep).includes(dir))
  // Settings that would choose an org behind the panel's back. The panel always names the org
  // with --target-org, and its default comes from the project's config only.
  const {
    SF_TARGET_ORG,
    SFDX_DEFAULTUSERNAME,
    SF_TARGET_DEV_HUB,
    SFDX_DEFAULTDEVHUBUSERNAME,
    ...rest
  } = env
  return {
    ...rest,
    PATH: [current, ...extra].filter(Boolean).join(sep),
    SF_AUTOUPDATE_DISABLE: 'true',
    SF_DISABLE_TELEMETRY: 'true',
    SFDX_DISABLE_TELEMETRY: 'true',
    SF_JSON_TO_STDOUT: 'true',
    SF_SKIP_NEW_VERSION_CHECK: 'true',
    SF_USE_PROGRESS_BAR: 'false',
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  }
}

/** Quotes one argument for cmd.exe. Arguments come from validated paths and aliases. */
export function quoteForCmd(arg) {
  if (/["%^&|<>!\r\n]/.test(arg)) {
    throw new SfError('invalid_params', `Unsupported character in "${arg}".`)
  }
  return /[\s,;=()]/.test(arg) || arg === '' ? `"${arg}"` : arg
}

/** Longest command line cmd.exe accepts is 8191 characters; keep a margin. */
const WINDOWS_COMMAND_LIMIT = 7600

/**
 * Parses the JSON envelope `sf --json` prints. The CLI can print a notice (such as the
 * telemetry note on first run) before the JSON, so this reads from the first line that opens an
 * object.
 */
export function parseEnvelope(stdout) {
  const text = String(stdout ?? '')
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fall through to the line scan.
  }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('{')) {
      try {
        return JSON.parse(lines.slice(i).join('\n'))
      } catch {
        // Keep looking.
      }
    }
  }
  return null
}

/**
 * Runs `sf` and resolves with `{ code, envelope, stdout, stderr }`. It never rejects for a
 * non-zero exit: deploy failures still print a full JSON result.
 *
 * @param {object} options
 * @param {string} options.sfPath `sf` executable, or `sf` to look it up on PATH
 * @param {string[]} options.args arguments without `--json`
 * @param {string} [options.cwd]
 * @param {AbortSignal} [options.signal]
 * @param {(line: string) => void} [options.onStderr] progress lines
 * @param {number} [options.timeoutMs]
 */
export function runSf({ sfPath, args, cwd, signal, onStderr, timeoutMs = 0 }) {
  const fullArgs = [...args, '--json']
  return new Promise((resolve, reject) => {
    let child
    try {
      if (isWindows) {
        const line = [quoteForCmd(sfPath), ...fullArgs.map(quoteForCmd)].join(' ')
        if (line.length > WINDOWS_COMMAND_LIMIT) {
          throw new SfError(
            'too_long',
            'Too many items for one command on Windows. Select whole folders instead of many single files.'
          )
        }
        child = spawn(line, { cwd, env: sfEnv(), shell: true, windowsHide: true })
      } else {
        child = spawn(sfPath, fullArgs, { cwd, env: sfEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      }
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let stderrLine = ''
    let settled = false
    let timer
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      killTree(child)
      finish(() => reject(new SfError('cancelled', 'Cancelled.')))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort)
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        killTree(child)
        finish(() => reject(new SfError('timeout', `sf ${args.slice(0, 3).join(' ')} did not finish in time.`)))
      }, timeoutMs)
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
      if (!onStderr) return
      stderrLine += chunk
      const parts = stderrLine.split(/\r?\n/)
      stderrLine = parts.pop() ?? ''
      for (const part of parts) {
        const clean = stripAnsi(part).trim()
        if (clean) onStderr(clean)
      }
    })
    child.on('error', (error) => {
      finish(() => {
        if (error.code === 'ENOENT') {
          reject(
            new SfError(
              'sf_missing',
              'Salesforce CLI (sf) was not found. Install it, or set its full path in Settings → Plugins → Salesforce Deploy.'
            )
          )
        } else {
          reject(error)
        }
      })
    })
    child.on('close', (code) => {
      finish(() => {
        if (isWindows && code !== 0 && !stdout.trim() && /not recognized as an internal or external command/i.test(stderr)) {
          reject(
            new SfError(
              'sf_missing',
              'Salesforce CLI (sf) was not found. Install it, or set its full path in Settings → Plugins → Salesforce Deploy.'
            )
          )
          return
        }
        resolve({ code, envelope: parseEnvelope(stdout), stdout, stderr })
      })
    })
  })
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  if (isWindows && child.pid) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {})
  } else {
    child.kill('SIGTERM')
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 3000).unref()
  }
}

export function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}

/**
 * Runs `sf` and returns `envelope.result`, or throws an SfError with the CLI's message.
 */
export async function sfResult(options) {
  const { code, envelope, stderr } = await runSf(options)
  if (envelope && envelope.status === 0) {
    return envelope.result
  }
  throw new SfError(envelope?.name ?? 'sf_failed', cliMessage(envelope, stderr, code), envelope?.result)
}

/** Human-readable message from a failed envelope. */
export function cliMessage(envelope, stderr, code) {
  const message = envelope?.message ?? envelope?.result?.message
  if (message) {
    const actions = Array.isArray(envelope?.actions) && envelope.actions.length ? `\n${envelope.actions.join('\n')}` : ''
    return stripAnsi(message) + actions
  }
  const tail = stripAnsi(stderr ?? '').trim().split(/\r?\n/).slice(-3).join('\n')
  return tail || `sf exited with code ${code}.`
}

/** Resolves the `sf` executable from the setting, or `sf` on the (extended) PATH. */
export function resolveSfPath(setting) {
  const value = typeof setting === 'string' ? setting.trim() : ''
  if (!value) return 'sf'
  if (!path.isAbsolute(value) && value !== 'sf') {
    throw new SfError('invalid_setting', 'The sf path setting must be an absolute path to the sf executable.')
  }
  if (path.isAbsolute(value) && !fs.existsSync(value)) {
    throw new SfError('sf_missing', `The sf path setting points to ${value}, which does not exist.`)
  }
  return value
}

// ----- Orgs ---------------------------------------------------------------------------------

/**
 * Org kind from the flags `sf org list auth` gives.
 * @returns {'scratch' | 'sandbox' | 'devhub' | 'production'}
 */
function orgKind(auth) {
  if (auth.isScratchOrg) return 'scratch'
  if (auth.isSandbox) return 'sandbox'
  if (auth.isDevHub) return 'devhub'
  return 'production'
}

/**
 * Merges the fast local list (`sf org list auth`) with the default org from config.
 * @param {any[]} auths result of `sf org list auth`
 * @param {string | undefined} defaultValue alias or username of `target-org`
 */
export function normalizeAuths(auths, defaultValue) {
  const seen = new Set()
  const orgs = []
  for (const auth of Array.isArray(auths) ? auths : []) {
    if (!auth?.username || seen.has(auth.username)) continue
    seen.add(auth.username)
    const aliases = String(auth.alias ?? '')
      .split(',')
      .map((alias) => alias.trim())
      .filter(Boolean)
    orgs.push({
      username: auth.username,
      alias: aliases[0] ?? null,
      aliases,
      orgId: auth.orgId ?? null,
      instanceUrl: auth.instanceUrl ?? null,
      kind: orgKind(auth),
      isDevHub: Boolean(auth.isDevHub),
      // The CLI reports `isExpired: 'unknown'` for every org that is not a scratch org.
      expired: auth.isExpired === true,
      error: auth.error ? String(auth.error) : null,
      isDefault: Boolean(defaultValue) && (auth.username === defaultValue || aliases.includes(defaultValue))
    })
  }
  orgs.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
    return (a.alias ?? a.username).localeCompare(b.alias ?? b.username)
  })
  return orgs
}

/**
 * Status by username from `sf org list --all`, which checks every connection (slow).
 * @returns {Record<string, { connected: string | null; scratchStatus: string | null; expirationDate: string | null }>}
 */
export function normalizeOrgStatus(result) {
  const map = {}
  const groups = ['nonScratchOrgs', 'devHubs', 'sandboxes', 'other', 'scratchOrgs']
  for (const group of groups) {
    for (const org of Array.isArray(result?.[group]) ? result[group] : []) {
      if (!org?.username) continue
      const previous = map[org.username] ?? {}
      map[org.username] = {
        connected: org.connectedStatus ?? previous.connected ?? null,
        scratchStatus: org.status ?? previous.scratchStatus ?? null,
        expirationDate: org.expirationDate ?? previous.expirationDate ?? null
      }
    }
  }
  return map
}

/** Reads `target-org` as the CLI resolves it in `cwd` (project config first, then global). */
export function defaultOrgFromConfig(result) {
  const entry = Array.isArray(result) ? result.find((item) => item?.name === 'target-org' || item?.key === 'target-org') : null
  return typeof entry?.value === 'string' && entry.value ? entry.value : undefined
}

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
const USERNAME_PATTERN = /^[^\s"%^&|<>!]{3,200}$/

export function checkAlias(alias) {
  if (alias === undefined || alias === null || alias === '') return null
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) {
    throw new SfError('invalid_params', 'An alias may use letters, digits, ".", "_" and "-" only.')
  }
  return alias
}

export function checkUsername(username) {
  if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
    throw new SfError('invalid_params', 'Invalid org username.')
  }
  return username
}

/** Login URL for the org type picked in the panel. */
export function loginUrl(type, customUrl) {
  if (type === 'production') return 'https://login.salesforce.com'
  if (type === 'sandbox') return 'https://test.salesforce.com'
  if (type === 'custom') {
    let url
    try {
      url = new URL(String(customUrl ?? '').trim())
    } catch {
      throw new SfError('invalid_params', 'Enter a valid https:// URL, such as https://mycompany.my.salesforce.com.')
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new SfError('invalid_params', 'The login URL must start with https://.')
    }
    return url.origin
  }
  throw new SfError('invalid_params', 'Unknown org type.')
}

// ----- Deploy results -----------------------------------------------------------------------

/**
 * Compact deploy (or destructive deploy) result for the panel.
 * @param {any} result `result` of `sf project deploy start --json`
 */
export function summarizeDeploy(result) {
  const files = Array.isArray(result?.files) ? result.files : []
  const failures = []
  const successes = []
  for (const file of files) {
    const item = {
      fullName: file.fullName ?? null,
      type: file.type ?? null,
      state: file.state ?? null,
      filePath: file.filePath ?? null,
      error: file.error ? stripAnsi(String(file.error)) : null,
      line: file.lineNumber ?? null,
      column: file.columnNumber ?? null
    }
    if (item.state === 'Failed' || item.error) failures.push(item)
    else successes.push(item)
  }
  // Component failures that never matched a local file (for example a missing dependency).
  const reported = new Set(failures.map((f) => `${f.type}:${f.fullName}`))
  for (const failure of toArray(result?.details?.componentFailures)) {
    const key = `${failure.componentType}:${failure.fullName}`
    if (reported.has(key)) continue
    reported.add(key)
    failures.push({
      fullName: failure.fullName ?? null,
      type: failure.componentType ?? null,
      state: 'Failed',
      filePath: failure.fileName ?? null,
      error: failure.problem ? stripAnsi(String(failure.problem)) : null,
      line: failure.lineNumber ?? null,
      column: failure.columnNumber ?? null
    })
  }
  const tests = result?.details?.runTestResult
  const testFailures = toArray(tests?.failures).map((failure) => ({
    name: [failure.name, failure.methodName].filter(Boolean).join('.'),
    message: failure.message ?? null,
    stackTrace: failure.stackTrace ?? null
  }))
  return {
    id: result?.id ?? null,
    status: result?.status ?? null,
    success: result?.success === true || result?.status === 'Succeeded',
    componentsDeployed: result?.numberComponentsDeployed ?? successes.length,
    componentErrors: result?.numberComponentErrors ?? failures.length,
    failures: failures.slice(0, 500),
    successes: successes.slice(0, 500),
    successCount: successes.length,
    testFailures: testFailures.slice(0, 100),
    errorMessage: result?.errorMessage ? stripAnsi(String(result.errorMessage)) : null
  }
}

function toArray(value) {
  if (Array.isArray(value)) return value
  return value ? [value] : []
}

/** Empty `package.xml` that goes with a destructive changes manifest. */
export function emptyPackageXml(version) {
  const v = /^\d+\.\d+$/.test(String(version ?? '')) ? `\n    <version>${version}</version>` : ''
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Package xmlns="http://soap.sforce.com/2006/04/metadata">${v}\n</Package>\n`
}

/** API version written in a generated manifest. */
export function manifestVersion(xml) {
  const match = /<version>\s*([\d.]+)\s*<\/version>/.exec(String(xml ?? ''))
  return match ? match[1] : null
}

/** Members listed in a generated manifest, for the confirmation summary. */
export function manifestMembers(xml) {
  const members = []
  const typeRe = /<types>([\s\S]*?)<\/types>/g
  let match
  while ((match = typeRe.exec(String(xml ?? '')))) {
    const name = /<name>\s*([^<]+?)\s*<\/name>/.exec(match[1])?.[1] ?? '?'
    const memberRe = /<members>\s*([^<]+?)\s*<\/members>/g
    let member
    while ((member = memberRe.exec(match[1]))) {
      members.push({ type: name, fullName: member[1] })
    }
  }
  return members
}
