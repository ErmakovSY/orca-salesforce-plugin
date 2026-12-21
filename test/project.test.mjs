import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { changedFiles, findProjectRoot, listDir, parsePorcelain, readProject, safeRelative } from '../worker/project.mjs'

function write(root, rel, text) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function makeRepo({ nested = false } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sfd-test-'))
  const root = nested ? path.join(repo, 'salesforce') : repo
  write(root, 'sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }, { path: './unpackaged/' }], sourceApiVersion: '62.0', name: 'demo' }))
  write(root, 'force-app/main/default/classes/A.cls', 'public class A {}')
  write(root, 'force-app/main/default/classes/B.cls', 'public class B {}')
  write(root, 'force-app/main/default/classes/Gone.cls', 'public class Gone {}')
  write(root, 'unpackaged/x.txt', 'x')
  write(repo, 'README.md', 'readme')
  const git = (...args) => execFileSync('git', args, { cwd: repo })
  git('init', '-q')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '.')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'init')
  write(root, 'force-app/main/default/classes/A.cls', 'public class A { }')
  write(root, 'force-app/main/default/classes/New file.cls', 'public class N {}')
  fs.rmSync(path.join(root, 'force-app/main/default/classes/Gone.cls'))
  write(repo, 'README.md', 'changed outside the package')
  return { repo, root }
}

test('finds the project at the workspace root or one level down', async () => {
  const { repo, root } = makeRepo({ nested: true })
  assert.equal(await findProjectRoot(repo), root)
  assert.equal(await findProjectRoot(root), root)
  assert.equal(await findProjectRoot(path.join(root, 'force-app')), null)
})

test('reads package directories', async () => {
  const { root } = makeRepo()
  assert.deepEqual(await readProject(root), { name: 'demo', packageDirs: ['force-app', 'unpackaged'], apiVersion: '62.0' })
})

test('lists folders first', async () => {
  const { root } = makeRepo()
  write(root, 'force-app/main/default/z.txt', '')
  const entries = await listDir(root, 'force-app/main/default')
  assert.deepEqual(entries.map((e) => [e.name, e.type]), [['classes', 'dir'], ['z.txt', 'file']])
})

test('reports changed files inside package directories, nested project too', async () => {
  for (const nested of [false, true]) {
    const { root } = makeRepo({ nested })
    const { git, files } = await changedFiles(root, ['force-app', 'unpackaged'])
    assert.equal(git, true)
    assert.deepEqual(files, [
      { path: 'force-app/main/default/classes/A.cls', status: 'modified' },
      { path: 'force-app/main/default/classes/Gone.cls', status: 'deleted' },
      { path: 'force-app/main/default/classes/New file.cls', status: 'untracked' }
    ])
  }
})

test('outside Git there are no changed files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfd-nogit-'))
  assert.deepEqual(await changedFiles(dir, ['force-app']), { git: false, files: [] })
})

test('parses renames', () => {
  assert.deepEqual(parsePorcelain('R  new.cls\0old.cls\0 M a.cls\0'), [
    { path: 'new.cls', status: 'renamed' },
    { path: 'a.cls', status: 'modified' }
  ])
})

test('rejects paths outside the package directories', () => {
  assert.equal(safeRelative('force-app/main/', ['force-app']), 'force-app/main')
  assert.throws(() => safeRelative('../etc', ['force-app']))
  assert.throws(() => safeRelative('/etc/passwd', ['force-app']))
  assert.throws(() => safeRelative('force-app/../secret', ['force-app']))
  assert.throws(() => safeRelative('force-appx/a', ['force-app']))
})
