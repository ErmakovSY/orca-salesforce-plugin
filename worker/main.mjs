// Worker for the Salesforce panel. The panel frame has no file system and no network, so it asks
// this worker (a normal Node process) to run the Salesforce CLI and Git for it.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  SfError,
  checkAlias,
  checkUsername,
  cliMessage,
  defaultOrgFromConfig,
  emptyPackageXml,
  loginUrl,
  manifestMembers,
  manifestVersion,
  normalizeAuths,
  normalizeOrgStatus,
  resolveSfPath,
  runSf,
  sfResult,
  summarizeDeploy
} from './sf.mjs'
import { changedFiles, exists, findProjectRoot, listDir, readProject, safeRelative } from './project.mjs'

const MAX_PATHS = 2000
const JOB_LOG_LINES = 200

/** The single running or last finished job. The CLI shares state on disk, so one at a time. */
let job = null
let jobSeq = 0
let workspaceCache = { at: 0, list: [] }

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default function activate(orca) {
  const handle = (name, run) => orca.panels.handle(name, (input, context) => answer(() => run(input ?? {}, context)))

  handle('sfd.context', async () => {
    const project = await currentProject(orca)
    return project
      ? { project: { root: project.root, name: project.name, packageDirs: project.packageDirs, workspaceName: project.workspaceName } }
      : { project: null }
  })

  handle('sfd.orgs', async () => {
    const project = await currentProject(orca)
    const { orgs } = await loadOrgs(await sfPathSetting(orca), project?.root ?? os.homedir())
    return { orgs }
  })

  // Checks every connection; can take a while with many orgs.
  handle('sfd.orgStatus', async () => {
    const project = await currentProject(orca)
    const sfPath = await sfPathSetting(orca)
    const result = await sfResult({ sfPath, args: ['org', 'list', '--all'], cwd: project?.root ?? os.homedir(), timeoutMs: 110_000 })
    return { status: normalizeOrgStatus(result) }
  })

  handle('sfd.setDefault', async ({ username, alias }) => {
    const project = await requireProject(orca)
    const target = alias ? checkAlias(alias) : checkUsername(username)
    await sfResult({ sfPath: await sfPathSetting(orca), args: ['config', 'set', `target-org=${target}`], cwd: project.root, timeoutMs: 60_000 })
    return { ok: true }
  })

  handle('sfd.forget', async ({ username }) => {
    const user = checkUsername(username)
    assertIdle()
    const project = await currentProject(orca)
    await sfResult({
      sfPath: await sfPathSetting(orca),
      args: ['org', 'logout', '--target-org', user, '--no-prompt'],
      cwd: project?.root ?? os.homedir(),
      timeoutMs: 60_000
    })
    return { ok: true }
  })

  handle('sfd.openOrg', async ({ username }) => {
    const user = checkUsername(username)
    const project = await currentProject(orca)
    await sfResult({
      sfPath: await sfPathSetting(orca),
      args: ['org', 'open', '--target-org', user],
      cwd: project?.root ?? os.homedir(),
      timeoutMs: 60_000
    })
    return { ok: true }
  })

  handle('sfd.list', async ({ dir }) => {
    const project = await requireProject(orca)
    const rel = safeRelative(dir, project.packageDirs)
    return { entries: await listDir(project.root, rel) }
  })

  handle('sfd.changed', async () => {
    const project = await requireProject(orca)
    return changedFiles(project.root, project.packageDirs)
  })

  handle('sfd.job', async () => ({ job: publicJob() }))

  handle('sfd.cancel', async () => {
    if (job?.state === 'running') job.controller.abort()
    return { job: publicJob() }
  })

  handle('sfd.login', async ({ alias, type, customUrl, setDefault }) => {
    const checkedAlias = checkAlias(alias)
    const url = loginUrl(type, customUrl)
    const project = await currentProject(orca)
    const sfPath = await sfPathSetting(orca)
    const args = ['org', 'login', 'web', '--instance-url', url]
    if (checkedAlias) args.push('--alias', checkedAlias)
    return startJob(orca, { kind: 'login', title: `Authorize ${checkedAlias ?? url}` }, async (current) => {
      current.log.push('Opening the Salesforce login page in your browser…')
      const result = await runJobSf(current, { sfPath, args, cwd: project?.root ?? os.homedir() })
      const username = result?.username
      if (setDefault && username && project) {
        await sfResult({
          sfPath,
          args: ['config', 'set', `target-org=${checkedAlias ?? username}`],
          cwd: project.root,
          timeoutMs: 60_000
        })
      }
      return { message: `Authorized ${username ?? 'the org'}.`, username: username ?? null }
    })
  })

  handle('sfd.deploy', async ({ paths, org, orgId, ignoreConflicts }) => {
    const project = await requireProject(orca)
    const rels = await checkPaths(project, paths)
    const sfPath = await sfPathSetting(orca)
    const verified = await verifyTarget(sfPath, project, org, orgId)
    const target = verified.username
    const args = ['project', 'deploy', 'start', '--target-org', target, '--wait', '60']
    for (const rel of rels) args.push('--source-dir', rel)
    if (ignoreConflicts) args.push('--ignore-conflicts')
    return startJob(orca, { kind: 'deploy', title: `Deploy ${describe(rels)} to ${orgLabel(verified)}`, paths: rels, target: verified }, async (current) => {
      const { envelope, stderr, code } = await runSf({
        sfPath,
        args,
        cwd: project.root,
        signal: current.controller.signal,
        onStderr: (line) => pushLog(current, line)
      })
      const deploy = envelope?.result && typeof envelope.result === 'object' && 'files' in envelope.result ? summarizeDeploy(envelope.result) : null
      if (envelope?.status === 0 && deploy) {
        return { message: `Deployed ${deploy.successCount} component file(s) to ${orgLabel(verified)} (${verified.username}).`, deploy }
      }
      throw new SfError(envelope?.name ?? 'deploy_failed', cliMessage(envelope, stderr, code), deploy ? { deploy } : undefined)
    })
  })

  // Deletes the selected components from the org only; local files stay. Uses a destructive
  // changes manifest generated from the selected paths.
  handle('sfd.deleteFromOrg', async ({ paths, org, orgId }) => {
    const project = await requireProject(orca)
    const rels = await checkPaths(project, paths)
    const sfPath = await sfPathSetting(orca)
    const verified = await verifyTarget(sfPath, project, org, orgId)
    const target = verified.username
    return startJob(orca, { kind: 'delete', title: `Delete ${describe(rels)} from ${orgLabel(verified)}`, paths: rels, target: verified }, async (current) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-sf-delete-'))
      try {
        const generateArgs = ['project', 'generate', 'manifest', '--type', 'post', '--output-dir', dir]
        for (const rel of rels) generateArgs.push('--source-dir', rel)
        pushLog(current, 'Building the list of components to delete…')
        await runJobSf(current, { sfPath, args: generateArgs, cwd: project.root })
        const destructivePath = path.join(dir, 'destructiveChangesPost.xml')
        const xml = await fs.readFile(destructivePath, 'utf8')
        const members = manifestMembers(xml)
        if (members.length === 0) {
          throw new SfError('nothing_to_delete', 'The selection has no metadata components to delete.')
        }
        pushLog(current, `Deleting ${members.length} component(s): ${members.slice(0, 20).map((m) => `${m.type}:${m.fullName}`).join(', ')}${members.length > 20 ? '…' : ''}`)
        const packagePath = path.join(dir, 'package.xml')
        await fs.writeFile(packagePath, emptyPackageXml(manifestVersion(xml) ?? project.apiVersion))
        const { envelope, stderr, code } = await runSf({
          sfPath,
          args: ['project', 'deploy', 'start', '--target-org', target, '--wait', '60', '--manifest', packagePath, '--post-destructive-changes', destructivePath],
          cwd: project.root,
          signal: current.controller.signal,
          onStderr: (line) => pushLog(current, line)
        })
        const deploy = envelope?.result && typeof envelope.result === 'object' && 'files' in envelope.result ? summarizeDeploy(envelope.result) : null
        if (envelope?.status === 0) {
          return { message: `Deleted ${members.length} component(s) from ${orgLabel(verified)} (${verified.username}).`, deploy, deleted: members }
        }
        throw new SfError(envelope?.name ?? 'delete_failed', cliMessage(envelope, stderr, code), deploy ? { deploy } : undefined)
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    })
  })

  handle('sfd.openFile', async ({ path: rel }) => {
    const project = await requireProject(orca)
    const checked = safeRelative(rel, project.packageDirs)
    if (!project.workspaceId) throw new SfError('no_workspace', 'No focused workspace.')
    const abs = path.join(project.root, ...checked.split('/'))
    const fromWorkspace = path.relative(project.workspacePath, abs).split(path.sep).join('/')
    try {
      await orca.host.call('editor.open', { workspaceId: project.workspaceId, path: fromWorkspace })
    } catch {
      await orca.host.call('editor.open', { workspaceId: project.workspaceId, path: abs })
    }
    return { ok: true }
  })
}

export async function deactivate() {
  if (job?.state === 'running') job.controller.abort()
}

// ----- Jobs ---------------------------------------------------------------------------------

function assertIdle() {
  if (job?.state === 'running') {
    throw new SfError('busy', `Wait for "${job.title}" to finish, or cancel it.`)
  }
}

function startJob(orca, meta, run) {
  assertIdle()
  const current = {
    id: `job-${Date.now()}-${++jobSeq}`,
    ...meta,
    state: 'running',
    startedAt: Date.now(),
    endedAt: null,
    log: [],
    result: null,
    error: null,
    controller: new AbortController()
  }
  job = current
  const post = throttle(() => orca.panels.post('sfd.job', { job: publicJob(current) }), 400)
  current.notify = post
  post()
  run(current).then(
    (result) => {
      current.state = 'succeeded'
      current.result = result
    },
    (error) => {
      current.state = error?.kind === 'cancelled' ? 'cancelled' : 'failed'
      current.error = { kind: error?.kind ?? 'failed', message: String(error?.message ?? error) }
      if (error?.data && typeof error.data === 'object') current.result = error.data
    }
  ).finally(() => {
    current.endedAt = Date.now()
    post.flush()
    if (current.kind !== 'login' || current.state !== 'cancelled') {
      const body = current.state === 'succeeded' ? current.result?.message : current.error?.message
      orca.host
        .call('notifications.show', { title: `${current.title}: ${current.state}`, body: String(body ?? '').slice(0, 300) })
        .catch(() => {})
    }
  })
  return { job: publicJob(current) }
}

async function runJobSf(current, options) {
  const { envelope, stderr, code } = await runSf({
    ...options,
    signal: current.controller.signal,
    onStderr: (line) => pushLog(current, line)
  })
  if (envelope?.status === 0) return envelope.result
  throw new SfError(envelope?.name ?? 'sf_failed', cliMessage(envelope, stderr, code), envelope?.result)
}

function pushLog(current, line) {
  current.log.push(line)
  if (current.log.length > JOB_LOG_LINES) current.log.splice(0, current.log.length - JOB_LOG_LINES)
  current.notify?.()
}

function publicJob(current = job) {
  if (!current) return null
  const { controller, notify, ...rest } = current
  return { ...rest, log: rest.log.slice(-60) }
}

function throttle(fn, ms) {
  let timer = null
  let pending = false
  const wrapped = () => {
    if (timer) {
      pending = true
      return
    }
    fn()
    timer = setTimeout(() => {
      timer = null
      if (pending) {
        pending = false
        wrapped()
      }
    }, ms)
  }
  wrapped.flush = () => {
    clearTimeout(timer)
    timer = null
    pending = false
    fn()
  }
  return wrapped
}

function describe(rels) {
  if (rels.length === 1) return rels[0].split('/').pop()
  return `${rels.length} items`
}

// ----- Target org checks --------------------------------------------------------------------

/** Authorized orgs and the project's default org, read fresh from the CLI. */
async function loadOrgs(sfPath, cwd) {
  const [auths, config] = await Promise.all([
    sfResult({ sfPath, args: ['org', 'list', 'auth'], cwd, timeoutMs: 60_000 }),
    sfResult({ sfPath, args: ['config', 'get', 'target-org'], cwd, timeoutMs: 60_000 }).catch(() => [])
  ])
  const defaultValue = defaultOrgFromConfig(config)
  return { orgs: normalizeAuths(auths, defaultValue), defaultValue }
}

/**
 * Makes sure a deploy or delete goes to the org the panel shows as the target, and nowhere else.
 * Right before the command runs it reads the CLI's org list and the project's `target-org` again
 * and refuses unless all of these hold:
 *
 * - the panel named an org by username and org id;
 * - that username is authorized, and its org id is the one the panel showed;
 * - the project's default org (`target-org`, alias or username) resolves to exactly that org;
 * - the org is not an expired scratch org and has no auth error.
 *
 * The command then gets `--target-org <username>`: a username names one org, unlike an alias,
 * which could be reassigned between the check and the run.
 */
export async function verifyTarget(sfPath, project, username, orgId) {
  const user = checkUsername(username)
  if (typeof orgId !== 'string' || !/^00D[A-Za-z0-9]{12,15}$/.test(orgId)) {
    throw new SfError('target_unverified', 'The panel did not say which org (org id) to use. Refresh the org list and try again.')
  }
  const { orgs, defaultValue } = await loadOrgs(sfPath, project.root)
  const org = orgs.find((item) => item.username === user)
  if (!org) {
    throw new SfError('target_changed', `${user} is no longer authorized. Refresh the org list.`)
  }
  if (!org.orgId || org.orgId.slice(0, 15) !== orgId.slice(0, 15)) {
    throw new SfError('target_changed', `${user} now belongs to another org (${org.orgId ?? 'unknown id'}, expected ${orgId}). Refresh the org list.`)
  }
  if (!defaultValue) {
    throw new SfError('target_changed', 'This project has no default org any more. Pick the target org in the list.')
  }
  const resolved = orgs.filter((item) => item.username === defaultValue || item.aliases.includes(defaultValue))
  if (resolved.length !== 1 || resolved[0].username !== user) {
    const now = resolved.length === 1 ? orgLabel(resolved[0]) : defaultValue
    throw new SfError(
      'target_changed',
      `The project's default org changed to ${now} (for example from a terminal). Nothing was deployed. Check the target org in the list and try again.`
    )
  }
  if (org.expired) {
    throw new SfError('target_unusable', `${orgLabel(org)} is an expired scratch org.`)
  }
  if (org.error) {
    throw new SfError('target_unusable', `${orgLabel(org)} has a login problem: ${org.error}`)
  }
  return { username: org.username, alias: org.alias, orgId: org.orgId, instanceUrl: org.instanceUrl, kind: org.kind }
}

function orgLabel(org) {
  return org.alias ?? org.username
}

// ----- Project and settings -----------------------------------------------------------------

async function sfPathSetting(orca) {
  const reply = await orca.host.call('settings.get', {}).catch(() => null)
  return resolveSfPath(reply?.settings?.sfPath)
}

async function checkPaths(project, paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new SfError('invalid_params', 'Select at least one file or folder.')
  }
  if (paths.length > MAX_PATHS) {
    throw new SfError('invalid_params', `Too many items (${paths.length}). Select folders instead of single files.`)
  }
  const rels = [...new Set(paths.map((p) => safeRelative(p, project.packageDirs)))]
  // Drop items already covered by a selected folder.
  const sorted = rels.sort()
  const result = []
  for (const rel of sorted) {
    if (result.some((dir) => rel.startsWith(`${dir}/`))) continue
    result.push(rel)
  }
  for (const rel of result) {
    if (!(await exists(project.root, rel))) {
      throw new SfError('missing_file', `${rel} does not exist locally, so it cannot be deployed.`)
    }
  }
  return result
}

async function requireProject(orca) {
  const project = await currentProject(orca)
  if (!project) {
    throw new SfError('no_project', 'The focused workspace has no sfdx-project.json.')
  }
  return project
}

/** Salesforce project of the focused Orca workspace, if it has one on this machine. */
async function currentProject(orca) {
  const context = await orca.host.call('workspace.readContext', {}).catch(() => null)
  if (!context?.workspaceId) return null
  if (Date.now() - workspaceCache.at > 10_000 || !workspaceCache.list.some((row) => row.id === context.workspaceId)) {
    const listed = await orca.host.call('workspace.list', {}).catch(() => ({ workspaces: [] }))
    workspaceCache = { at: Date.now(), list: listed.workspaces ?? [] }
  }
  const row = workspaceCache.list.find((item) => item.id === context.workspaceId)
  if (!row || !isLocalWorkspace(row)) return null
  const root = await findProjectRoot(row.path)
  if (!root) return null
  const info = await readProject(root)
  if (info.packageDirs.length === 0) return null
  return { root, workspaceId: row.id, workspacePath: row.path, workspaceName: context.displayName ?? row.name, ...info }
}

function isLocalWorkspace(row) {
  if (row.hostId && row.hostId !== 'local') return false
  const p = String(row.path ?? '').toLowerCase()
  return Boolean(p) && !p.startsWith('\\\\wsl.localhost\\') && !p.startsWith('\\\\wsl$\\') && !p.startsWith('//wsl.localhost/')
}

async function answer(run) {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    const kind = error instanceof SfError ? error.kind : 'failed'
    return { ok: false, error: { kind, message: String(error?.message ?? error) } }
  }
}
