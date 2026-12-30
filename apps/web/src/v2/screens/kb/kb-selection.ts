import { useCallback, useMemo, useState } from 'react'
import { useCan } from '@v2/access'
import { buildHierarchy } from '@/components/kb/kb-tree-utils'
import type { KbCapabilities, KbTreeNode } from '@/types/kb.types'
import { KB_NO_CAPABILITIES } from './kb-shell-context'

/**
 * Selection model of the KB drill pane (ALY-161.4, BR-04, AC-05, AC-09). Pure helpers over node ids in LIST
 * ORDER (virtualized rows are never read from the DOM) plus the one hook the pane and the bulk actions share.
 * A selection belongs to ONE level of ONE space and team: a different scope key is an empty selection.
 */

/** At most 50 pages can be selected (D-04). */
export const MAX_KB_SELECTION = 50

/** Team, space and level in one key; any change of one of them drops the selection. */
export function kbSelectionScope(teamId: string | null, spaceKey: string | null, parentId: string | null): string {
  return `${teamId ?? ''}|${spaceKey ?? ''}|${parentId ?? ''}`
}

/** `ids` restricted to `order` and sorted in list order, without duplicates. */
export function inListOrder(ids: Iterable<string>, order: readonly string[]): string[] {
  const wanted = new Set(ids)
  return order.filter((id) => wanted.has(id))
}

export interface ClampedSelection {
  ids: string[]
  /** More than `max` were asked for: the extra ones were refused. */
  refused: boolean
}

/**
 * The set the pane keeps for a requested one. Ids that are not in the level are dropped; above `max` the pages
 * already selected win and the new ones fill the rest in list order, the others are refused.
 */
export function clampSelection(
  requested: readonly string[],
  current: readonly string[],
  order: readonly string[],
  max: number = MAX_KB_SELECTION,
): ClampedSelection {
  const asked = inListOrder(requested, order)
  if (asked.length <= max) return { ids: asked, refused: false }
  const already = new Set(current)
  const kept = asked.filter((id) => already.has(id)).slice(0, max)
  const room = max - kept.length
  const fresh = asked.filter((id) => !already.has(id)).slice(0, room)
  return { ids: inListOrder([...kept, ...fresh], order), refused: true }
}

/**
 * The topmost selected pages: a page whose ancestor is also selected is dropped (moving the folder moves it;
 * moving both would pull the child out of its parent). Order is kept.
 */
export function topmostIds(ids: readonly string[], parentOf: (id: string) => string | null): string[] {
  const chosen = new Set(ids)
  return ids.filter((id) => {
    const seen = new Set<string>([id])
    for (let parent = parentOf(id); parent !== null && !seen.has(parent); parent = parentOf(parent)) {
      if (chosen.has(parent)) return false
      seen.add(parent)
    }
    return true
  })
}

interface Held {
  scope: string
  ids: string[]
}

export interface KbSelection {
  /** Selected ids that still exist in the level, in list order. */
  ids: string[]
  /** Replace the set (the Tree's `onSelectionChange`): clamped to 50. */
  request: (ids: string[]) => void
  clear: () => void
  /** True after an over-limit request until the next change (drives the one polite message). */
  refused: boolean
}

/**
 * The selection of one level. `scope` comes from `kbSelectionScope`; `order` is the level's row ids. A scope
 * change empties it, and ids that left the level (a bulk action moved them, a refetch removed them) drop out
 * on their own, so after a bulk action what stays selected is exactly what did not succeed.
 */
export function useKbSelection(scope: string, order: readonly string[]): KbSelection {
  const [held, setHeld] = useState<Held>({ scope, ids: [] })
  const [refused, setRefused] = useState(false)
  if (held.scope !== scope) {
    setHeld({ scope, ids: [] })
    setRefused(false)
  }
  const ids = useMemo(() => (held.scope === scope ? inListOrder(held.ids, order) : []), [held, scope, order])
  const request = useCallback(
    (requested: string[]) => {
      const next = clampSelection(requested, ids, order)
      setHeld({ scope, ids: next.ids })
      setRefused(next.refused)
    },
    [ids, order, scope],
  )
  const clear = useCallback(() => {
    setHeld({ scope, ids: [] })
    setRefused(false)
  }, [scope])
  return { ids, request, clear, refused }
}

export interface KbBulkCapabilities {
  /** Move to… (`kb.tree.reorder`). */
  move: boolean
  /** Copy to space (`kb.page.copy-to-space`). */
  copy: boolean
  /** Move to trash (`kb.page.delete`). */
  trash: boolean
  /**
   * Selection controls are drawn only when the user can move or trash. Reading (ALY-161 "Selecting rows in a
   * read-only space: not offered"): a user who can only copy keeps Copy in the row menu, there is no selection.
   */
  selectable: boolean
}

/** The bulk actions the SERVER tree capabilities permit, through `@v2/access` (forbidden looks like absent). */
export function useKbBulkCapabilities(capabilities?: KbCapabilities): KbBulkCapabilities {
  const kbCapabilities = capabilities ?? KB_NO_CAPABILITIES
  const move = useCan('kb.tree.reorder', { kbCapabilities })
  const copy = useCan('kb.page.copy-to-space', { kbCapabilities })
  const trash = useCan('kb.page.delete', { kbCapabilities })
  return { move, copy, trash, selectable: move || trash }
}

// ── Tree pane selection (ALY-253.3) ─────────────────────────────────────────────────────────────────

/** Node ids of a space tree in display order (depth first, by position), whatever is expanded. */
export function kbTreeOrder(nodes: readonly KbTreeNode[]): string[] {
  const { children } = buildHierarchy(nodes as KbTreeNode[])
  const order: string[] = []
  const stack = [...(children.get(null) ?? [])].reverse()
  const seen = new Set<string>()
  while (stack.length > 0) {
    const node = stack.pop() as KbTreeNode
    if (seen.has(node.id)) continue
    seen.add(node.id)
    order.push(node.id)
    for (const child of [...(children.get(node.id) ?? [])].reverse()) stack.push(child)
  }
  return order
}

interface HeldTreeSelection {
  teamId: string | null
  spaceKey: string | null
  ids: string[]
  /** Parent of each id when it was selected: a page moved elsewhere (a bulk move) leaves the selection. */
  parents: ReadonlyMap<string, string | null>
}

export interface KbTreeSelection {
  /** The one space the selection belongs to (`null` = nothing selected). */
  spaceKey: string | null
  /** Selected node ids still in that space under the same parent, in tree order. */
  ids: string[]
  /** A tree's `onSelectionChange`: a set from another space replaces the selection; clamped to 50. */
  request: (spaceKey: string, ids: string[]) => void
  clear: () => void
  /** True after an over-limit request until the next change. */
  refused: boolean
}

const emptySelection = (teamId: string | null): HeldTreeSelection => ({ teamId, spaceKey: null, ids: [], parents: new Map() })

/**
 * Selection of the tree pane (ALY-253 BR-13, AC-22; ALY-161.4 rules): ONE space of ONE team at a time, at most 50
 * node ids. A request from another space's tree replaces it; a team change empties it; ids that left the space
 * tree (trashed) or their parent (moved) drop out on their own, so after a bulk action what stays selected is
 * exactly what did not succeed. Collapsing a folder keeps its selected rows.
 */
export function useKbTreeSelection(
  teamId: string | null,
  nodesOf: (spaceKey: string) => readonly KbTreeNode[] | undefined,
): KbTreeSelection {
  const [held, setHeld] = useState<HeldTreeSelection>(() => emptySelection(teamId))
  const [refused, setRefused] = useState(false)
  if (held.teamId !== teamId) {
    setHeld(emptySelection(teamId))
    setRefused(false)
  }
  const nodes = held.teamId === teamId && held.spaceKey ? nodesOf(held.spaceKey) : undefined
  const ids = useMemo(() => {
    if (!nodes || held.ids.length === 0) return []
    const parentOf = new Map(nodes.map((n) => [n.id, n.parent_id]))
    const kept = held.ids.filter((id) => parentOf.has(id) && (parentOf.get(id) ?? null) === (held.parents.get(id) ?? null))
    return inListOrder(kept, kbTreeOrder(nodes))
  }, [nodes, held])
  const request = useCallback(
    (spaceKey: string, requested: string[]) => {
      const space = nodesOf(spaceKey) ?? []
      const current = spaceKey === held.spaceKey ? ids : []
      const next = clampSelection(requested, current, kbTreeOrder(space))
      const parentOf = new Map(space.map((n) => [n.id, n.parent_id]))
      setHeld({
        teamId,
        spaceKey: next.ids.length > 0 ? spaceKey : null,
        ids: next.ids,
        parents: new Map(next.ids.map((id) => [id, parentOf.get(id) ?? null])),
      })
      setRefused(next.refused)
    },
    [nodesOf, held.spaceKey, ids, teamId],
  )
  const clear = useCallback(() => {
    setHeld(emptySelection(teamId))
    setRefused(false)
  }, [teamId])
  return { spaceKey: ids.length > 0 ? held.spaceKey : null, ids, request, clear, refused }
}
