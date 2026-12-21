import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildChangedTree,
  changedModeState,
  folderModeState,
  pruneChanged,
  toggleChangedMode,
  toggleFolderMode
} from '../panel/selection.js'

const tree = {
  'force-app': ['force-app/main'],
  'force-app/main': ['force-app/main/default'],
  'force-app/main/default': ['force-app/main/default/classes', 'force-app/main/default/lwc'],
  'force-app/main/default/classes': ['force-app/main/default/classes/A.cls', 'force-app/main/default/classes/B.cls'],
  'force-app/main/default/lwc': ['force-app/main/default/lwc/hello']
}
const childrenOf = (dir) => tree[dir]

test('a checked folder covers its descendants', () => {
  const selected = toggleFolderMode(new Set(), 'force-app/main/default/classes', childrenOf)
  assert.deepEqual([...selected], ['force-app/main/default/classes'])
  assert.equal(folderModeState(selected, 'force-app/main/default/classes/A.cls'), 'on')
  assert.equal(folderModeState(selected, 'force-app/main/default'), 'mixed')
  assert.equal(folderModeState(selected, 'force-app/main/default/lwc'), 'off')
})

test('checking every child collapses into the parent, up the chain', () => {
  let selected = toggleFolderMode(new Set(), 'force-app/main/default/classes', childrenOf)
  selected = toggleFolderMode(selected, 'force-app/main/default/lwc', childrenOf)
  // default -> main -> force-app all have a single child, so it collapses to the root.
  assert.deepEqual([...selected], ['force-app'])
})

test('unchecking a file inside a checked folder keeps its siblings', () => {
  let selected = new Set(['force-app'])
  selected = toggleFolderMode(selected, 'force-app/main/default/classes/A.cls', childrenOf)
  assert.deepEqual([...selected].sort(), ['force-app/main/default/classes/B.cls', 'force-app/main/default/lwc'])
  assert.equal(folderModeState(selected, 'force-app'), 'mixed')
  assert.equal(folderModeState(selected, 'force-app/main/default/classes/A.cls'), 'off')
})

test('checking a folder replaces checked items inside it', () => {
  let selected = new Set(['force-app/main/default/classes/A.cls'])
  selected = toggleFolderMode(selected, 'force-app/main/default/classes', childrenOf)
  assert.deepEqual([...selected], ['force-app/main/default/classes'])
  selected = toggleFolderMode(selected, 'force-app/main/default/classes', childrenOf)
  assert.deepEqual([...selected], [])
})

test('mixed folder becomes fully checked on click', () => {
  let selected = new Set(['force-app/main/default/classes/A.cls'])
  selected = toggleFolderMode(selected, 'force-app/main/default', childrenOf)
  assert.deepEqual([...selected], ['force-app'])
})

test('changed tree joins folder chains and lists selectable files', () => {
  const files = [
    { path: 'force-app/main/default/classes/A.cls', status: 'modified' },
    { path: 'force-app/main/default/classes/A.cls-meta.xml', status: 'untracked' },
    { path: 'force-app/main/default/classes/Gone.cls', status: 'deleted' },
    { path: 'force-app/main/default/lwc/hello/hello.js', status: 'modified' }
  ]
  const roots = buildChangedTree(files, ['force-app', 'other'])
  assert.equal(roots.length, 1)
  assert.equal(roots[0].label, 'force-app/main/default')
  assert.deepEqual(roots[0].children.map((c) => c.label), ['classes', 'lwc/hello'])
  assert.deepEqual(roots[0].files, [
    'force-app/main/default/classes/A.cls',
    'force-app/main/default/classes/A.cls-meta.xml',
    'force-app/main/default/lwc/hello/hello.js'
  ])
  let selected = toggleChangedMode(new Set(), roots[0].children[0].files)
  assert.equal(changedModeState(selected, roots[0].files), 'mixed')
  selected = toggleChangedMode(selected, roots[0].files)
  assert.equal(changedModeState(selected, roots[0].files), 'on')
  selected = toggleChangedMode(selected, roots[0].files)
  assert.equal(selected.size, 0)
  assert.deepEqual([...pruneChanged(new Set(['force-app/main/default/classes/Gone.cls', 'x', files[0].path]), files)], [files[0].path])
})
