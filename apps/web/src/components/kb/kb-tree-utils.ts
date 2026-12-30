/** Pure helpers of the KB page tree (ALY-44.2): hierarchy, visible order and move computation. */

import type { KbTreeNode } from '@/types/kb.types'

export type KbDropMode = 'before' | 'after' | 'inside'

export interface KbMove {
  page: string
  parent: string | null
  before?: string
  after?: string
}

/** Horizontal pointer travel (px) that turns a reorder into "nest inside the page under the pointer". */
export const KB_NEST_THRESHOLD = 24

function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x5c) return true
  }
  return false
}
const SCHEME = /^[a-z][a-z0-9+.-]*:/i

/**
 * Same-origin KB path or `null`. Accepts only `/kb/...` with a single leading slash and no backslash,
 * control characters or scheme, so an API value can never become an external or script link.
 */
export function safeKbPath(path: unknown): string | null {
  if (typeof path !== 'string') return null
  if (!path.startsWith('/kb/') || path.startsWith('//')) return null
  if (hasControlOrBackslash(path) || SCHEME.test(path)) return null
  return path
}

/** Pointer nesting rule: only horizontal travel beyond the threshold nests. */
export function nestFromDelta(deltaX: number): boolean {
  return deltaX > KB_NEST_THRESHOLD
}

const byPosition = (a: KbTreeNode, b: KbTreeNode) =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0

export interface KbHierarchy {
  /** Children by parent id (`null` = root), sorted by position. */
  children: Map<string | null, KbTreeNode[]>
  /** Effective parent of each node after repairs (`null` = root). */
  parentOf: Map<string, string | null>
}

/**
 * Hierarchy of a flat node list. Nodes whose parent is missing, that are their own parent, or that sit
 * in a parent cycle surface as roots (never silently dropped). Iterative: safe for very deep chains.
 */
export function buildHierarchy(nodes: KbTreeNode[]): KbHierarchy {
  const ids = new Set(nodes.map((n) => n.id))
  const parentOf = new Map<string, string | null>()
  const children = new Map<string | null, KbTreeNode[]>()
  const add = (parent: string | null, node: KbTreeNode) => {
    const list = children.get(parent) ?? []
    list.push(node)
    children.set(parent, list)
  }
  for (const node of nodes) {
    const parent = node.parent_id && node.parent_id !== node.id && ids.has(node.parent_id) ? node.parent_id : null
    parentOf.set(node.id, parent)
    add(parent, node)
  }

  const visited = new Set<string>()
  const mark = (rootNodes: KbTreeNode[]) => {
    const stack = [...rootNodes]
    while (stack.length) {
      const current = stack.pop() as KbTreeNode
      if (visited.has(current.id)) continue
      visited.add(current.id)
      for (const child of children.get(current.id) ?? []) stack.push(child)
    }
  }
  mark(children.get(null) ?? [])
  // Whatever is still unreachable lives in a cycle: promote the first one found to a root.
  for (const node of nodes) {
    if (visited.has(node.id)) continue
    const oldParent = parentOf.get(node.id) as string
    children.set(oldParent, (children.get(oldParent) ?? []).filter((n) => n.id !== node.id))
    parentOf.set(node.id, null)
    add(null, node)
    mark([node])
  }

  for (const list of children.values()) list.sort(byPosition)
  return { children, parentOf }
}

/** Children by parent id (`null` = root); see `buildHierarchy`. */
export function buildChildrenMap(nodes: KbTreeNode[]): Map<string | null, KbTreeNode[]> {
  return buildHierarchy(nodes).children
}

export interface KbVisibleRow {
  node: KbTreeNode
  level: number
}

/** Depth-first rows, descending only into expanded nodes. */
export function flattenVisible(nodes: KbTreeNode[], expanded: ReadonlySet<string>): KbVisibleRow[] {
  const { children } = buildHierarchy(nodes)
  const rows: KbVisibleRow[] = []
  const stack: KbVisibleRow[] = []
  const pushAll = (parent: string | null, level: number) => {
    const list = children.get(parent) ?? []
    for (let i = list.length - 1; i >= 0; i--) stack.push({ node: list[i], level })
  }
  pushAll(null, 1)
  while (stack.length) {
    const row = stack.pop() as KbVisibleRow
    rows.push(row)
    if (expanded.has(row.node.id)) pushAll(row.node.id, row.level + 1)
  }
  return rows
}

function descendantsOf(children: Map<string | null, KbTreeNode[]>, id: string): Set<string> {
  const out = new Set<string>()
  const stack = [id]
  while (stack.length) {
    for (const child of children.get(stack.pop() as string) ?? []) {
      if (!out.has(child.id)) {
        out.add(child.id)
        stack.push(child.id)
      }
    }
  }
  return out
}

/** Ids of every descendant of `id`. */
export function descendantIds(nodes: KbTreeNode[], id: string): Set<string> {
  return descendantsOf(buildHierarchy(nodes).children, id)
}

/** Ids of the ancestors of `id`, nearest first. */
export function ancestorIds(nodes: KbTreeNode[], id: string): string[] {
  const { parentOf } = buildHierarchy(nodes)
  const seen = new Set<string>()
  const out: string[] = []
  let cursor = parentOf.get(id) ?? null
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    out.push(cursor)
    cursor = parentOf.get(cursor) ?? null
  }
  return out
}

/** Whether dropping `activeId` relative to `overId` is forbidden (itself or inside its own subtree). */
export function isForbiddenDrop(nodes: KbTreeNode[], activeId: string, overId: string): boolean {
  return activeId === overId || descendantIds(nodes, activeId).has(overId)
}

/**
 * Move request for dropping `activeId` `mode` the node `overId`. `null` when the drop is forbidden
 * (own subtree), unknown, or would not change anything.
 */
export function computeMove(
  nodes: KbTreeNode[],
  activeId: string,
  overId: string,
  mode: KbDropMode,
): KbMove | null {
  const active = nodes.find((n) => n.id === activeId)
  const over = nodes.find((n) => n.id === overId)
  if (!active || !over || activeId === overId) return null

  const { children, parentOf } = buildHierarchy(nodes)
  if (descendantsOf(children, activeId).has(overId)) return null

  const siblingsOf = (parent: string | null) => (children.get(parent) ?? []).filter((n) => n.id !== activeId)
  const originalParent = parentOf.get(activeId) ?? null
  const originalIndex = (children.get(originalParent) ?? []).findIndex((n) => n.id === activeId)

  if (mode === 'inside') {
    const last = siblingsOf(over.id).at(-1)
    if (originalParent === over.id && originalIndex === (children.get(over.id) ?? []).length - 1) return null
    return last ? { page: activeId, parent: over.id, after: last.id } : { page: activeId, parent: over.id }
  }

  const parent = parentOf.get(over.id) ?? null
  const siblings = siblingsOf(parent)
  const overIndex = siblings.findIndex((n) => n.id === over.id)
  const newIndex = mode === 'before' ? overIndex : overIndex + 1
  if (parent === originalParent && newIndex === originalIndex) return null
  return mode === 'before'
    ? { page: activeId, parent, before: over.id }
    : { page: activeId, parent, after: over.id }
}

/** Local, optimistic result of `move` (parent and order); positions are rewritten as sortable ranks. */
export function applyMoveLocal(nodes: KbTreeNode[], move: KbMove): KbTreeNode[] {
  const active = nodes.find((n) => n.id === move.page)
  if (!active) return nodes
  const { children } = buildHierarchy(nodes)
  const target = (children.get(move.parent) ?? []).filter((n) => n.id !== move.page)
  const anchor = move.before ?? move.after
  let index = target.length
  if (anchor) {
    const at = target.findIndex((n) => n.id === anchor)
    if (at >= 0) index = move.before ? at : at + 1
  }
  const moved: KbTreeNode = { ...active, parent_id: move.parent }
  target.splice(index, 0, moved)
  const rank = new Map(target.map((n, i) => [n.id, String(i).padStart(6, '0')]))
  return nodes.map((n) => {
    if (n.id === move.page) return { ...moved, position: rank.get(n.id) as string }
    if (rank.has(n.id)) return { ...n, position: rank.get(n.id) as string }
    if (n.id === move.parent) return { ...n, has_children: true }
    return n
  })
}

/** Drop mode for a drag over `overId`: nesting intent wins, else by the direction in the visible list. */
export function resolveDropMode(
  rows: KbVisibleRow[],
  activeId: string,
  overId: string,
  nest: boolean,
): KbDropMode {
  if (nest) return 'inside'
  const from = rows.findIndex((r) => r.node.id === activeId)
  const to = rows.findIndex((r) => r.node.id === overId)
  return from < to ? 'after' : 'before'
}
