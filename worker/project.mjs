// Salesforce DX project on disk: where it is, its package directories, folder listings and the
// files Git reports as changed.

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { SfError } from './sf.mjs'

const SKIP_NAMES = new Set(['.git', 'node_modules', '.sf', '.sfdx', '.localdevserver', '.DS_Store'])
const MAX_ENTRIES = 5000

/**
 * Finds `sfdx-project.json` at `start` or in one of its direct subfolders (a monorepo with the
 * Salesforce project one level down).
 * @returns {Promise<string | null>} project root
 */
export async function findProjectRoot(start) {
  if (await isFile(path.join(start, 'sfdx-project.json'))) return start
  let entries
  try {
    entries = await fs.readdir(start, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_NAMES.has(entry.name) || entry.name.startsWith('.')) continue
    const candidate = path.join(start, entry.name)
    if (await isFile(path.join(candidate, 'sfdx-project.json'))) return candidate
  }
  return null
}

async function isFile(file) {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

/**
 * Reads `sfdx-project.json`.
 * @returns {Promise<{ name: string; packageDirs: string[]; apiVersion: string | null }>}
 */
export async function readProject(root) {
  let json
  try {
    json = JSON.parse(await fs.readFile(path.join(root, 'sfdx-project.json'), 'utf8'))
  } catch (error) {
    throw new SfError('bad_project', `Cannot read sfdx-project.json: ${error.message}`)
  }
  const packageDirs = []
  for (const dir of Array.isArray(json?.packageDirectories) ? json.packageDirectories : []) {
    if (typeof dir?.path !== 'string') continue
    const rel = toPosix(path.normalize(dir.path)).replace(/\/+$/, '')
    if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) continue
    if (!packageDirs.includes(rel)) packageDirs.push(rel)
  }
  return {
    name: typeof json?.name === 'string' && json.name ? json.name : path.basename(root),
    packageDirs,
    apiVersion: typeof json?.sourceApiVersion === 'string' ? json.sourceApiVersion : null
  }
}

export function toPosix(p) {
  return p.split(path.sep).join('/').replace(/\\/g, '/')
}

/**
 * Checks a project-relative path from the panel and returns it in POSIX form. It must stay
 * inside one of the package directories.
 */
export function safeRelative(rel, packageDirs) {
  if (typeof rel !== 'string' || !rel || rel.length > 1000 || rel.includes('\0')) {
    throw new SfError('invalid_params', 'Invalid path.')
  }
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/')).replace(/\/+$/, '')
  if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new SfError('invalid_params', `Path ${rel} is outside the project.`)
  }
  const inside = packageDirs.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`))
  if (!inside) {
    throw new SfError('invalid_params', `${rel} is not inside a package directory (${packageDirs.join(', ')}).`)
  }
  return normalized
}

/**
 * Lists one folder, folders first.
 * @returns {Promise<{ name: string; path: string; type: 'dir' | 'file' }[]>}
 */
export async function listDir(root, rel) {
  const abs = path.join(root, ...rel.split('/'))
  let entries
  try {
    entries = await fs.readdir(abs, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw new SfError('read_failed', `Cannot read ${rel}: ${error.message}`)
  }
  const items = []
  for (const entry of entries) {
    if (SKIP_NAMES.has(entry.name)) continue
    let type = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : null
    if (entry.isSymbolicLink()) {
      try {
        const stat = await fs.stat(path.join(abs, entry.name))
        type = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null
      } catch {
        type = null
      }
    }
    if (!type) continue
    items.push({ name: entry.name, path: `${rel}/${entry.name}`, type })
    if (items.length >= MAX_ENTRIES) break
  }
  items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1))
  return items
}

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr
        reject(error)
      } else {
        resolve(stdout)
      }
    })
  })
}

/**
 * Parses `git status --porcelain=v1 -z`.
 * @returns {{ path: string; status: 'modified' | 'added' | 'untracked' | 'deleted' | 'renamed' }[]}
 */
export function parsePorcelain(output) {
  const parts = String(output).split('\0')
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    const file = entry.slice(3)
    if (x === 'R' || x === 'C') {
      i++ // The next part is the old path.
    }
    let status
    if (x === '?' && y === '?') status = 'untracked'
    else if (x === 'D' || y === 'D') status = 'deleted'
    else if (x === 'R' || x === 'C') status = 'renamed'
    else if (x === 'A') status = 'added'
    else status = 'modified'
    files.push({ path: file.replace(/\/$/, ''), status })
  }
  return files
}

/**
 * Files with uncommitted changes (staged, unstaged or untracked) inside the package directories,
 * as project-relative paths.
 */
export async function changedFiles(root, packageDirs) {
  let top
  try {
    top = (await git(root, ['rev-parse', '--show-toplevel'])).trim()
  } catch {
    return { git: false, files: [] }
  }
  const output = await git(root, [
    '-c',
    'core.quotepath=off',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--',
    ...packageDirs.map((dir) => `:(top)${toPosix(path.relative(top, path.join(root, dir))) || '.'}`)
  ])
  const prefix = toPosix(path.relative(top, root))
  const files = []
  for (const item of parsePorcelain(output)) {
    let rel = item.path
    if (prefix) {
      if (!rel.startsWith(`${prefix}/`)) continue
      rel = rel.slice(prefix.length + 1)
    }
    if (!packageDirs.some((dir) => rel.startsWith(`${dir}/`))) continue
    files.push({ path: rel, status: item.status })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { git: true, files }
}

/** True when the file or folder exists in the project. */
export async function exists(root, rel) {
  try {
    await fs.stat(path.join(root, ...rel.split('/')))
    return true
  } catch {
    return false
  }
}
