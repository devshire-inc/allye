import { captainElapsed, captainHeadline, captainNoEnd, isHousekeeping, type Clarity, type ClarityLine } from '../../clarity'
import type { FinishModel } from '../../clarity-finish'
import { snapshotClarity } from '../../clarity-snapshot'
import { treeClarity } from '../../clarity-tree'
import { cardStats, isEnded, sessionChip } from '../../derive'
import { formatDuration, shortKey, withoutRoleWord } from '../../format'
import { runGates } from '../../gates'
import { sessionLabel } from '../../session-label'
import { callChips, nodeChips, nodeMeta, nodeSummary, taskNodeCount, taskStatusWord, verbsLine } from '../../summary'
import { mergeTimeline, timelineView, type TimelineCrewEntry } from '../../timeline'
import { buildTree, treeRows, type TreeModel, type TreeRowView } from '../../tree'
import type { ClarityFrame, GoldenCard, GoldenFrame, GoldenRow, GoldenStrip } from './driver'

// The app at one frame of the clarity golden, in the golden's row shape: the real model functions the components call, read the way
// they read them (TreeRoot, CaptainCard, FinishNode, TreeNodeRow, CallRow, ActivityTrail, SessionCard, FleetCard, JumpPill) in follow
// mode, with Detailed Live on. Nothing here decides a text: every word comes from the model, or is the fixed format a component wraps
// around it. `model/__tests__/board-replay/project.ts` is the same reading for the v149 boards, with the clarity layer off.

export type Density = 'desk' | 'phone'

/** What a frame compares: everything but the clock, the ids and the other session on the strip. */
export interface ClarityView {
  n: number
  chip: string
  stats: string
  card: GoldenCard
  strip: GoldenStrip
  jump: string
  rows: GoldenRow[]
}

const CAPTAIN_LINES: Record<Density, number> = { desk: 3, phone: 2 }
const CALL_LINES: Record<Density, number> = { desk: 4, phone: 3 }

/** Reads as the CaptainElapsed leaf: a replay's fixed time, nothing without a line or for a command with no end reported. */
function elapsedText(c: Clarity, now: number): string {
  if (captainHeadline(c, now) === null || captainNoEnd(c, now)) return ''
  return formatDuration(captainElapsed(c, now))
}

const marked = (lines: readonly ClarityLine[]) => lines.map((line, j) => (j === lines.length - 1 ? `>${line.text}` : line.text))

function subLine(c: Clarity): string {
  const count = c.trailCount ?? 0
  if (c.ended) return ''
  if (c.crewOut === 0) return count > 0 ? `${count} actions so far` : ''
  return `crew out ${c.crewOut}:  ${c.crewLines.map(({ role, line }) => `${role} · ${line}`).join('   ')}`
}

function captainRow(c: Clarity, now: number, density: Density): GoldenRow {
  const live = !c.ended
  return {
    t: 'cap',
    title: 'Commander',
    pinned: true,
    live,
    chip: c.word,
    headline: live ? captainHeadline(c, now) : null,
    elapsed: live ? elapsedText(c, now) : '',
    position: c.position,
    left: c.leftText,
    taskTitle: c.title,
    pips: [...c.pips],
    trail: live ? marked(c.lines.slice(-CAPTAIN_LINES[density])) : [],
    sub: subLine(c),
    fold: c.ended && c.lines.length > 0 ? `▸ ${Math.max(c.trailCount ?? 0, c.lines.length)} Commander actions` : null,
  }
}

function finishRows(f: FinishModel, now: number, density: Density): GoldenRow[] {
  const first = f.lines[0]
  const listed = first !== undefined
  let meta = ''
  if (listed) meta = formatDuration(f.durationMs ?? now - Date.parse(first.at))
  const node: GoldenRow = { t: 'node', label: 'Finish', txt: f.text, open: listed, queued: !listed, chips: [f.chip.label], meta }
  if (!listed) return [node]
  const list: GoldenRow = {
    t: 'cap',
    title: 'Commander',
    pinned: false,
    live: f.live,
    chip: null,
    headline: null,
    elapsed: '',
    position: null,
    left: null,
    taskTitle: null,
    pips: null,
    trail: f.live ? marked(f.lines.slice(-CAPTAIN_LINES[density])) : [],
    sub: '',
    fold: f.live ? null : `▸ ${f.lines.length} Commander actions`,
  }
  return [node, list]
}

function callRow(entry: TimelineCrewEntry, starting: string | null, now: number, model: TreeModel, titles: ReadonlyMap<string, string>, density: Density): GoldenRow {
  const running = entry.active
  const trail = entry.trail ?? null
  const items = trail?.items ?? []
  const total = trail === null ? 0 : Math.max(trail.count ?? items.length, items.length)
  const visible = running ? items.filter((item) => !isHousekeeping(item.text)) : items
  const shown = running ? visible.slice(-CALL_LINES[density]) : []
  const earlier = total - (items.length - visible.length) - shown.length
  const at = Date.parse(entry.at)
  let meta = ''
  if (running) meta = `running ${formatDuration(now - at)}`
  else if (!entry.startKnown) meta = 'start unknown'
  else if (entry.endedAt !== null) meta = formatDuration(Date.parse(entry.endedAt) - at)
  const { chips, next } = running ? { chips: [], next: null } : callChips(entry, { taskNodeCount: taskNodeCount(model) })
  const result = entry.result ?? entry.template.result
  const line = trail === null ? '' : verbsLine(trail.verbs)
  const title = entry.taskKey === null ? undefined : titles.get(entry.taskKey)
  let desc = entry.start !== null ? withoutRoleWord(entry.start, entry.roleLabel) : withoutRoleWord(entry.template.start, entry.roleLabel)
  if (entry.taskKey !== null && title !== undefined) desc = `${shortKey(entry.taskKey)} · ${title}`
  return {
    t: 'call',
    role: entry.roleLabel,
    desc,
    running,
    meta,
    trail: shown.map((item, j) => (j === shown.length - 1 ? `>${item.text}` : item.text)),
    more: running && earlier > 0 && shown.length > 0 ? `+${earlier} earlier` : null,
    wait: starting,
    result: !running && result !== null ? `↳ ${result}` : null,
    chips: chips.map((c) => c.label),
    next: next?.label ?? null,
    fold: !running && total > 0 ? `▸ ${total} actions${line !== '' ? ` · ${line}` : ''}` : null,
  }
}

function viewRow(view: TreeRowView, model: TreeModel, now: number, live: readonly string[], titles: ReadonlyMap<string, string>, density: Density): GoldenRow {
  switch (view.kind) {
    case 'root':
      throw new Error('the root is projected by the frame')
    case 'node': {
      const { node, open } = view
      const queued = node.queued === true
      const meta = nodeMeta(node, model)
      let metaText = ''
      if (meta !== null && meta.active) metaText = formatDuration(now - Date.parse(meta.startedAt))
      else if (meta !== null && meta.ms !== null) metaText = formatDuration(meta.ms)
      return { t: 'node', label: node.label, txt: open || queued ? node.title : nodeSummary(node, model), open, queued, chips: nodeChips(node, model, open, live).map((c) => c.label), meta: metaText }
    }
    case 'call':
      return callRow(view.entry, view.starting, now, model, titles, density)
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
  view: ClarityView
  clarity: Clarity
}

export function projectFrame(frame: ClarityFrame, density: Density): ProjectedFrame {
  const { run, page, specs, nowMs } = frame
  const entries = mergeTimeline({ pages: [page], tail: [], run })
  const tree = treeClarity({ run, entries, specs, pages: [page], detailedLive: true })
  if (tree === null) throw new Error(`session ${run.shortId} is no mission at frame ${frame.n}`)
  const { clarity: c, finish } = tree
  const model = buildTree({ run, entries: timelineView(entries).rows, specs, clarity: true })
  const titles = new Map(model.nodes.flatMap((node) => (node.taskKey === null ? [] : [[node.taskKey, node.title] as const])))

  const flat = treeRows(model, new Map())
  const chip = sessionChip(run, c.stageShort).label
  const rows: GoldenRow[] = [{ t: 'root', label: sessionLabel(run, specs).text, chip }, captainRow(c, nowMs, density)]
  for (const v of flat) if (v.kind === 'node' || (v.kind !== 'root' && v.nodeId !== null)) rows.push(viewRow(v, model, nowMs, c.live, titles, density))
  rows.push(...finishRows(finish, nowMs, density))
  for (const v of flat) if (v.kind !== 'root' && v.kind !== 'node' && v.nodeId === null) rows.push(viewRow(v, model, nowMs, c.live, titles, density))

  const stats = cardStats(entries, run.trail)
  const end = run.endedAt !== null ? Date.parse(run.endedAt) : isEnded(run) ? Date.parse(run.lastEventAt) : nowMs
  const gates = runGates(run.gates)
  const strip = snapshotClarity({ run, specs, detailedLive: true })
  const headline = strip === null || strip.crewOut > 0 ? null : captainHeadline(strip, nowMs)
  const tasks = specs[0].tasks
  return {
    clarity: c,
    view: {
      n: frame.n,
      chip,
      stats: [`${stats.calls} crew calls`, stats.actions === null ? null : `${stats.actions} actions`, formatDuration(end - Date.parse(run.startedAt))].filter((p): p is string => p !== null).join(' · '),
      card: {
        now: c.position,
        left: c.leftText ?? '',
        title: c.title ?? '',
        gates: (['shield', 'watcher', 'mission'] as const).map((name) => `${gates.has(name) ? '✓' : '○'} ${name}`),
      },
      strip: {
        label: sessionLabel(run, specs).text,
        chip: sessionChip(run, strip?.stageShort).label,
        now: strip?.position == null ? null : `▸ ${strip.position}${headline === null ? '' : ` · ${headline}`}`,
        level: `${tasks.filter((t) => t.status === 'done').length}/${tasks.length}`,
      },
      jump: c.solo ? '↑ jump to Commander' : '↓ jump to active',
      rows,
    },
  }
}

/** The golden frame at one density: the phone's rows replace the desk's by id, and the strip keeps the selected session. */
export function goldenView(frame: GoldenFrame, label: string, density: Density): ClarityView {
  const phone = new Map((density === 'phone' ? (frame.phone?.rows ?? []) : []).map((row) => [row.id, row]))
  const strip = frame.strip.find((s) => s.label === label)
  if (strip === undefined) throw new Error(`no strip card for ${label} at frame ${frame.n}`)
  return {
    n: frame.n,
    chip: frame.chip,
    stats: frame.stats,
    card: frame.card,
    strip,
    jump: frame.jump,
    rows: frame.rows.map((row) => {
      const { id: _id, ...rest } = phone.get(row.id) ?? row
      return rest
    }),
  }
}
