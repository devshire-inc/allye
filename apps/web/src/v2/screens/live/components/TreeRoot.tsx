import { useId, type RefObject } from 'react'
import { CrewGlyph } from '@v2/assets/crew'

import type { LiveRun, LiveSpec } from '@/types/live.types'
import type { Clarity } from '../model/clarity'
import type { FinishModel } from '../model/clarity-finish'
import { sessionChip } from '../model/derive'
import { rowDeviceName } from '../model/devices'
import { safeText } from '../model/safe-text'
import { sessionLabel } from '../model/session-label'
import { treeRows, type TreeCallRow, type TreeModel, type TreeNode, type TreeRow } from '../model/tree'
import { CaptainCard } from './CaptainCard'
import { FinishNode } from './FinishNode'
import { SessionStateBadge } from './SessionStateBadge'
import { TimeCell } from './TreeParts'
import { TreeNodeRow } from './TreeNodeRow'
import { TreeRowItem, type TreeRowContext } from './TreeRows'
import { DENSITY, densityOf } from './tree-view'

// The flight-log tree (ALY-264 AC-07, AC-08, AC-09, AC-12, D-10, D-16, D-21; LtTreeDesk and LtTreePhone v149, one
// renderer at two densities, `tree-view.ts` DENSITY): a list "Flight log" whose
// one item is the session root (glyph, the session label with the short id small beside it, the sub line and the
// session chip), holding a nested list of the node rows (each with its own nested list of rows while open) and the
// root state rows. It renders the pure `buildTree` model through `treeRows` (open state: the manual map, else the
// node's default) and is not capped (D-16: no earlier-steps collapse). A session without crew calls shows its run
// trail as the "Session" call row under the root, before the root state rows (ALY-264 AC-23, `runTrailEntry`). A mission
// session has the pinned Captain card right after the root, outside the row list (ALY-284 AC-12, D-03), no such row,
// and the Finish node after the node rows, before the root state rows (AC-17; not a model node, C-05).
//
// Why a Live-local renderer and not `@v2/patterns` Tree (AGENTS D-17): Tree is the KB's ARIA tree with drag and drop,
// selection, roving focus, virtualization and its own polite live regions, and takes a flat list of uniform rows.
// The flight log has none of those intents (nothing moves or is selected), mixes five row shapes under a node, and
// Live allows exactly one live region (AttentionAnnouncer); disclosure buttons in nested lists are the simpler fit.

export interface FlightTreeProps {
  run: LiveRun
  specs: readonly LiveSpec[]
  model: TreeModel
  /** Manual open states by node id (component state of the session view). */
  open: ReadonlyMap<string, boolean>
  onToggle: (nodeId: string, open: boolean) => void
  ctx: TreeRowContext
  /** The session row with the run trail (AC-23), only for a run without crew calls; else null. */
  sessionRow?: TreeCallRow | null
  /** The node a task pick highlights for 2 s (ALY-264.16, AC-32), else null. */
  highlightId?: string | null
  /** The Captain card of a mission session (ALY-284 AC-12), else null. */
  captain?: { clarity: Clarity; pinnedRef: RefObject<HTMLDivElement | null>; onAnswer?: () => void } | null
  /** The Finish node of a mission session (ALY-284 AC-17), else null. */
  finish?: FinishModel | null
}

/** "<agent> · bridge <mode> · <device>" (board `rootSub`; "session" for a plain session). */
function rootSub(run: LiveRun): string {
  const role = run.role === 'bridge' ? (run.mode ? `bridge ${safeText(run.mode)}` : 'bridge') : 'session'
  return [safeText(run.agentKind), role, rowDeviceName(run.deviceName)].join(' · ')
}

interface NodeGroup {
  node: TreeNode
  open: boolean
  rows: TreeRow[]
}

export function FlightTree({ run, specs, model, open, onToggle, ctx, sessionRow = null, highlightId = null, captain = null, finish = null }: FlightTreeProps) {
  const baseId = useId()
  const label = sessionLabel(run, specs)
  const d = DENSITY[densityOf(ctx.compact)]

  // Group the flat view: each node with its open rows, then the root state rows.
  const groups: NodeGroup[] = []
  const rootRows: TreeRow[] = []
  for (const view of treeRows(model, open)) {
    if (view.kind === 'root') continue
    if (view.kind === 'node') groups.push({ node: view.node, open: view.open, rows: [] })
    else if (view.nodeId !== null && groups.length > 0) groups[groups.length - 1].rows.push(view)
    else rootRows.push(view)
  }

  return (
    <ul aria-label="Flight log" className="m-ay-0 flex list-none flex-col p-ay-0">
      <li data-kind="root" data-depth="0">
        <div className="flex items-center gap-ay-10 pb-ay-4 pt-ay-6">
          <TimeCell at={run.startedAt} compact={ctx.compact} />
          <span className={`flex shrink-0 items-center justify-center rounded-ay-8 bg-ay-p text-ay-a ring-1 ring-ay-b2 ${d.rootBox}`}>
            <CrewGlyph role="mothership" />
          </span>
          <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-2">
            <span className="flex min-w-ay-0 items-center gap-ay-8">
              {/* Root label 15 semibold (text-ay-lg; phone 14, text-ay-base), the short id mono 10.5 muted (text-ay-xs). */}
              <span data-root-label="" data-label-source={label.source} className={`min-w-ay-0 truncate font-semibold text-ay-t ${d.rootLabel}`}>
                {label.text}
              </span>
              <span className="shrink-0 font-mono text-ay-xs text-ay-m">{label.shortId}</span>
            </span>
            <span className="truncate font-mono text-ay-xs text-ay-m">{rootSub(run)}</span>
          </div>
          <SessionStateBadge chip={sessionChip(run, captain?.clarity.stageShort)} look="chip" />
        </div>
        {captain !== null ? <CaptainCard runId={run.id} clarity={captain.clarity} compact={ctx.compact} motion={ctx.motion} pinnedRef={captain.pinnedRef} needsYou={run.state === 'waiting_input'} onAnswer={captain.onAnswer} /> : null}
        {groups.length > 0 || rootRows.length > 0 || sessionRow !== null || finish !== null ? (
          <ul aria-label="Phases and tasks" className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0 pt-ay-6">
            {groups.map((g) => (
              <TreeNodeRow
                key={g.node.id}
                node={g.node}
                model={model}
                open={g.open}
                rows={g.rows}
                listId={`${baseId}-${g.node.id}`}
                highlight={g.node.id === highlightId}
                onToggle={onToggle}
                ctx={ctx}
              />
            ))}
            {finish !== null ? <FinishNode finish={finish} compact={ctx.compact} motion={ctx.motion} /> : null}
            {sessionRow !== null ? <TreeRowItem row={sessionRow} ctx={ctx} /> : null}
            {rootRows.map((row) => (
              <TreeRowItem key={row.id} row={row} ctx={ctx} />
            ))}
          </ul>
        ) : null}
      </li>
    </ul>
  )
}
