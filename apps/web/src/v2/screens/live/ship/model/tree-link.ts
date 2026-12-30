import { timelineView, type TimelineCrewEntry } from '../../model/timeline'
import { buildTree, type TreeModel } from '../../model/tree'
import type { ShipInput } from './ship-events'

// From the ship to the flight log (ALY-267 D-22, contract 10). The tree is the one `Timeline` builds and a call's node is
// the node that holds its row, so the placement rule stays in `buildTree`, and there is no second one to drift.

export interface TreeLink {
  nodeId: string
  /** "↻ round N · after <reviewer>" of the segment; null when no reviewer asked for it. */
  round: string | null
}

/** The session's tree, from the same rows as `Timeline`. */
export function shipTree({ run, entries, specs }: ShipInput): TreeModel {
  return buildTree({ run, entries: timelineView(entries).rows, specs })
}

/** Where the call is in the tree; null when the tree does not hold it. */
export function treeLinkOf(tree: TreeModel, entry: TimelineCrewEntry): TreeLink | null {
  const id = entry.stepKey ?? entry.id
  for (const node of tree.nodes) {
    if (!node.rows.some((row) => row.kind === 'call' && row.id === id)) continue
    const round = node.rows.find((row) => row.kind === 'round' && row.id === `round:${id}`)
    return { nodeId: node.id, round: round?.kind === 'round' && round.reviewer !== null ? round.text : null }
  }
  return null
}
