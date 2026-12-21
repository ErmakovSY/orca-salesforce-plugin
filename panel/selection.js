// Checkbox selection for the folder tree. Pure functions over plain data so they run in Node
// tests as well as in the panel.
//
// "All files" mode keeps a set of selected paths where a selected folder covers everything
// below it. That keeps deploy commands short: a fully checked folder is passed as one
// `--source-dir`, whatever it holds. "Changed" mode keeps a set of selected files only.

export function parentOf(p) {
  const i = p.lastIndexOf('/')
  return i === -1 ? '' : p.slice(0, i)
}

export function isInside(p, dir) {
  return p === dir || p.startsWith(`${dir}/`)
}

/**
 * State of a node in "All files" mode.
 * @param {Set<string>} selected
 * @returns {'on' | 'mixed' | 'off'}
 */
export function folderModeState(selected, p) {
  for (let cur = p; cur; cur = parentOf(cur)) {
    if (selected.has(cur)) return 'on'
  }
  const prefix = `${p}/`
  for (const item of selected) {
    if (item.startsWith(prefix)) return 'mixed'
  }
  return 'off'
}

/**
 * Toggles a node in "All files" mode and returns the new set.
 *
 * Unchecking an item inside a checked folder replaces that folder with its other children
 * along the way down, so it needs the listings of those folders (they are loaded, since the
 * item is visible). Checking an item whose siblings are all checked collapses them into the
 * parent folder.
 *
 * @param {Set<string>} selected
 * @param {string} p
 * @param {(dir: string) => string[] | undefined} childrenOf child paths of a loaded tree folder,
 *   undefined for a folder that is not loaded or not part of the tree
 */
export function toggleFolderMode(selected, p, childrenOf) {
  const next = new Set(selected)
  const state = folderModeState(selected, p)
  if (state === 'on') {
    if (next.has(p)) {
      next.delete(p)
      return next
    }
    let ancestor = parentOf(p)
    while (ancestor && !next.has(ancestor)) ancestor = parentOf(ancestor)
    next.delete(ancestor)
    let cur = ancestor
    while (cur !== p) {
      const kids = childrenOf(cur)
      if (!kids) throw new Error(`Folder ${cur} is not loaded.`)
      const onChain = kids.find((kid) => isInside(p, kid))
      for (const kid of kids) {
        if (kid !== onChain) next.add(kid)
      }
      if (!onChain) break
      cur = onChain
    }
    return next
  }
  const prefix = `${p}/`
  for (const item of [...next]) {
    if (item.startsWith(prefix)) next.delete(item)
  }
  next.add(p)
  // Collapse fully checked folders upward.
  for (let cur = p, parent = parentOf(p); parent; cur = parent, parent = parentOf(parent)) {
    const kids = childrenOf(parent)
    if (!kids || kids.length === 0 || !kids.every((kid) => next.has(kid))) break
    for (const kid of kids) next.delete(kid)
    next.add(parent)
  }
  return next
}

/**
 * State of a node in "Changed" mode.
 * @param {Set<string>} selected selected file paths
 * @param {string[]} files selectable changed files under the node (or the node itself)
 * @returns {'on' | 'mixed' | 'off'}
 */
export function changedModeState(selected, files) {
  if (files.length === 0) return 'off'
  let count = 0
  for (const file of files) if (selected.has(file)) count++
  if (count === 0) return 'off'
  return count === files.length ? 'on' : 'mixed'
}

/** Toggles a node in "Changed" mode: all of its files on, or all off when all were on. */
export function toggleChangedMode(selected, files) {
  const next = new Set(selected)
  const allOn = files.length > 0 && files.every((file) => next.has(file))
  for (const file of files) {
    if (allOn) next.delete(file)
    else next.add(file)
  }
  return next
}

/**
 * Tree of changed files: folders with single-folder chains joined into one row
 * ("force-app/main/default").
 * @param {{ path: string; status: string }[]} files
 * @param {string[]} roots package directories
 */
export function buildChangedTree(files, roots) {
  const rootNodes = []
  for (const root of roots) {
    const node = { type: 'dir', path: root, label: root, children: new Map() }
    for (const file of files) {
      if (!file.path.startsWith(`${root}/`)) continue
      const parts = file.path.slice(root.length + 1).split('/')
      let cur = node
      let curPath = root
      for (let i = 0; i < parts.length; i++) {
        curPath = `${curPath}/${parts[i]}`
        const last = i === parts.length - 1
        if (!cur.children.has(parts[i])) {
          cur.children.set(
            parts[i],
            last
              ? { type: 'file', path: curPath, label: parts[i], status: file.status }
              : { type: 'dir', path: curPath, label: parts[i], children: new Map() }
          )
        }
        cur = cur.children.get(parts[i])
      }
    }
    if (node.children.size > 0) rootNodes.push(finish(node))
  }
  return rootNodes
}

function finish(node) {
  if (node.type === 'file') return node
  let children = [...node.children.values()].map(finish)
  let label = node.label
  let p = node.path
  // Join a chain of folders that each hold only one folder.
  while (children.length === 1 && children[0].type === 'dir') {
    label = `${label}/${children[0].label}`
    p = children[0].path
    children = children[0].children
  }
  children.sort((a, b) => (a.type === b.type ? a.label.localeCompare(b.label, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1))
  const files = []
  for (const child of children) {
    if (child.type === 'file') {
      if (child.status !== 'deleted') files.push(child.path)
    } else {
      files.push(...child.files)
    }
  }
  return { type: 'dir', path: p, label, children, files }
}

/** Removes paths from a "Changed" selection that are no longer changed or are deleted. */
export function pruneChanged(selected, files) {
  const valid = new Set(files.filter((f) => f.status !== 'deleted').map((f) => f.path))
  return new Set([...selected].filter((p) => valid.has(p)))
}
