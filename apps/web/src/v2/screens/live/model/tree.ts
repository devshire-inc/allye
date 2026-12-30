import type { LiveRun, LiveSpec, LiveSpecTask, LiveTaskStatus } from '@/types/live.types'
import { isHousekeeping } from './clarity'
import { isEnded, runSpecKeys, workingOnKey } from './derive'
import { shortKey } from './format'
import { CREW } from './crew-names'
import { GATE_RESULTS, runGates } from './gates'
import { noteLabel } from './note-labels'
import { safeText } from './safe-text'
import { asksCorrection, blockingShort, defaultOpen, gateDisposition, blockingFindings, isBlocking, isClean, isUnsuccessful, reportsGate } from './summary'
import { safeTaskKey, type TimelineCrewEntry, type TimelineEntry, type TimelineMarkEntry, type TimelineTaskEntry } from './timeline'

// Pure flight-log tree of the selected session (ALY-264 AC-07, AC-08, AC-13, AC-14, AC-15, BR-02, BR-04, D-10,
// D-16, D-19, D-21, D-22). It takes the run, the merged timeline entries and the visible specs, never reads the
// clock, and is a function of the final data only: the same entries in any order give the same tree, so a call
// moves between nodes at most once, when its key arrives. Components only render it; KeyPeek keeps the flat entries.
// ALY-264.12 adds the parallel groups (AC-16), the rounds and resumes (AC-17, D-05), the queued nodes (AC-18) and
// the findings bubbled to the node (AC-25), all computed per node from its rows in dispatch order (BR-04).
// ALY-264.13 adds the default open state (AC-26); summaries, node chips and meta are read through `summary.ts`.

export type TreeNodeKind = 'planning' | 'build' | 'task' | 'docs' | 'gates' | 'spec-draft' | 'guide' | 'review' | 'other'

/** Shown on a running call that has no phrase yet (AC-14). */
export const STARTING_TEXT = '▸ starting…'
/** Shown on a running call whose actions so far are all housekeeping (ALY-284 AC-10). */
export const READING_TEXT = '▸ reading the brief…'
/** The title of a task node whose task has none: a row treats it as a missing title (ALY-284 AC-09). */
export const UNTITLED_TASK = 'untitled'

/** One stored step segment (AC-07): the merged crew entry as is. */
export interface TreeCallRow {
  kind: 'call'
  /** The step key (one row per step segment). */
  id: string
  depth: number
  entry: TimelineCrewEntry
  /** `startingText` of the entry: what a running call says before its first visible phrase, else null. */
  starting: string | null
  /** A member of a parallel group of 2+ (AC-16: dashed blue rail); false alone. */
  par: boolean
}

/** "∥ N in parallel" above the first call of a parallel group of 2+ (AC-16), at that call's depth. */
export interface TreeParRow {
  kind: 'par'
  /** `par:${first call id}`. */
  id: string
  depth: number
  /** Start of the group's first call. */
  at: string
  count: number
  text: string
}

/**
 * Opens the nested group of a step segment > 0 (AC-17, D-05) at depth 2; every later row of the node is at depth 3.
 * Text "↻ round N · after <Role> <short>" when a reviewer asked a correction, else "↻ resumed".
 */
export interface TreeRoundRow {
  kind: 'round'
  /** `round:${call id}` of the segment that opens it. */
  id: string
  depth: number
  /** Start of that segment. */
  at: string
  segment: number
  text: string
  /** The reviewer that asked the correction (its returned call), else null ("↻ resumed"). */
  reviewer: TimelineCrewEntry | null
}

/** A task status move (the existing task rows), inside its task node. */
export interface TreeTaskRow {
  kind: 'task'
  id: string
  depth: number
  entry: TimelineTaskEntry
}

export type TreeState = 'waiting_input' | 'error' | 'ended'

/** A session state that means something (AC-15): needs you inside its node; error and ended at the root. */
export interface TreeStateRow {
  kind: 'state'
  id: string
  depth: number
  state: TreeState
  at: string | null
  /** Fixed words plus a note label from the note vocabulary (or "PR #N opened", D-22). */
  text: string
  /** A needs-you row the session has moved on from ("answered · resumed"); false for the other states. */
  answered: boolean
  /**
   * ALY-270 AC-10: this row carries the session's answer slot. One row of a session has it, the newest needs-you row
   * (or the pinned one, `slotRowId`), since requests are session-level and name no step; the key is absent otherwise, so
   * a tree without a request is unchanged.
   */
  answerSlot?: true
}

export type TreeRow = TreeCallRow | TreeTaskRow | TreeStateRow | TreeParRow | TreeRoundRow
/** The rows placed by time; the parallel and round markers are inserted around them. */
type BaseRow = TreeCallRow | TreeTaskRow | TreeStateRow

export interface TreeNode {
  /** Stable: 'planning' | 'build' | 'spec-draft' | 'guide' | 'gates' | 'other' | `task:${KEY}`. */
  id: string
  kind: TreeNodeKind
  /** Phase name, or the task's short key. */
  label: string
  /** Fixed phase title, or the task title. */
  title: string
  taskKey: string | null
  /**
   * Dispatch order (start time), calls before task moves before state rows on equal times, then id; a parallel
   * marker above each group of 2+ and a round marker before each segment > 0 (AC-16, AC-17).
   */
  rows: TreeRow[]
  /** Start of the first row; null while the node has none. */
  startedAt: string | null
  /** Latest call end once every call ended; null while one runs or without calls. */
  endedAt: string | null
  /** No call and no task move yet (AC-18): never opens. Always set by `buildTree`. */
  queued?: boolean
  /**
   * Amber chip of the node row (AC-25, D-20): a returned blocking result with no later round, else a passing gate
   * with MEDIUM+ findings ("1 MEDIUM · disposition"); null without one. Always set by `buildTree`.
   */
  alert?: string | null
  /** AC-26 (`defaultOpen` of summary.ts): running, or waiting while nothing in a live run runs. Always set by `buildTree`. */
  defaultOpen?: boolean
  /**
   * Task nodes: the task's status in the visible spec (a task node is done when its task is); null on the other
   * nodes. Always set by `buildTree`.
   */
  taskStatus?: LiveTaskStatus | null
  /** Its own reports say the phase is over (`planChecked`, `gatesPassed`; Build: every task is built), or that it is not; else unknown. */
  closed?: boolean
  /** The end of the session does not finish it: a reviewer is not satisfied, or tasks are left. */
  unfinished?: boolean
}

export interface TreeModel {
  /** The mode's node set in its order, then "Other" when something has no place. */
  nodes: TreeNode[]
  /** State rows at the root, after the nodes: needs-you rows before any call, errors, then the ended row last. */
  rootRows: TreeStateRow[]
  /** Calls running in the run (crew out); 0 once the run ended (ended beats running). */
  running: number
  /** The run ended (no node ticks or waits any more). */
  ended: boolean
}

export interface BuildTreeInput {
  run: LiveRun
  entries: readonly TimelineEntry[]
  /** The visible specs (snapshot); a spec key of the run missing here has no task nodes. */
  specs: readonly LiveSpec[]
  /** The session shows a request (`answerShowing`): its answer slot goes on the newest needs-you row. */
  requestShowing?: boolean
  /**
   * The needs-you row the slot landed on for this request (AC-19): it stays there while the row exists, because a move
   * remounts the panel and drops its draft. Null or gone: the newest row. The caller holds the pin, per request id.
   */
  slotRowId?: string | null
  /** The clarity layer is on (ALY-284 C-04): a call of housekeeping only reads the brief. */
  clarity?: boolean
}

// ---------------------------------------------------------------------------
// Node sets (D-19) and the role map (D-07, D-10)

type PhaseId = 'planning' | 'build' | 'spec-draft' | 'guide' | 'review' | 'gates'
type NodeSetId = 'launch' | 'blueprint' | 'survey' | 'inspect'

const PHASES: Record<PhaseId, { label: string; title: string }> = {
  planning: { label: 'Planning', title: `${CREW.recon.name} · ${CREW.architect.name}` },
  build: { label: 'Build', title: `${CREW.pilot.name} · all tasks in one go` },
  'spec-draft': { label: 'Spec draft', title: `${CREW.architect.name} · plan check` },
  guide: { label: 'Guide', title: `${CREW.navigator.name} · docs and pages` },
  review: { label: 'Review', title: `${CREW.watcher.name} · ${CREW.shield.name}` },
  gates: { label: 'Final gates', title: `${CREW.shield.name} · ${CREW.watcher.name}` },
}
const BLUEPRINT_PLANNING_TITLE = CREW.recon.name
const OTHER = { label: 'Other', title: 'Steps without a known place' }

const NODE_SETS: Record<string, NodeSetId> = {
  launch: 'launch',
  mission: 'launch',
  repair: 'launch',
  optimize: 'launch',
  shield: 'launch',
  blueprint: 'blueprint',
  dispatch: 'blueprint',
  survey: 'survey',
  inspect: 'inspect',
}

/** Roles placed in a phase whether or not they carry a key (a key whose task has a node wins first, AC-08). */
const ROLE_PHASES: Record<NodeSetId, Record<string, PhaseId>> = {
  launch: { dispatcher: 'planning', recon: 'planning', strategist: 'planning', architect: 'planning', armorer: 'planning' },
  blueprint: {
    armorer: 'planning',
    recon: 'planning',
    architect: 'spec-draft',
    dispatcher: 'spec-draft',
    strategist: 'spec-draft',
    medic: 'spec-draft',
    shield: 'spec-draft',
    optimizer: 'spec-draft',
    watcher: 'spec-draft',
  },
  survey: { armorer: 'planning', recon: 'planning', strategist: 'planning', architect: 'planning', dispatcher: 'guide', navigator: 'guide' },
  // A report only: nothing is built and no gate is given.
  inspect: { watcher: 'review', shield: 'review', recon: 'review' },
}
/** Launch set only: reviewers without a task key are the final gates (D-10), unless they check the plan. */
const KEYLESS_GATES = new Set(['medic', 'shield', 'watcher'])
/** They check the plan too, before anything is built (Bridge 3). No key and no report says which, so the order decides: `buildStart`. */
const PLAN_CHECKERS = new Set(['shield', 'watcher'])

const hasOwn = (map: object, key: string) => Object.prototype.hasOwnProperty.call(map, key)

/** A crew step on a task, or an Engineer, who only works on tasks: the evidence that a run reported as `session` is a mission (LV-152). */
export function hasCrewOnTask(entries: readonly TimelineEntry[]): boolean {
  return entries.some((e) => e.kind === 'crew' && e.role !== null && (e.taskKey !== null || e.role === 'pilot'))
}

const TASK_BUILT: ReadonlySet<LiveTaskStatus> = new Set<LiveTaskStatus>(['in_review', 'done'])

/** The tasks an Engineer builds: all but the docs task, which can wait for the Archivist. */
function buildTasks(tasks: readonly LiveSpecTask[]): LiveSpecTask[] {
  const kept = tasks.filter((t) => t.status !== 'cancelled').sort(byPosition)
  const docs = kept.findLast((t) => /documentation/i.test(t.title))
  return kept.filter((t) => t !== docs)
}

/**
 * When the building began: the first Engineer, or the first task taken. Before that, Infinity: it has not begun. A session that found
 * every task built goes on with an earlier one: -Infinity, also once a correction starts an Engineer.
 */
function buildStart(crew: readonly TimelineCrewEntry[], moves: readonly TimelineTaskEntry[], tasks: readonly LiveSpecTask[]): number {
  const first = new Map<string, TimelineTaskEntry>()
  for (const e of [...moves].sort((a, b) => cmp(ms(a.at), ms(b.at)))) if (!first.has(e.taskKey)) first.set(e.taskKey, e)
  if (tasks.length > 0 && tasks.every((t) => TASK_BUILT.has(first.get(t.key)?.from ?? t.status))) return -Infinity
  const starts = [...crew.filter((e) => e.role === 'pilot'), ...moves.filter((e) => e.to === 'in_progress')].map((e) => ms(e.at))
  return Math.min(Infinity, ...starts)
}

/** The last call of each role: a second look replaces the first. */
function lastByRole(calls: readonly TimelineCrewEntry[], roles: ReadonlySet<string>): TimelineCrewEntry[] {
  const last = new Map<string, TimelineCrewEntry>()
  for (const e of [...calls].sort((a, b) => cmp(ms(a.at), ms(b.at)))) if (e.role !== null && roles.has(e.role)) last.set(e.role, e)
  return [...last.values()]
}

/** The latest end of these calls; a running one has no end yet. */
const lastEnd = (calls: readonly TimelineCrewEntry[]) => Math.max(-Infinity, ...calls.map((e) => (e.active ? Infinity : ms(e.endedAt))))

/**
 * Planning is over before the building starts: the plan of an approved spec (`launch` only; the other modes still ask the owner for a
 * yes that no report shows) was checked without an open finding, after the last change of the Pathfinder. Older missions end it with
 * their Strategist.
 */
function planChecked(calls: readonly TimelineCrewEntry[], mode: string | null | undefined): boolean {
  if (calls.some((e) => e.role === 'strategist' && !e.active && !isUnsuccessful(e))) return true
  const checks = lastByRole(calls, PLAN_CHECKERS)
  const planned = lastEnd(calls.filter((e) => e.role === 'architect'))
  return mode === 'launch' && checks.some((e) => e.role === 'watcher') && checks.every(isClean) && checks.some((e) => ms(e.at) >= planned)
}

/**
 * Final gates are over with the Inspector's approval, every other reviewer's gate, and nothing built after the last review. A gate
 * counts on the report or on the run, where the Commander writes it. A return alone is no approval.
 */
function gatesPassed(calls: readonly TimelineCrewEntry[], crew: readonly TimelineCrewEntry[], onRun: ReadonlySet<string>): boolean {
  const reviews = lastByRole(calls, KEYLESS_GATES)
  // An older Medic has no gate of its own.
  const passed = (e: TimelineCrewEntry) => !e.active && !isBlocking(e) && (reportsGate(e) || onRun.has(e.role ?? '') || (e.role === 'medic' && blockingFindings(e) === null))
  const built = lastEnd(crew.filter((e) => e.role === 'pilot'))
  return reviews.some((e) => e.role === 'watcher') && reviews.every(passed) && reviews.some((e) => ms(e.at) >= built)
}

/**
 * A run the plugin reports as `bridge` uses its mode's set. A run reported as `session` that still has a crew step on
 * a task is a mission whose bind never arrived, so it groups as a launch: the steps themselves are the evidence, and
 * its keyless steps move out of "Other" once the first keyed one arrives (a move at most once, BR-04).
 */
function nodeSetOf(run: LiveRun, crewOnTask: boolean): NodeSetId | null {
  if (run.role !== 'bridge') return crewOnTask ? 'launch' : null
  return typeof run.mode === 'string' && hasOwn(NODE_SETS, run.mode) ? NODE_SETS[run.mode] : 'launch'
}

// ---------------------------------------------------------------------------
// Order

const ms = (iso: string | null | undefined): number => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isNaN(t) ? -Infinity : t
}
const cmp = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1)
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const KIND_RANK: Record<BaseRow['kind'], number> = { call: 0, task: 1, state: 2 }
const rowAt = (row: TreeRow): string | null => (row.kind === 'call' || row.kind === 'task' ? row.entry.at : row.at)
/** Dispatch order, independent of arrival order (BR-04, AC-07). */
const compareRows = (a: BaseRow, b: BaseRow) =>
  cmp(ms(rowAt(a)), ms(rowAt(b))) || KIND_RANK[a.kind] - KIND_RANK[b.kind] || cmpStr(a.id, b.id)

const byPosition = (a: LiveSpecTask, b: LiveSpecTask) => a.position - b.position || cmpStr(a.key, b.key)

/**
 * Spec groups in one fixed order (BR-04): project prefix alphabetical, then the spec number numerically. Never the
 * `specKeys` order, which the API sorts by last touch (D-01) and would swap the nodes on every touch.
 */
function compareSpecKeys(a: string, b: string): number {
  const [pa, na] = splitSpecKey(a)
  const [pb, nb] = splitSpecKey(b)
  return cmpStr(pa, pb) || cmp(na, nb) || cmpStr(a, b)
}
function splitSpecKey(key: string): [string, number] {
  const dash = key.lastIndexOf('-')
  const n = Number(key.slice(dash + 1))
  return [key.slice(0, dash), Number.isFinite(n) ? n : Infinity]
}

// ---------------------------------------------------------------------------
// State entries

/** The raw state of a merged state row (`mergeTimeline` sets it); flips and unknown states are not tree rows. */
const stateOf = (entry: TimelineMarkEntry): TreeState | null => entry.state ?? null

const PR_MAX = 9999999
const validPr = (pr: unknown): pr is number => typeof pr === 'number' && Number.isInteger(pr) && pr >= 1 && pr <= PR_MAX

const MISSION_GATE_TEXT = `mission ${GATE_RESULTS.mission}`

function withNote(head: string, code: string | null): string {
  const label = noteLabel(code)
  return label === null ? head : `${head} · ${label}`
}

function endedText(run: LiveRun, missionGate: boolean): string {
  if (validPr(run.pr)) return `✓ ended · PR #${run.pr} opened${missionGate ? ' · mission complete' : ''}`
  return withNote('✓ ended', run.noteCode)
}

// ---------------------------------------------------------------------------
// Build

const specKeyOf = (taskKey: string) => taskKey.replace(/\.[0-9]+$/, '')

export function hasPhrase(entry: TimelineCrewEntry): boolean {
  const trail = entry.trail
  return (trail != null && (trail.items.length > 0 || (trail.count ?? 0) > 0)) || (entry.progress?.text ?? null) !== null
}

/**
 * What a running call says before its first visible phrase (ALY-284 AC-10). A trail of counts only holds no phrase to
 * judge, so it claims nothing.
 */
export function startingText(entry: TimelineCrewEntry, clarity = false): string | null {
  if (!entry.active) return null
  if (!hasPhrase(entry)) return STARTING_TEXT
  const items = entry.trail?.items ?? []
  return clarity && items.length > 0 && items.every((item) => isHousekeeping(item.text)) ? READING_TEXT : null
}

/**
 * The flight-log tree (AC-07): the mode's node set (D-19; a session without crew work has none), each node's call rows (one per
 * step segment), task moves and needs-you rows in dispatch order, "Other" for what has no place (BR-02), and the
 * error and ended rows at the root.
 */
export function buildTree({ run, entries, specs, requestShowing = false, slotRowId = null, clarity = false }: BuildTreeInput): TreeModel {
  const crew = entries.filter((e): e is TimelineCrewEntry => e.kind === 'crew')
  const moves = entries.filter((e): e is TimelineTaskEntry => e.kind === 'task')

  // Task nodes (AC-13): the tasks of the working-on spec (AC-06: the strong binding, else specKeys[0]), plus every
  // other spec of the run with a call or task move; the groups in spec-key order (BR-04), the tasks by position.
  const workingOn = workingOnKey(run)
  const specKeys = runSpecKeys(run)
  const readable = new Map(specs.map((s) => [s.key, s]))
  const touched = new Set<string>()
  for (const e of [...crew, ...moves]) if (e.taskKey !== null) touched.add(specKeyOf(e.taskKey))
  const candidates = workingOn !== null && !specKeys.includes(workingOn) ? [workingOn, ...specKeys] : specKeys
  const set = nodeSetOf(run, hasCrewOnTask(crew))
  const taskSpecs =
    set === 'launch'
      ? candidates.filter((key) => (key === workingOn || touched.has(key)) && readable.has(key)).sort(compareSpecKeys)
      : []

  const nodes: TreeNode[] = []
  const byId = new Map<string, TreeNode>()
  const add = (n: TreeNode) => {
    nodes.push(n)
    byId.set(n.id, n)
  }
  const phase = (id: PhaseId, title = PHASES[id].title) =>
    add({ id, kind: id, label: PHASES[id].label, title, taskKey: null, taskStatus: null, rows: [], startedAt: null, endedAt: null })

  let docsNodeId: string | null = null
  if (set === 'inspect') phase('review')
  else if (set !== null) phase('planning', set === 'blueprint' ? BLUEPRINT_PLANNING_TITLE : PHASES.planning.title)
  if (set === 'blueprint') phase('spec-draft')
  if (set === 'survey') phase('guide')
  // One Engineer builds all tasks in one call, which has no task key (Bridge 3).
  if (set === 'launch' && crew.some((e) => e.role === 'pilot' && e.taskKey === null)) phase('build')
  for (const key of taskSpecs) {
    // Only task-key shapes become nodes: a malformed key yields no node and no filter tab.
    const tasks = (readable.get(key)?.tasks ?? []).filter((t) => t.status !== 'cancelled' && safeTaskKey(t.key) !== null).sort(byPosition)
    const docs = [...tasks].reverse().find((t) => /documentation/i.test(t.title)) ?? tasks[tasks.length - 1]
    for (const t of tasks) {
      const id = `task:${t.key}`
      if (byId.has(id)) continue
      add({
        id,
        kind: t === docs ? 'docs' : 'task',
        // Server text (D-44): stripped and capped as TaskLine's column line.
        label: safeText(shortKey(t.key), 24),
        title: safeText(t.title, 120, UNTITLED_TASK),
        taskKey: t.key,
        taskStatus: t.status,
        rows: [],
        startedAt: null,
        endedAt: null,
      })
    }
    if (key === workingOn && docs !== undefined) docsNodeId = `task:${docs.key}`
  }
  if (set === 'launch') phase('gates')

  const toBuild = buildTasks(workingOn === null ? [] : (readable.get(workingOn)?.tasks ?? []))
  const built = buildStart(crew, moves, toBuild)
  const rolePhases = set !== null ? ROLE_PHASES[set] : {}
  const taskNodeOf = (taskKey: string | null) => (taskKey !== null && byId.has(`task:${taskKey}`) ? `task:${taskKey}` : null)
  /** AC-08: the key's task node, else the role map, else Other (never the description). */
  const placeCall = (e: TimelineCrewEntry): string | null => {
    const keyed = taskNodeOf(e.taskKey)
    if (keyed !== null) return keyed
    const role = e.role
    if (role === null) return null
    if (hasOwn(rolePhases, role)) return rolePhases[role]
    if (set === 'launch' && e.taskKey === null) {
      if (role === 'pilot') return 'build'
      if (PLAN_CHECKERS.has(role) && ms(e.at) < built && (e.report?.gate ?? null) === null) return 'planning'
      if (KEYLESS_GATES.has(role)) return 'gates'
      if (role === 'navigator') return docsNodeId
    }
    return null
  }

  const other: BaseRow[] = []
  const put = (nodeId: string | null, row: BaseRow) => {
    const target = nodeId !== null ? byId.get(nodeId) : undefined
    if (target !== undefined) target.rows.push(row)
    else other.push(row)
  }

  // Calls in dispatch order, so a needs-you row finds the latest call started before it.
  const calls = crew
    .map((entry): { row: TreeCallRow; nodeId: string | null } => ({
      row: {
        kind: 'call',
        id: entry.stepKey ?? entry.id,
        depth: 2,
        entry,
        starting: startingText(entry, clarity),
        par: false,
      },
      nodeId: placeCall(entry),
    }))
    .sort((a, b) => compareRows(a.row, b.row))
  for (const { row, nodeId } of calls) put(nodeId, row)
  for (const entry of moves) put(taskNodeOf(entry.taskKey), { kind: 'task', id: entry.id, depth: 2, entry })

  // State rows (AC-15).
  const marks = entries
    .filter((e): e is TimelineMarkEntry => e.kind === 'state')
    .flatMap((entry) => {
      const state = stateOf(entry)
      return state === null ? [] : [{ entry, state }]
    })
    .sort((a, b) => cmp(ms(a.entry.at), ms(b.entry.at)) || cmpStr(a.entry.id, b.entry.id))
  const ended = isEnded(run)
  const lastOf = (state: TreeState) => [...marks].reverse().find((m) => m.state === state)
  const liveAsk = !ended && run.state === 'waiting_input' ? lastOf('waiting_input') : undefined
  const liveError = !ended && run.state === 'error' ? lastOf('error') : undefined
  const slotAsk = requestShowing ? (marks.find((m) => m.state === 'waiting_input' && m.entry.id === slotRowId) ?? lastOf('waiting_input')) : undefined
  const rootRows: TreeStateRow[] = []
  for (const { entry, state } of marks) {
    if (state === 'waiting_input') {
      const live = entry === liveAsk?.entry
      const row: TreeStateRow = {
        kind: 'state',
        id: entry.id,
        depth: 2,
        state,
        at: entry.at,
        text: live ? withNote('? needs you', run.noteCode) : '? needs you',
        answered: !live,
        ...(entry === slotAsk?.entry ? { answerSlot: true } : {}),
      }
      const t = ms(entry.at)
      const before = calls.filter((c) => ms(c.row.entry.at) <= t)
      if (before.length === 0) rootRows.push({ ...row, depth: 1 })
      else put(before[before.length - 1].nodeId, row)
    } else if (state === 'error') {
      const live = entry === liveError?.entry
      rootRows.push({ kind: 'state', id: entry.id, depth: 1, state, at: entry.at, text: live ? withNote('✕ error', run.noteCode) : '✕ error', answered: false })
    }
  }
  const endedMark = lastOf('ended')
  if (ended || endedMark !== undefined) {
    const missionGate =
      runGates(run.gates).has('mission') || entries.some((e) => e.kind === 'gate' && e.text.includes(MISSION_GATE_TEXT))
    rootRows.push({
      kind: 'state',
      id: endedMark?.entry.id ?? 'ended',
      depth: 1,
      state: 'ended',
      at: endedMark?.entry.at ?? run.endedAt,
      text: endedText(run, missionGate),
      answered: false,
    })
  }

  if (other.length > 0) {
    add({ id: 'other', kind: 'other', label: OTHER.label, title: OTHER.title, taskKey: null, taskStatus: null, rows: other, startedAt: null, endedAt: null })
  }

  for (const n of nodes) shapeNode(n)
  rootRows.sort((a, b) => Number(a.state === 'ended') - Number(b.state === 'ended') || compareRows(a, b))
  const model: TreeModel = { nodes, rootRows, running: ended ? 0 : crew.filter((e) => e.active).length, ended }
  const crewOf = (n: TreeNode) => n.rows.flatMap((r) => (r.kind === 'call' ? [r.entry] : []))
  for (const n of nodes) {
    if (n.kind === 'planning') {
      n.closed = planChecked(crewOf(n), run.mode)
      n.unfinished = lastByRole(crewOf(n), PLAN_CHECKERS).some((e) => !isClean(e))
    } else if (n.kind === 'gates') {
      n.closed = gatesPassed(crewOf(n), crew, runGates(run.gates))
      n.unfinished = !n.closed
    } else if (n.kind === 'build' && toBuild.length > 0) {
      n.closed = toBuild.every((t) => TASK_BUILT.has(t.status))
      n.unfinished = !n.closed
    }
  }
  for (const n of nodes) n.defaultOpen = defaultOpen(n, model)
  return model
}

// ---------------------------------------------------------------------------
// Groups, rounds, queued and alerts (ALY-264.12)
//
// Results are read from the crew entry's raw report (`report`, enum- and range-checked in `mergeTimeline`) through
// `summary.ts` (the D-20 table), never from a chip label or agent text.

/** End of a call for the parallel rule (AC-16): a running call is out until infinity. */
const callEnd = (r: TreeCallRow) => (r.entry.active ? Infinity : ms(r.entry.endedAt))
const segmentOf = (r: TreeCallRow) => r.entry.segment ?? 0

/** The call that ended last; the later row on an equal end (the list is in dispatch order). */
function latestEnded(list: readonly TreeCallRow[]): TreeCallRow | null {
  return list.reduce<TreeCallRow | null>((best, r) => (best === null || ms(r.entry.endedAt) >= ms(best.entry.endedAt) ? r : best), null)
}

/**
 * Orders a node's rows and adds what depends on all of them (BR-04: a function of the final rows, so the arrival
 * order never matters): times, queued (AC-18), parallel groups (AC-16), rounds and depth (AC-17, D-05), alert
 * (AC-25).
 */
function shapeNode(n: TreeNode): void {
  const base = n.rows.filter((r): r is BaseRow => r.kind === 'call' || r.kind === 'task' || r.kind === 'state').sort(compareRows)
  const calls = base.filter((r): r is TreeCallRow => r.kind === 'call')

  const first = base[0]
  n.startedAt = first !== undefined ? rowAt(first) : null
  const done = calls.length > 0 && calls.every((r) => !r.entry.active)
  n.endedAt = done ? calls.map((r) => r.entry.endedAt).reduce<string | null>((max, e) => (ms(e) > ms(max) ? e : max), null) : null
  n.queued = !base.some((r) => r.kind === 'call' || r.kind === 'task')

  // A step segment > 0 opens a round (never in the docs node, whose Navigator resumes to publish).
  const opens = new Set(n.kind === 'docs' ? [] : calls.filter((r) => segmentOf(r) > 0))

  // Parallel groups: a call joins the open group when it starts before the group's latest end; a round closes it.
  const groupOf = new Map<TreeCallRow, TreeCallRow[]>()
  let group: TreeCallRow[] = []
  let groupEnd = -Infinity
  for (const c of calls) {
    if (group.length > 0 && !opens.has(c) && ms(c.entry.at) < groupEnd) group.push(c)
    else {
      group = [c]
      groupEnd = -Infinity
    }
    groupEnd = Math.max(groupEnd, callEnd(c))
    groupOf.set(c, group)
  }
  for (const c of calls) c.par = (groupOf.get(c)?.length ?? 0) > 1

  /**
   * D-05: the latest reviewer of the node that ended between the previous segment's end and this start; among its
   * parallel group, the one that asked a correction (the latest to end). None: "↻ resumed".
   */
  const roundOf = (c: TreeCallRow): TreeRoundRow => {
    const segment = segmentOf(c)
    // The previous segment of the same agent (D-05), else of the same role.
    const earlier = calls.slice(0, calls.indexOf(c)).reverse()
    const agent = c.entry.agent ?? null
    const prev =
      (agent !== null ? earlier.find((r) => r.entry.agent === agent && segmentOf(r) === segment - 1) : undefined) ??
      earlier.find((r) => r.entry.role === c.entry.role && segmentOf(r) === segment - 1)
    const from = prev !== undefined ? ms(prev.entry.endedAt) : -Infinity
    const to = ms(c.entry.at)
    const inWindow = (r: TreeCallRow) => {
      const end = ms(r.entry.endedAt)
      return r !== c && !r.entry.active && r.entry.role !== c.entry.role && end >= from && end <= to
    }
    const last = latestEnded(calls.filter(inWindow))
    const peers = last === null ? [] : (groupOf.get(last) ?? [last]).filter(inWindow)
    const reviewer = latestEnded(peers.filter((r) => asksCorrection(r.entry)))
    let text = '↻ resumed'
    if (reviewer !== null) {
      const short = blockingShort(reviewer.entry)
      text = `↻ round ${segment + 1} · after ${reviewer.entry.roleLabel}${short !== null ? ` ${short}` : ''}`
    }
    return { kind: 'round', id: `round:${c.id}`, depth: 2, at: c.entry.at, segment, text, reviewer: reviewer?.entry ?? null }
  }

  // Every row from the first round on is one level deeper; the markers go right above their call.
  const firstOpen = base.findIndex((r) => r.kind === 'call' && opens.has(r))
  const lastOpen = base.reduce((last, r, i) => (r.kind === 'call' && opens.has(r) ? i : last), -1)
  const rows: TreeRow[] = []
  base.forEach((r, i) => {
    r.depth = firstOpen >= 0 && i >= firstOpen ? 3 : 2
    if (r.kind === 'call') {
      if (opens.has(r)) rows.push(roundOf(r))
      const g = groupOf.get(r) ?? []
      if (g.length > 1 && g[0] === r) {
        rows.push({ kind: 'par', id: `par:${r.id}`, depth: r.depth, at: r.entry.at, count: g.length, text: `∥ ${g.length} in parallel` })
      }
    }
    rows.push(r)
  })
  n.rows = rows

  // AC-25: a returned blocking result with no later round, else a passing gate with MEDIUM+ findings.
  const blocked = base.find((r, i): r is TreeCallRow => r.kind === 'call' && !r.entry.active && i >= lastOpen && isBlocking(r.entry))
  if (blocked !== undefined) {
    n.alert = blockingShort(blocked.entry)
    return
  }
  const gate = calls.find((r) => gateDisposition(r.entry) !== null)
  n.alert = gate !== undefined ? gateDisposition(gate.entry) : null
}

// ---------------------------------------------------------------------------
// The node of the answer slot (ALY-270 AC-10)

const hasSlot = (row: TreeRow) => row.kind === 'state' && row.answerSlot === true

/** The id of the row carrying the answer slot (the pin for the next build); null without one. */
export function slotRowOf(model: TreeModel): string | null {
  return (model.nodes.flatMap((n) => n.rows).find(hasSlot) ?? model.rootRows.find(hasSlot))?.id ?? null
}

/**
 * The node to show open for its answer slot, so the panel is reachable: the one holding the slot, when its default
 * folds it and `open` has no manual state for it (a manual fold wins). Separate from `defaultOpen` because that one
 * also says what follow mode keeps in view, and a slot moves no scroll.
 */
export function slotNodeToOpen(model: TreeModel, open: ReadonlyMap<string, boolean>): string | null {
  const node = model.nodes.find((n) => n.rows.some(hasSlot))
  return node === undefined || node.defaultOpen === true || open.has(node.id) ? null : node.id
}

// ---------------------------------------------------------------------------
// Flattened view

export type TreeRowView =
  | { kind: 'root'; id: 'root'; depth: 0 }
  | { kind: 'node'; id: string; depth: 1; node: TreeNode; open: boolean }
  | (TreeRow & { nodeId: string | null })

/**
 * Rows to render, top to bottom: the root (depth 0), each node (depth 1) followed by its rows when open (depth 2;
 * a round adds one level later, so never deeper than 3), then the root state rows (depth 1). `open` holds the
 * manual open states by node id; without one a node uses its `defaultOpen` (folded when unset); a queued node
 * never opens.
 */
export function treeRows(model: TreeModel, open: ReadonlyMap<string, boolean>): TreeRowView[] {
  const out: TreeRowView[] = [{ kind: 'root', id: 'root', depth: 0 }]
  for (const node of model.nodes) {
    const isOpen = node.queued !== true && (open.get(node.id) ?? node.defaultOpen ?? false)
    out.push({ kind: 'node', id: node.id, depth: 1, node, open: isOpen })
    if (isOpen) for (const row of node.rows) out.push({ ...row, nodeId: node.id })
  }
  for (const row of model.rootRows) out.push({ ...row, nodeId: null })
  return out
}
