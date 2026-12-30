import type { ReplayFrame } from '../../../dev/tree-replay'
import { cardStats, flipsHidden, isEnded, sessionChip } from '../../derive'
import { formatDuration, withoutRoleWord } from '../../format'
import { sessionLabel } from '../../session-label'
import { callChips, nodeChips, nodeMeta, nodeSummary, taskNodeCount, taskStatusWord, verbsLine } from '../../summary'
import { mergeTimeline, runTrailEntry, timelineView, type TimelineCrewEntry } from '../../timeline'
import { buildTree, treeRows, type TreeModel, type TreeRowView } from '../../tree'

// Projection of the APP's flight-log model at one replay frame into the golden's row shape (tree-golden.json,
// golden_tree.js): the same real model functions the components call (mergeTimeline, timelineView, buildTree,
// treeRows, runTrailEntry, nodeSummary, nodeChips, nodeMeta, callChips, sessionChip, cardStats, flipsHidden,
// sessionLabel), read the way the components read them (TreeRoot, TreeNodeRow, CallRow, ActivityTrail, TreeRows,
// SessionCard) in follow mode (no manual open state, no expanded trail). Nothing here decides a text: every word comes
// from the model or is the fixed board format of a duration or a fold line.
//
// Documented normalisations (the comparison is semantic, never a weakening):
// - ids are not compared (the board's `nplan`/`c3` against the model's `planning`/step ids);
// - depth: the board indents root rows and node rows alike (rail margin (d-1)*22, so both read depth 1) and a round
//   one level deeper (2); the model's root rows are depth 1, node rows 2 and rows after a round 3: model depth d reads
//   max(1, d - 1);
// - "now" is the frame clock (the board's M.clock): running durations are `now - start`, as the shared clock ticks them;
// - `hidden`: the board exports the text even at 0 flips (where it hides the line); the model's absent line reads as 0.

export interface GoldenRow {
  t: 'root' | 'node' | 'call' | 'task' | 'state' | 'par' | 'round'
  id?: string
  label?: string
  chip?: string
  txt?: string
  open?: boolean
  queued?: boolean
  chips?: string[]
  meta?: string
  role?: string
  desc?: string
  running?: boolean
  trail?: string[]
  more?: string | null
  result?: string | null
  next?: string | null
  fold?: string | null
  par?: boolean
  depth?: number
}

export interface GoldenFrame {
  n: number
  clock: string
  chip: string
  hidden: string
  stats: string
  rows: GoldenRow[]
}

export interface GoldenFile {
  source: string
  sessions: { id: string; label: string; frames: GoldenFrame[] }[]
}

/** The comparable part of a frame: everything but the clock and the row ids. */
export interface FrameView {
  n: number
  chip: string
  hidden: string
  stats: string
  rows: GoldenRow[]
}

/** Golden frame without its ids and clock (the clock is the replay's input, not an output). */
export function goldenView(frame: GoldenFrame): FrameView {
  return { n: frame.n, chip: frame.chip, hidden: frame.hidden, stats: frame.stats, rows: frame.rows.map(({ id: _id, ...row }) => row) }
}

/** Trail lines shown on desktop (ActivityTrail TRAIL_LINES.desk). */
const DESK_TRAIL_LINES = 4

function callRow(entry: TimelineCrewEntry, depth: number, par: boolean, now: number, model: TreeModel): GoldenRow {
  const running = entry.active
  const trail = entry.trail ?? null
  const total = trail === null ? 0 : Math.max(trail.count ?? trail.items.length, trail.items.length)
  const shown = running ? trail?.items.slice(-DESK_TRAIL_LINES) ?? [] : []
  const at = Date.parse(entry.at)
  let meta = ''
  if (running) meta = `running ${formatDuration(now - at)}`
  else if (!entry.startKnown) meta = 'start unknown'
  else if (entry.endedAt !== null) meta = formatDuration(Date.parse(entry.endedAt) - at)
  const { chips, next } = running ? { chips: [], next: null } : callChips(entry, { taskNodeCount: taskNodeCount(model) })
  const result = entry.result ?? entry.template.result
  const line = trail === null ? '' : verbsLine(trail.verbs)
  return {
    t: 'call',
    role: entry.roleLabel,
    desc: entry.start !== null ? withoutRoleWord(entry.start, entry.roleLabel) : withoutRoleWord(entry.template.start, entry.roleLabel),
    running,
    meta,
    trail: shown.map((item, j) => (j === shown.length - 1 ? `>${item.text}` : item.text)),
    more: running && total - shown.length > 0 && shown.length > 0 ? `+${total - shown.length} earlier` : null,
    result: !running && result !== null ? `↳ ${result}` : null,
    chips: chips.map((c) => c.label),
    next: next?.label ?? null,
    fold: !running && total > 0 ? `▸ ${total} actions${line !== '' ? ` · ${line}` : ''}` : null,
    par,
    depth: Math.max(1, depth - 1),
  }
}

function viewRow(view: TreeRowView, model: TreeModel, now: number): GoldenRow {
  switch (view.kind) {
    case 'root':
      throw new Error('root is projected by projectFrame')
    case 'node': {
      const { node, open } = view
      const queued = node.queued === true
      const meta = nodeMeta(node, model)
      let metaText = ''
      if (meta !== null && meta.active) metaText = formatDuration(now - Date.parse(meta.startedAt))
      else if (meta !== null && meta.ms !== null) metaText = formatDuration(meta.ms)
      return {
        t: 'node',
        label: node.label,
        txt: open || queued ? node.title : nodeSummary(node, model),
        open,
        queued,
        chips: nodeChips(node, model, open).map((c) => c.label),
        meta: metaText,
      }
    }
    case 'call':
      return callRow(view.entry, view.depth, view.par, now, model)
    case 'task':
      return { t: 'task', txt: `${view.entry.taskKey}  ${taskStatusWord(view.entry.from)} → ${taskStatusWord(view.entry.to)}` }
    case 'state':
      return { t: 'state', txt: view.text }
    case 'par':
      return { t: 'par', txt: view.text }
    case 'round':
      return { t: 'round', txt: view.text }
  }
}

export interface ProjectedFrame {
  view: FrameView
  model: TreeModel
}

/** The app's frame: the merged entries through the tree model, read as the components read them. */
export function projectFrame(frame: ReplayFrame): ProjectedFrame {
  const { run, page, specs, nowMs } = frame
  const entries = mergeTimeline({ pages: [page], tail: [], run })
  const view = timelineView(entries)
  const model = buildTree({ run, entries: view.rows, specs })
  const rows: GoldenRow[] = [{ t: 'root', label: sessionLabel(run, specs).text, chip: sessionChip(run).label }]
  const flat = treeRows(model, new Map())
  for (const v of flat) if (v.kind === 'node' || (v.kind !== 'root' && v.nodeId !== null)) rows.push(viewRow(v, model, nowMs))
  // FlightTree: the session row (AC-23) after the nodes, then the root state rows.
  const session = runTrailEntry({ pages: [page], run, entries })
  if (session !== null) rows.push(callRow(session, 1, false, nowMs, model))
  for (const v of flat) if (v.kind !== 'root' && v.kind !== 'node' && v.nodeId === null) rows.push(viewRow(v, model, nowMs))

  const stats = cardStats(entries, run.trail)
  const end = run.endedAt !== null ? Date.parse(run.endedAt) : isEnded(run) ? Date.parse(run.lastEventAt) : nowMs
  const flips = flipsHidden(run)
  return {
    model,
    view: {
      n: frame.n,
      chip: sessionChip(run).label,
      hidden: `${flips ?? 0} idle/working flips hidden`,
      stats: [`${stats.calls} crew calls`, stats.actions === null ? null : `${stats.actions} actions`, formatDuration(end - Date.parse(run.startedAt))]
        .filter((p): p is string => p !== null)
        .join(' · '),
      rows,
    },
  }
}
