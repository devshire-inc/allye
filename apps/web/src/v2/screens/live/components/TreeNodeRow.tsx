import { cva } from 'class-variance-authority'
import { CrewGlyph } from '@v2/assets/crew'
import { FOCUS_RING } from '@v2/ui/focus'

import { formatDuration } from '../model/format'
import { nodeChips, nodeMeta, nodeStatus, nodeSummary, type NodeStatus } from '../model/summary'
import type { TreeModel, TreeNode, TreeRow } from '../model/tree'
import { DurationCell } from './DurationCell'
import { TASK_GLYPH_PATHS } from './TaskGlyph'
import { TreeChip } from './StepChips'
import { TreeRowItem, type TreeRowContext } from './TreeRows'
import { PixelGlyph, TimeCell } from './TreeParts'
import { DENSITY, STAR_GLYPH, TASK_VIEW, densityOf } from './tree-view'

// One node row of the flight-log tree and, when open, its rows as a nested list (ALY-264 AC-07, AC-08, AC-18,
// AC-19, AC-25, AC-26; LtTreeDesk v149 node rows). The row is a disclosure button (`aria-expanded`, `aria-controls`
// on the nested list); a queued node is not clickable, so it is no button. The button holds no other control (a
// button inside a button is invalid), so a fold never swallows a key click: the keys live in the rows below.
// Caret ▾ open, ▸ folded, · queued; glyph by kind; the short key or phase name; the title when open (and queued),
// else "· <summary>" in mono after the label (AC-19: "<label> · <summary>"); the chips of `nodeChips`; the duration
// of `nodeMeta`, ticking on the shared clock while active. Status, summary, chips and meta come from `summary.ts`.
// ALY-264.16 (AC-32): a node picked in the task filter carries the accent outline (and `data-highlight`) for 2 s,
// queued or not; the timer is the follow hook's.

// Board btnSt: radius 10 is 8; gap, padding and min height by density (`DENSITY.*.node`: 44 `live-tree-node` on
// desktop, 40 `live-tree-node-phone`); the running node is lit (accent border on `as`), a queued one dashed `b`,
// transparent and at .6. On the phone the whole row is the one tap target (AC-09): caret, glyph, label, text, chips.
const box = cva('flex w-full min-w-ay-0 items-center rounded-ay-8 border text-left', {
  variants: {
    status: {
      running: 'border-solid border-ay-a bg-ay-as',
      waiting: 'border-solid border-ay-b bg-ay-p',
      done: 'border-solid border-ay-b bg-ay-p',
      queued: 'border-dashed border-ay-b bg-transparent opacity-60',
    },
  },
  defaultVariants: { status: 'waiting' },
})

/** Glyph colour (board `col`): queued m, running a, a task node its status colour, a done phase g, else t2. */
function glyphColor(node: TreeNode, status: NodeStatus): string {
  if (status === 'queued') return 'text-ay-m'
  if (status === 'running') return 'text-ay-a'
  if (node.taskKey !== null) return TASK_VIEW[node.taskStatus ?? 'todo'].color
  return status === 'done' ? 'text-ay-g' : 'text-ay-t2'
}

const GLYPH_ROLES: Partial<Record<TreeNode['kind'], string>> = { docs: 'navigator', build: 'pilot', review: 'watcher' }

/**
 * The node glyph (board `gl`): the task-status glyph on a node with a task (task and docs nodes), the star on Final
 * gates, the Engineer on Build, the Inspector on Review, the Archivist on a docs node without a task, else the Pathfinder.
 */
function NodeGlyph({ node, className }: { node: TreeNode; className: string }) {
  if (node.taskKey !== null) {
    const view = TASK_VIEW[node.taskStatus ?? 'todo'].glyph
    return <PixelGlyph d={TASK_GLYPH_PATHS[view]} name={view} className={className} />
  }
  if (node.kind === 'gates') return <PixelGlyph d={STAR_GLYPH} name="star" className={className} />
  return <CrewGlyph role={GLYPH_ROLES[node.kind] ?? 'architect'} className={className} />
}

export interface TreeNodeRowProps {
  node: TreeNode
  model: TreeModel
  open: boolean
  /** The node's rows (shown only while open). */
  rows: readonly TreeRow[]
  /** The nested list id (`aria-controls`). */
  listId: string
  /** Picked in the task filter: the accent outline (AC-32). */
  highlight?: boolean
  onToggle: (nodeId: string, open: boolean) => void
  ctx: TreeRowContext
}

export function TreeNodeRow({ node, model, open, rows, listId, highlight = false, onToggle, ctx }: TreeNodeRowProps) {
  const status = nodeStatus(node, model)
  // `node.queued`: nothing to open, also on a done task without steps.
  const queued = status === 'queued' || node.queued === true
  const running = status === 'running'
  const meta = nodeMeta(node, model)
  const chips = nodeChips(node, model, open, ctx.clarity?.live)
  const d = DENSITY[densityOf(ctx.compact)]
  const outline = highlight ? 'outline outline-2 outline-offset-2 outline-ay-a' : ''

  let metaText = null
  if (meta !== null && meta.active) metaText = <DurationCell startIso={meta.startedAt} endIso={null} label="node time" />
  else if (meta !== null && meta.ms !== null) metaText = formatDuration(meta.ms)

  const inner = (
    <>
      <span aria-hidden="true" className={`w-ay-12 shrink-0 font-mono text-ay-sm ${running ? 'text-ay-a' : 'text-ay-m'}`}>
        {queued ? '·' : open ? '▾' : '▸'}
      </span>
      <NodeGlyph node={node} className={glyphColor(node, status)} />
      <span className={`shrink-0 font-mono font-bold ${d.nodeLabel} ${running ? 'text-ay-a' : 'text-ay-t'}`}>{node.label}</span>
      {open || queued ? (
        <span className={`min-w-ay-0 flex-1 truncate ${open ? `${d.nodeTitle} text-ay-t2` : `font-mono ${d.nodeSummary} text-ay-t`}`}>{node.title}</span>
      ) : (
        <span className={`min-w-ay-0 flex-1 truncate font-mono ${d.nodeSummary} text-ay-t`}>{`· ${nodeSummary(node, model)}`}</span>
      )}
      {chips.map((c) => (
        <TreeChip key={c.label} label={c.label} tone={c.tone} dashed={c.dashed} density={densityOf(ctx.compact)} />
      ))}
      <span className={`shrink-0 whitespace-nowrap font-mono tabular-nums ${d.nodeMeta} ${running ? 'text-ay-a' : 'text-ay-m'}`}>{metaText}</span>
    </>
  )

  return (
    <li data-kind="node" data-depth="1" data-node-id={node.id} data-status={status} data-highlight={highlight ? 'true' : undefined}>
      <div className="flex items-start gap-ay-10">
        <TimeCell at={meta?.startedAt ?? null} align="node" compact={ctx.compact} />
        {queued ? (
          <div data-node-head="" className={`${box({ status })} ${d.node} ${outline}`}>
            {inner}
          </div>
        ) : (
          <button
            type="button"
            data-node-head=""
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={() => onToggle(node.id, open)}
            className={`${box({ status })} ${d.node} ${highlight ? outline : FOCUS_RING}`}
          >
            {inner}
          </button>
        )}
      </div>
      {open ? (
        <ul id={listId} aria-label={`${node.label} steps`} className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0 pt-ay-6">
          {rows.map((row) => (
            <TreeRowItem key={row.id} row={row} ctx={ctx} />
          ))}
        </ul>
      ) : null}
    </li>
  )
}
