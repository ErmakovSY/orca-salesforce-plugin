// Salesforce panel: authorized orgs at the top, the project's package folders as a tree with
// checkboxes, and deploy / delete actions for the checked items. All CLI and Git work happens in
// the worker (worker/main.mjs); this page only draws and sends requests.

import {
  buildChangedTree,
  changedModeState,
  folderModeState,
  parentOf,
  pruneChanged,
  toggleChangedMode,
  toggleFolderMode
} from './selection.js'

const $ = (id) => document.getElementById(id)

const ui = {
  orgList: $('org-list'),
  orgAdd: $('org-add'),
  orgRefresh: $('org-refresh'),
  loginForm: $('login-form'),
  loginType: $('login-type'),
  loginUrlField: $('login-url-field'),
  loginUrl: $('login-url'),
  loginAlias: $('login-alias'),
  loginDefault: $('login-default'),
  loginCancel: $('login-cancel'),
  loginError: $('login-error'),
  modeAll: $('mode-all'),
  modeChanged: $('mode-changed'),
  changedCount: $('changed-count'),
  selectChanged: $('select-changed'),
  clearSelection: $('clear-selection'),
  collapseAll: $('collapse-all'),
  treeRefresh: $('tree-refresh'),
  tree: $('tree'),
  job: $('job'),
  confirm: $('confirm'),
  target: $('target'),
  targetOrg: $('target-org'),
  targetKind: $('target-kind'),
  targetSub: $('target-sub'),
  deploy: $('deploy'),
  del: $('delete'),
  ignoreConflicts: $('ignore-conflicts')
}

const state = {
  project: null,
  orgs: null,
  orgsError: null,
  orgStatus: null,
  statusLoading: false,
  forgetting: null, // username waiting for confirmation
  mode: 'all',
  listings: new Map(), // dir -> entries
  loadingDirs: new Set(),
  expanded: new Set(),
  selectedAll: new Set(),
  selectedChanged: new Set(),
  changed: [], // { path, status }
  changedMap: new Map(),
  changedDirs: new Set(),
  gitAvailable: true,
  treeError: null,
  job: null,
  confirming: null, // 'delete'
  settingDefault: false,
  orgsLoadedAt: 0
}

// ----- Requests -----------------------------------------------------------------------------

async function request(name, input = {}, timeoutMs = 60000) {
  const reply = await orca.plugin.request(name, input, { timeoutMs })
  if (!reply?.ok) {
    const error = new Error(reply?.error?.message ?? 'Request failed')
    error.kind = reply?.error?.kind
    throw error
  }
  return reply.value
}

// ----- Persistence --------------------------------------------------------------------------

function storageKey() {
  return state.project ? `sfd:${state.project.root}` : null
}

function saveState() {
  const key = storageKey()
  if (!key) return
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        mode: state.mode,
        all: [...state.selectedAll],
        changed: [...state.selectedChanged],
        expanded: [...state.expanded].slice(0, 500)
      })
    )
  } catch {
    // Storage full or unavailable; selection is just not remembered.
  }
}

function loadState() {
  const key = storageKey()
  state.selectedAll = new Set()
  state.selectedChanged = new Set()
  state.expanded = new Set()
  state.mode = 'all'
  if (!key) return
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (saved) {
      state.mode = saved.mode === 'changed' ? 'changed' : 'all'
      state.selectedAll = new Set(Array.isArray(saved.all) ? saved.all : [])
      state.selectedChanged = new Set(Array.isArray(saved.changed) ? saved.changed : [])
      state.expanded = new Set(Array.isArray(saved.expanded) ? saved.expanded : [])
    }
  } catch {
    // Ignore a broken entry.
  }
  // Drop anything outside the current package directories.
  const inside = (p) => state.project.packageDirs.some((dir) => p === dir || p.startsWith(`${dir}/`))
  state.selectedAll = new Set([...state.selectedAll].filter(inside))
  state.selectedChanged = new Set([...state.selectedChanged].filter(inside))
}

// ----- Orgs ---------------------------------------------------------------------------------

async function loadOrgs({ withStatus = true } = {}) {
  state.orgsError = null
  renderOrgs()
  try {
    const { orgs } = await request('sfd.orgs')
    state.orgs = orgs
    state.orgsLoadedAt = Date.now()
  } catch (error) {
    state.orgs = null
    state.orgsError = error.message
  }
  renderOrgs()
  renderFooter()
  if (withStatus && state.orgs?.length) loadOrgStatus()
}

async function loadOrgStatus() {
  if (state.statusLoading) return
  state.statusLoading = true
  renderOrgs()
  try {
    const { status } = await request('sfd.orgStatus', {}, 115000)
    state.orgStatus = status
  } catch {
    // Keep the list without connection status.
  } finally {
    state.statusLoading = false
    renderOrgs()
  }
}

/** @returns {{ level: 'ok' | 'bad' | 'warn' | 'checking' | 'unknown'; text: string }} */
function orgHealth(org) {
  const status = state.orgStatus?.[org.username]
  const scratch = status?.scratchStatus
  if (org.expired || scratch === 'Expired' || scratch === 'Deleted') {
    return { level: 'bad', text: scratch === 'Deleted' ? 'Deleted' : 'Expired' }
  }
  if (org.error) return { level: 'bad', text: org.error }
  if (!status?.connected && scratch === 'Active') return { level: 'ok', text: 'Active' }
  if (status?.connected) {
    if (status.connected === 'Connected' || status.connected === 'Active') return { level: 'ok', text: 'Connected' }
    return { level: 'warn', text: status.connected }
  }
  if (state.statusLoading) return { level: 'checking', text: 'Checking…' }
  return { level: 'unknown', text: 'Status unknown' }
}

const KIND_LABEL = { scratch: 'Scratch', sandbox: 'Sandbox', devhub: 'Dev Hub', production: 'Production' }

/** Dev Hubs are production orgs, so they get the production color. */
function kindClass(kind) {
  return kind === 'devhub' ? 'production' : kind
}

function isProduction(org) {
  return org.kind === 'production' || org.kind === 'devhub'
}

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function renderOrgs() {
  const list = ui.orgList
  list.replaceChildren()
  if (state.orgsError) {
    const el = div('placeholder error-text', state.orgsError)
    list.append(el)
    return
  }
  if (!state.orgs) {
    list.append(div('placeholder', 'Loading orgs…'))
    return
  }
  if (state.orgs.length === 0) {
    list.append(div('placeholder', 'No authorized orgs. Use “+ Authorize” to log in to one.'))
    return
  }
  for (const org of state.orgs) {
    const row = div(`org${org.isDefault ? ' is-default' : ''}`)
    row.setAttribute('role', 'listitem')
    const health = orgHealth(org)
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'target-org'
    radio.className = 'org-radio'
    radio.checked = org.isDefault
    radio.disabled = state.settingDefault || state.job?.state === 'running'
    radio.title = org.isDefault ? 'Deploys go to this org' : 'Deploy to this org'
    radio.addEventListener('change', () => setDefault(org))
    row.append(radio)
    if (!org.isDefault && !radio.disabled) {
      row.addEventListener('dblclick', () => setDefault(org))
    }
    const dot = div(`dot ${health.level}`)
    dot.title = health.text
    row.append(dot)

    const main = div('org-main')
    const name = div('org-name', org.alias ?? org.username)
    name.title = [org.username, org.instanceUrl, org.orgId].filter(Boolean).join('\n')
    main.append(name)
    const sub = div('org-sub')
    const parts = []
    if (org.alias) parts.push(org.username)
    const expiration = state.orgStatus?.[org.username]?.expirationDate
    if (expiration) parts.push(`${health.level === 'bad' ? 'expired' : 'expires'} ${expiration}`)
    if (health.level === 'bad' || health.level === 'warn') {
      // The problem goes first so it stays visible in a narrow sidebar.
      const span = document.createElement('span')
      span.className = 'bad'
      span.textContent = expiration && health.level === 'bad' && !org.error ? `Expired ${expiration}` : health.text
      sub.append(span)
      const rest = parts.filter((part) => !part.startsWith('expired'))
      if (rest.length) sub.append(document.createTextNode(` · ${rest.join(' · ')}`))
    } else {
      sub.textContent = parts.join(' · ')
    }
    main.append(sub)
    row.append(main)

    if (state.forgetting === org.username) {
      const confirm = div('org-confirm')
      confirm.append(document.createTextNode('Forget?'))
      confirm.append(
        button('Yes', 'btn btn-small btn-danger solid', () => forgetOrg(org)),
        button('No', 'btn btn-small', () => {
          state.forgetting = null
          renderOrgs()
        })
      )
      row.append(confirm)
      list.append(row)
      continue
    }

    row.append(div(`badge kind-${kindClass(org.kind)}`, KIND_LABEL[org.kind] ?? org.kind))
    if (org.isDefault) row.append(div('badge default', 'TARGET'))
    const open = button('↗', 'icon-btn', () => openOrg(org))
    open.title = 'Open the org in the browser'
    open.disabled = health.level === 'bad'
    row.append(open)
    const forget = button('🗑', 'icon-btn', () => {
      state.forgetting = org.username
      renderOrgs()
    })
    forget.title = 'Forget this org (log out and remove its saved login)'
    row.append(forget)
    list.append(row)
  }
}

async function setDefault(org) {
  if (state.settingDefault) return
  state.settingDefault = true
  renderOrgs()
  renderFooter()
  try {
    await request('sfd.setDefault', { username: org.username, alias: org.alias ?? undefined })
  } catch (error) {
    showError(`Could not set the target org: ${error.message}`)
  } finally {
    state.settingDefault = false
  }
  // Show what the CLI now reports, not what we asked for.
  await loadOrgs({ withStatus: false })
}

async function forgetOrg(org) {
  state.forgetting = null
  try {
    await request('sfd.forget', { username: org.username })
    state.orgs = state.orgs.filter((item) => item.username !== org.username)
    renderOrgs()
    renderFooter()
  } catch (error) {
    showError(`Could not forget ${org.alias ?? org.username}: ${error.message}`)
    renderOrgs()
  }
}

async function openOrg(org) {
  try {
    await request('sfd.openOrg', { username: org.username })
  } catch (error) {
    showError(`Could not open ${org.alias ?? org.username}: ${error.message}`)
  }
}

function defaultOrg() {
  return state.orgs?.find((org) => org.isDefault) ?? null
}

// ----- Login --------------------------------------------------------------------------------

function showLoginForm(show) {
  ui.loginForm.hidden = !show
  ui.loginError.hidden = true
  if (show) {
    ui.loginDefault.checked = !defaultOrg()
    ui.loginAlias.focus()
  }
}

async function submitLogin(event) {
  event.preventDefault()
  ui.loginError.hidden = true
  try {
    const reply = await request('sfd.login', {
      alias: ui.loginAlias.value.trim() || undefined,
      type: ui.loginType.value,
      customUrl: ui.loginUrl.value.trim() || undefined,
      setDefault: ui.loginDefault.checked
    })
    setJob(reply.job)
    showLoginForm(false)
    ui.loginAlias.value = ''
  } catch (error) {
    ui.loginError.textContent = error.message
    ui.loginError.hidden = false
  }
}

// ----- Project and tree ---------------------------------------------------------------------

async function loadContext() {
  try {
    const { project } = await request('sfd.context')
    const changed = state.project?.root !== project?.root
    state.project = project
    if (changed) {
      state.listings.clear()
      state.changed = []
      state.changedMap = new Map()
      state.changedDirs = new Set()
      loadState()
      if (project) {
        await Promise.all([...project.packageDirs.map((dir) => loadDir(dir, false)), loadChanged(false)])
        // Reload folders that were expanded last time.
        const expanded = [...state.expanded].sort((a, b) => a.split('/').length - b.split('/').length)
        for (const dir of expanded) {
          if (state.listings.has(parentOf(dir)) || project.packageDirs.includes(dir)) await loadDir(dir, false)
        }
      }
      state.treeError = null
      renderAll()
    }
  } catch (error) {
    state.treeError = error.message
    renderTree()
  }
}

async function loadDir(dir, render = true) {
  if (state.loadingDirs.has(dir)) return
  state.loadingDirs.add(dir)
  if (render) renderTree()
  try {
    const { entries } = await request('sfd.list', { dir })
    state.listings.set(dir, entries)
  } catch (error) {
    state.listings.set(dir, [])
    if (render) showError(error.message)
  } finally {
    state.loadingDirs.delete(dir)
    if (render) renderTree()
  }
}

async function loadChanged(render = true) {
  try {
    const { git, files } = await request('sfd.changed')
    state.gitAvailable = git
    state.changed = files
  } catch {
    state.changed = []
  }
  state.changedMap = new Map(state.changed.map((file) => [file.path, file.status]))
  state.changedDirs = new Set()
  for (const file of state.changed) {
    for (let dir = parentOf(file.path); dir; dir = parentOf(dir)) state.changedDirs.add(dir)
  }
  state.selectedChanged = pruneChanged(state.selectedChanged, state.changed)
  if (render) renderAll()
}

async function refreshTree() {
  if (!state.project) {
    await loadContext()
    return
  }
  const dirs = [...state.listings.keys()]
  state.listings.clear()
  await Promise.all([...dirs.map((dir) => loadDir(dir, false)), loadChanged(false)])
  // Forget expanded folders that no longer exist.
  state.expanded = new Set([...state.expanded].filter((dir) => state.listings.has(dir)))
  renderAll()
}

function childrenOf(dir) {
  const entries = state.listings.get(dir)
  if (!entries) return undefined
  return entries.map((entry) => entry.path)
}

function renderTree() {
  const tree = ui.tree
  tree.replaceChildren()
  if (state.treeError) {
    tree.append(div('placeholder error-text', state.treeError))
    return
  }
  if (!state.project) {
    tree.append(
      div('placeholder', 'Open a workspace with a Salesforce DX project (sfdx-project.json) to deploy its files.')
    )
    return
  }
  ui.changedCount.textContent = state.changed.length ? String(state.changed.length) : ''
  ui.modeAll.setAttribute('aria-selected', String(state.mode === 'all'))
  ui.modeChanged.setAttribute('aria-selected', String(state.mode === 'changed'))
  ui.selectChanged.hidden = state.mode !== 'changed'

  if (state.mode === 'all') {
    for (const dir of state.project.packageDirs) {
      renderFolderNode(tree, { name: dir, path: dir, type: 'dir' }, 0)
    }
    return
  }
  if (!state.gitAvailable) {
    tree.append(div('placeholder', 'This project is not in a Git repository, so changed files are unknown.'))
    return
  }
  const roots = buildChangedTree(state.changed, state.project.packageDirs)
  if (roots.length === 0) {
    tree.append(div('placeholder', 'No uncommitted changes in the package folders.'))
    return
  }
  for (const node of roots) renderChangedNode(tree, node, 0)
}

function renderFolderNode(container, entry, depth) {
  const isDir = entry.type === 'dir'
  const row = div('node')
  row.style.paddingLeft = `${4 + depth * 14}px`
  row.setAttribute('role', 'treeitem')
  const status = state.changedMap.get(entry.path)
  if (status) row.classList.add(`status-${status}`)

  const expanded = isDir && state.expanded.has(entry.path)
  const twisty = div('twisty', isDir ? (expanded ? '▾' : '▸') : '')
  if (isDir) twisty.addEventListener('click', () => toggleExpand(entry.path))
  row.append(twisty)

  const box = document.createElement('input')
  box.type = 'checkbox'
  const checkState = folderModeState(state.selectedAll, entry.path)
  box.checked = checkState === 'on'
  box.indeterminate = checkState === 'mixed'
  box.addEventListener('change', () => {
    try {
      state.selectedAll = toggleFolderMode(state.selectedAll, entry.path, childrenOf)
    } catch (error) {
      showError(error.message)
    }
    saveState()
    renderTree()
    renderFooter()
  })
  row.append(box)

  row.append(div('icon', isDir ? '📁' : ''))
  const label = div('label', entry.name)
  label.title = entry.path
  row.append(label)
  if (isDir && state.changedDirs.has(entry.path)) {
    const dot = div('changed-dot')
    dot.title = 'Contains uncommitted changes'
    row.append(dot)
  }
  if (isDir) {
    row.addEventListener('dblclick', () => toggleExpand(entry.path))
  } else {
    row.addEventListener('dblclick', () => openFile(entry.path))
  }
  container.append(row)

  if (expanded) {
    const entries = state.listings.get(entry.path)
    if (!entries) {
      const loading = div('node loading', 'Loading…')
      loading.style.paddingLeft = `${4 + (depth + 1) * 14 + 20}px`
      container.append(loading)
      return
    }
    if (entries.length === 0) {
      const empty = div('node loading', 'Empty')
      empty.style.paddingLeft = `${4 + (depth + 1) * 14 + 20}px`
      container.append(empty)
    }
    for (const child of entries) renderFolderNode(container, child, depth + 1)
  }
}

function renderChangedNode(container, node, depth) {
  const isDir = node.type === 'dir'
  const row = div('node')
  row.style.paddingLeft = `${4 + depth * 14}px`
  row.setAttribute('role', 'treeitem')
  if (!isDir) row.classList.add(`status-${node.status}`)
  row.append(div('twisty', isDir ? '▾' : ''))

  const files = isDir ? node.files : node.status === 'deleted' ? [] : [node.path]
  const box = document.createElement('input')
  box.type = 'checkbox'
  const checkState = changedModeState(state.selectedChanged, files)
  box.checked = checkState === 'on'
  box.indeterminate = checkState === 'mixed'
  box.disabled = files.length === 0
  if (!isDir && node.status === 'deleted') box.title = 'Deleted locally: nothing to deploy'
  box.addEventListener('change', () => {
    state.selectedChanged = toggleChangedMode(state.selectedChanged, files)
    saveState()
    renderTree()
    renderFooter()
  })
  row.append(box)
  row.append(div('icon', isDir ? '📁' : ''))
  const label = div('label', node.label)
  label.title = node.path
  row.append(label)
  if (!isDir) {
    row.append(div('tag', STATUS_TAG[node.status] ?? ''))
    if (node.status !== 'deleted') row.addEventListener('dblclick', () => openFile(node.path))
  }
  container.append(row)
  if (isDir) for (const child of node.children) renderChangedNode(container, child, depth + 1)
}

const STATUS_TAG = { modified: 'M', added: 'A', untracked: 'U', deleted: 'D', renamed: 'R' }

async function toggleExpand(dir) {
  if (state.expanded.has(dir)) {
    state.expanded.delete(dir)
    saveState()
    renderTree()
    return
  }
  state.expanded.add(dir)
  saveState()
  renderTree()
  if (!state.listings.has(dir)) await loadDir(dir)
}

async function openFile(p) {
  try {
    await request('sfd.openFile', { path: p })
  } catch (error) {
    showError(`Could not open ${p}: ${error.message}`)
  }
}

function selectedPaths() {
  return state.mode === 'all' ? [...state.selectedAll].sort() : [...state.selectedChanged].sort()
}

// ----- Footer, deploy and delete ------------------------------------------------------------

function renderFooter() {
  const org = defaultOrg()
  const health = org ? orgHealth(org) : null
  const usable = org && health.level !== 'bad' && org.orgId
  ui.target.className = `target ${org ? `kind-${kindClass(org.kind)}` : 'none'}${usable || !org ? '' : ' unusable'}`
  if (org) {
    ui.targetOrg.textContent = org.alias ?? org.username
    ui.targetKind.textContent = KIND_LABEL[org.kind] ?? org.kind
    ui.targetKind.className = `badge kind-${kindClass(org.kind)}`
    ui.targetKind.hidden = false
    const sub = [org.alias ? org.username : null, hostOf(org.instanceUrl)].filter(Boolean).join(' · ')
    ui.targetSub.textContent = usable ? sub : `${health.text}: cannot deploy here. ${sub}`
    ui.target.title = [org.username, org.instanceUrl, org.orgId].filter(Boolean).join('\n')
  } else {
    ui.targetOrg.textContent = state.orgs ? 'No target org' : 'Loading orgs…'
    ui.targetKind.hidden = true
    ui.targetSub.textContent = state.orgs ? 'Pick the org to deploy to in the list above.' : ''
    ui.target.title = ''
  }
  const paths = state.project ? selectedPaths() : []
  const running = state.job?.state === 'running'
  const busy = running || state.settingDefault || !state.orgs
  const count = paths.length
  const noun = state.mode === 'all' ? 'item' : 'file'
  const name = org ? org.alias ?? org.username : ''
  ui.deploy.textContent = count && org ? `Deploy ${count} ${noun}${count === 1 ? '' : 's'} → ${name}` : 'Deploy'
  ui.deploy.title = org ? `Deploy to ${org.username}` : ''
  ui.deploy.disabled = !usable || count === 0 || busy
  ui.del.disabled = !usable || count === 0 || busy
  ui.orgAdd.disabled = running
}

function deploy() {
  const org = defaultOrg()
  const paths = selectedPaths()
  if (!org || paths.length === 0) return
  if (isProduction(org)) {
    confirmAction({
      text: `Deploy ${paths.length === 1 ? paths[0] : `${paths.length} checked items`} to the PRODUCTION org ${org.alias ?? org.username} (${org.username})?`,
      action: 'Deploy to production',
      run: () => runDeploy(org, paths)
    })
    return
  }
  runDeploy(org, paths)
}

async function runDeploy(org, paths) {
  try {
    const reply = await request('sfd.deploy', {
      paths,
      org: org.username,
      orgId: org.orgId,
      ignoreConflicts: ui.ignoreConflicts.checked
    })
    setJob(reply.job)
  } catch (error) {
    targetError(error)
  }
}

/** A refused target means the list is stale: show why and reload it. */
function targetError(error) {
  showError(error.message)
  if (error.kind === 'target_changed' || error.kind === 'target_unusable' || error.kind === 'target_unverified') {
    loadOrgs({ withStatus: false })
  }
}

function confirmAction({ text, action, run }) {
  const box = ui.confirm
  box.replaceChildren()
  const row = div('row-buttons')
  row.append(
    button(action, 'btn btn-danger solid', () => {
      box.hidden = true
      run()
    }),
    button('Cancel', 'btn', () => {
      box.hidden = true
    })
  )
  box.append(div('', text), row)
  box.hidden = false
}

function askDelete() {
  const org = defaultOrg()
  const paths = selectedPaths()
  if (!org || paths.length === 0) return
  confirmAction({
    text: `Delete the components in ${paths.length === 1 ? paths[0] : `${paths.length} checked items`} from ${isProduction(org) ? 'the PRODUCTION org ' : ''}${org.alias ?? org.username} (${org.username})? Local files stay. This cannot be undone in the org.`,
    action: 'Delete from org',
    run: async () => {
      try {
        const reply = await request('sfd.deleteFromOrg', { paths, org: org.username, orgId: org.orgId })
        setJob(reply.job)
      } catch (error) {
        targetError(error)
      }
    }
  })
}

function setJob(job) {
  const previous = state.job
  state.job = job
  renderJob()
  renderFooter()
  if (job && previous?.id === job.id && previous.state === 'running' && job.state !== 'running') {
    if (job.kind === 'login') loadOrgs()
    if (job.state === 'failed' && job.error?.kind?.startsWith('target_')) loadOrgs({ withStatus: false })
    if (job.kind === 'deploy' && job.state === 'succeeded') loadChanged()
  } else if (job && previous?.id !== job.id && job.state !== 'running' && job.kind === 'login') {
    loadOrgs()
  }
}

const STATE_LABEL = { running: 'Running', succeeded: 'Done', failed: 'Failed', cancelled: 'Cancelled' }

function renderJob() {
  const job = state.job
  const box = ui.job
  box.replaceChildren()
  if (!job || job.dismissed) {
    box.hidden = true
    return
  }
  box.hidden = false
  box.className = `job ${job.state}`
  const head = div('job-head')
  if (job.state === 'running') head.append(div('spinner'))
  head.append(div('job-title', job.title))
  head.append(div('job-state', STATE_LABEL[job.state] ?? job.state))
  if (job.state === 'running') {
    head.append(button('Cancel', 'btn btn-small', () => request('sfd.cancel').then((r) => setJob(r.job)).catch(() => {})))
  } else {
    const close = button('×', 'icon-btn', () => {
      job.dismissed = true
      renderJob()
    })
    close.title = 'Dismiss'
    head.append(close)
  }
  box.append(head)
  if (job.target) {
    const target = div(`job-target kind-${kindClass(job.target.kind)}`)
    target.textContent = `→ ${job.target.alias ?? job.target.username} · ${job.target.username} · ${job.target.orgId}`
    box.append(target)
  }

  if (job.state === 'running' && job.kind === 'login') {
    box.append(div('job-message muted', 'Finish logging in in the browser window that opened. Cancel to stop waiting.'))
  }
  if (job.state === 'succeeded' && job.result?.message) {
    box.append(div('job-message', job.result.message))
  }
  if (job.error?.message && job.state !== 'cancelled') {
    box.append(div('job-message error-text', job.error.message))
  }
  const deployResult = job.result?.deploy
  if (deployResult?.failures?.length) {
    for (const failure of deployResult.failures) {
      const item = div('failure')
      const where = div('where')
      const name = `${failure.type ?? ''} ${failure.fullName ?? ''}`.trim()
      const position = failure.line ? ` (line ${failure.line}${failure.column ? `:${failure.column}` : ''})` : ''
      if (failure.filePath && state.project) {
        const link = document.createElement('a')
        link.textContent = name || failure.filePath
        link.title = failure.filePath
        link.addEventListener('click', () => openFile(projectRelative(failure.filePath)))
        where.append(link, document.createTextNode(position))
      } else {
        where.textContent = name + position
      }
      item.append(where)
      if (failure.error) item.append(div('problem', failure.error))
      box.append(item)
    }
  }
  if (deployResult?.testFailures?.length) {
    for (const test of deployResult.testFailures) {
      const item = div('failure')
      item.append(div('where', test.name), div('problem', [test.message, test.stackTrace].filter(Boolean).join('\n')))
      box.append(item)
    }
  }
  if (job.log?.length && (job.state === 'running' || job.state === 'failed')) {
    const log = div('job-log', job.log.slice(-12).join('\n'))
    box.append(log)
    log.scrollTop = log.scrollHeight
  }
}

/** sf reports file paths relative to the project, or absolute; the worker wants relative. */
function projectRelative(filePath) {
  const root = state.project.root.replace(/\\/g, '/')
  const p = String(filePath).replace(/\\/g, '/')
  return p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p
}

let errorTimer
function showError(message) {
  const box = ui.confirm
  box.replaceChildren(div('error-text', message), button('OK', 'btn btn-small', () => (box.hidden = true)))
  box.hidden = false
  clearTimeout(errorTimer)
  errorTimer = setTimeout(() => {
    if (box.firstChild?.classList?.contains('error-text')) box.hidden = true
  }, 12000)
}

// ----- Helpers ------------------------------------------------------------------------------

function div(className, text) {
  const el = document.createElement('div')
  if (className) el.className = className
  if (text !== undefined) el.textContent = text
  return el
}

function button(text, className, onClick) {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = className
  el.textContent = text
  el.addEventListener('click', onClick)
  return el
}

function renderAll() {
  renderTree()
  renderFooter()
}

// ----- Wiring -------------------------------------------------------------------------------

ui.orgRefresh.addEventListener('click', () => {
  state.orgStatus = null
  loadOrgs()
})
ui.orgAdd.addEventListener('click', () => showLoginForm(ui.loginForm.hidden))
ui.loginCancel.addEventListener('click', () => showLoginForm(false))
ui.loginType.addEventListener('change', () => {
  ui.loginUrlField.hidden = ui.loginType.value !== 'custom'
})
ui.loginForm.addEventListener('submit', submitLogin)
ui.modeAll.addEventListener('click', () => {
  state.mode = 'all'
  saveState()
  renderAll()
})
ui.modeChanged.addEventListener('click', () => {
  state.mode = 'changed'
  saveState()
  renderAll()
  loadChanged()
})
ui.selectChanged.addEventListener('click', () => {
  state.selectedChanged = new Set(state.changed.filter((f) => f.status !== 'deleted').map((f) => f.path))
  saveState()
  renderAll()
})
ui.clearSelection.addEventListener('click', () => {
  if (state.mode === 'all') state.selectedAll = new Set()
  else state.selectedChanged = new Set()
  saveState()
  renderAll()
})
ui.collapseAll.addEventListener('click', () => {
  state.expanded = new Set()
  saveState()
  renderTree()
})
ui.treeRefresh.addEventListener('click', () => refreshTree())
ui.deploy.addEventListener('click', deploy)
ui.del.addEventListener('click', askDelete)

orca.plugin.on('sfd.job', ({ job }) => setJob(job))

let contextTimer
orca.on('workspace.changed', () => {
  clearTimeout(contextTimer)
  contextTimer = setTimeout(async () => {
    const before = state.project?.root
    await loadContext()
    // The default org is per project, so reload orgs when the project changes.
    if (state.project?.root !== before) loadOrgs({ withStatus: !state.orgStatus })
  }, 150)
})

// Pick up a target org changed elsewhere (a terminal, VS Code) when the panel gets focus.
window.addEventListener('focus', () => {
  if (state.orgs && Date.now() - state.orgsLoadedAt > 15000 && state.job?.state !== 'running') {
    loadOrgs({ withStatus: false })
  }
})

async function start() {
  renderOrgs()
  renderTree()
  renderFooter()
  await loadContext()
  loadOrgs()
  try {
    const { job } = await request('sfd.job')
    if (job) setJob(job)
  } catch {
    // No job yet.
  }
}

start()
