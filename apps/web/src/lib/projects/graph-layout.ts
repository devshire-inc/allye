/**
 * Layered layout for the task dependency graph (no layout library): a node's column is the length of
 * the longest dependency chain leading to it (topological order); rows are ordered by spec, then key,
 * so tasks of the same spec stay together. Deterministic and cycle-safe (cycles should not exist, the
 * API rejects them, but a malformed graph must never hang the UI).
 */

import { compareKeys } from '@/lib/projects/board'
import type { TaskGraphEdge, TaskGraphNode } from '@/types/projects.types'

export interface GraphLayoutOptions {
  columnWidth?: number
  rowHeight?: number
  /**
   * Opt-in: tasks without any dependency are laid out in a grid (grouped by spec, `isolatedColumns`
   * per row) below the dependency chains, instead of one tall column.
   */
  wrapIsolated?: boolean
  isolatedColumns?: number
}

export interface PositionedNode {
  id: string
  layer: number
  row: number
  x: number
  y: number
}

export interface GraphLayout {
  positions: Map<string, PositionedNode>
  layers: number
  /** Node ids that were part of a cycle (placed after the acyclic part). */
  cyclic: string[]
}

export function layoutTaskGraph(
  nodes: readonly Pick<TaskGraphNode, 'id' | 'key' | 'spec_key'>[],
  edges: readonly TaskGraphEdge[],
  { columnWidth = 260, rowHeight = 96, wrapIsolated = false, isolatedColumns = 4 }: GraphLayoutOptions = {},
): GraphLayout {
  if (wrapIsolated) {
    const linked = new Set<string>()
    const known = new Set(nodes.map((n) => n.id))
    edges.forEach((e) => {
      if (e.from === e.to || !known.has(e.from) || !known.has(e.to)) return
      linked.add(e.from)
      linked.add(e.to)
    })
    const isolated = nodes.filter((n) => !linked.has(n.id))
    if (isolated.length > 0) {
      const main = layoutTaskGraph(
        nodes.filter((n) => linked.has(n.id)),
        edges,
        { columnWidth, rowHeight },
      )
      const rows = Math.max(0, ...[...main.positions.values()].map((p) => p.row + 1))
      const perRow = Math.max(isolatedColumns, main.layers)
      const sorted = [...isolated].sort(
        (a, b) => compareKeys(a.spec_key ?? '', b.spec_key ?? '') || compareKeys(a.key, b.key),
      )
      const gap = rows > 0 ? 1 : 0
      sorted.forEach((n, i) => {
        const layer = i % perRow
        const row = rows + gap + Math.floor(i / perRow)
        main.positions.set(n.id, { id: n.id, layer, row, x: layer * columnWidth, y: row * rowHeight })
      })
      return { positions: main.positions, layers: Math.max(main.layers, Math.min(perRow, sorted.length)), cyclic: main.cyclic }
    }
  }
  const ids = new Set(nodes.map((n) => n.id))
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const valid = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
  const indegree = new Map<string, number>(nodes.map((n) => [n.id, 0]))
  const out = new Map<string, string[]>(nodes.map((n) => [n.id, []]))
  valid.forEach((e) => {
    out.get(e.from)!.push(e.to)
    indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1)
  })

  const order = (a: string, b: string) => {
    const na = byId.get(a)!
    const nb = byId.get(b)!
    return compareKeys(na.spec_key ?? '', nb.spec_key ?? '') || compareKeys(na.key, nb.key)
  }

  // Kahn's algorithm with longest-path layering.
  const layer = new Map<string, number>()
  const queue = nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id).sort(order)
  queue.forEach((id) => layer.set(id, 0))
  const remaining = new Map(indegree)
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]
    for (const next of out.get(id)!.sort(order)) {
      layer.set(next, Math.max(layer.get(next) ?? 0, (layer.get(id) ?? 0) + 1))
      remaining.set(next, remaining.get(next)! - 1)
      if (remaining.get(next) === 0) queue.push(next)
    }
  }

  // Nodes left over are in (or behind) a cycle: put them in one extra column.
  const cyclic = nodes.map((n) => n.id).filter((id) => !queue.includes(id)).sort(order)
  const maxLayer = Math.max(-1, ...[...layer.entries()].filter(([id]) => queue.includes(id)).map(([, l]) => l))
  cyclic.forEach((id) => layer.set(id, maxLayer + 1))

  const columns = new Map<number, string[]>()
  nodes.forEach((n) => {
    const l = layer.get(n.id) ?? 0
    columns.set(l, [...(columns.get(l) ?? []), n.id])
  })

  const positions = new Map<string, PositionedNode>()
  columns.forEach((col, l) => {
    col.sort(order).forEach((id, row) => {
      positions.set(id, { id, layer: l, row, x: l * columnWidth, y: row * rowHeight })
    })
  })

  return { positions, layers: columns.size, cyclic }
}

/** A dependency is pending (edge animated) while it is neither done nor cancelled (D-18). */
export function isPendingDependency(status: string): boolean {
  return status !== 'done' && status !== 'cancelled'
}

/** Graph node box (px): same size for every node, close to a board card so text matches the UI scale. */
export const GRAPH_NODE_WIDTH = 200
export const GRAPH_NODE_HEIGHT = 64

export interface SpecGroupBox {
  /** Spec id (React Flow parent id is `spec:<id>`). */
  specId: string
  specKey: string
  x: number
  y: number
  width: number
  height: number
}

export interface GroupedGraphLayout {
  /** Absolute positions of every task node. */
  positions: Map<string, { x: number; y: number; layer: number }>
  groups: SpecGroupBox[]
}

/**
 * Layered layout grouped by spec: columns follow the dependency order (longest path, across specs), and
 * every spec gets its own horizontal band with a background box, so cross-spec edges run between boxes.
 * Tasks without any dependency are wrapped in a grid inside their spec's box (no tall single column).
 */
export function layoutGroupedTaskGraph(
  nodes: readonly Pick<TaskGraphNode, 'id' | 'key' | 'spec_id' | 'spec_key'>[],
  edges: readonly TaskGraphEdge[],
  {
    columnWidth = GRAPH_NODE_WIDTH + 60,
    rowHeight = GRAPH_NODE_HEIGHT + 20,
    padding = 16,
    header = 28,
    bandGap = 32,
    isolatedColumns = 3,
  }: { columnWidth?: number; rowHeight?: number; padding?: number; header?: number; bandGap?: number; isolatedColumns?: number } = {},
): GroupedGraphLayout {
  const known = new Set(nodes.map((n) => n.id))
  const linked = new Set<string>()
  edges.forEach((e) => {
    if (e.from === e.to || !known.has(e.from) || !known.has(e.to)) return
    linked.add(e.from)
    linked.add(e.to)
  })
  const base = layoutTaskGraph(nodes.filter((n) => linked.has(n.id)), edges)
  const layerOf = (id: string) => base.positions.get(id)?.layer ?? 0
  const perRow = Math.max(isolatedColumns, base.layers)

  const bySpec = new Map<string, { specKey: string; items: typeof nodes[number][] }>()
  nodes.forEach((n) => {
    const entry = bySpec.get(n.spec_id) ?? { specKey: n.spec_key, items: [] }
    entry.items.push(n)
    bySpec.set(n.spec_id, entry)
  })
  const specs = [...bySpec.entries()].sort((a, b) => compareKeys(a[1].specKey, b[1].specKey))

  const positions = new Map<string, { x: number; y: number; layer: number }>()
  const groups: SpecGroupBox[] = []
  let top = 0
  for (const [specId, { specKey, items }] of specs) {
    const sorted = [...items].sort((a, b) => compareKeys(a.key, b.key))
    const rowsByLayer = new Map<number, number>()
    const cells: { id: string; layer: number; row: number }[] = []
    sorted
      .filter((n) => linked.has(n.id))
      .forEach((n) => {
        const layer = layerOf(n.id)
        const row = rowsByLayer.get(layer) ?? 0
        rowsByLayer.set(layer, row + 1)
        cells.push({ id: n.id, layer, row })
      })
    const linkedRows = Math.max(0, ...rowsByLayer.values())
    sorted
      .filter((n) => !linked.has(n.id))
      .forEach((n, i) => cells.push({ id: n.id, layer: i % perRow, row: linkedRows + Math.floor(i / perRow) }))

    const minLayer = Math.min(...cells.map((c) => c.layer))
    const maxLayer = Math.max(...cells.map((c) => c.layer))
    const rows = Math.max(...cells.map((c) => c.row)) + 1
    const x = minLayer * columnWidth - padding
    cells.forEach((c) => positions.set(c.id, { x: c.layer * columnWidth, y: top + header + c.row * rowHeight, layer: c.layer }))
    const width = (maxLayer - minLayer) * columnWidth + GRAPH_NODE_WIDTH + 2 * padding
    const height = header + (rows - 1) * rowHeight + GRAPH_NODE_HEIGHT + padding
    groups.push({ specId, specKey, x, y: top, width, height })
    top += height + bandGap
  }
  return { positions, groups }
}
