// Dev-only demo data (ALY-259 D-45): the four sample sessions of the timeline boards LtDesk
// and LtPhone, turned into Live contract
// snapshots and events pages. Pure and deterministic: demoScenario(steps, nowMs) depends on nothing else. Each
// session replays its board sequence (`seq`: s = crew start, p = progress line, e = end or a one-off row) up to
// its step; every time is the board's clock time, placed relative to `nowMs` (the board "now" is DEMO_NOW_CLOCK).
// Keys and titles are the boards' samples; every other string is synthetic. Imported only from screens/live/dev.
import type { HookDevice } from '@/services/hook-credentials.service'
import type {
  LiveChecks,
  LiveEvent,
  LiveEventsPage,
  LiveFindings,
  LiveNextStep,
  LiveRun,
  LiveSnapshot,
  LiveSpec,
  LiveStepGate,
  LiveSubagent,
  LiveSubagentRole,
  LiveTaskStatus,
  LiveTrail,
} from '@/types/live.types'

/** The board's selected session (LtDesk default) and the one the harness replays. */
export const DEMO_MAIN_SESSION = '7f3a'
/** The board clock time the harness load time stands for (after every row the default steps show). */
export const DEMO_NOW_CLOCK = '14:53:00'
/** Events page size of the stubbed endpoint when the caller passes no limit (the hook asks for 50). */
export const DEMO_PAGE_SIZE = 50

type Phase = 's' | 'p' | 'e'

interface ChipFields {
  checks?: LiveChecks
  findings?: LiveFindings
  attempt?: number
  next?: LiveNextStep
  gate?: LiveStepGate
}

interface CrewItem {
  id: string
  kind: 'crew'
  role: LiveSubagentRole
  task: string | null
  /** End clock time and duration as drawn; the start is end minus duration. */
  te: string
  dur: string
  /** START as drawn (the board shows the dispatch description without its "Role KEY:" prefix). */
  desc: string
  progress: readonly string[]
  summary: string
  tool: string | null
  outcome: 'pass' | 'blocked'
  chips: ChipFields
}

interface TaskItem {
  id: string
  kind: 'task'
  task: string
  from: LiveTaskStatus
  to: LiveTaskStatus
  ts: string
}

interface MarkItem {
  id: string
  kind: 'bind' | 'state' | 'gate'
  ts: string
  taskKey?: string
  state?: string
  noteCode?: string
  gate?: string
}

type Item = CrewItem | TaskItem | MarkItem

interface SessionDef {
  shortId: string
  runId: string
  agentKind: string
  role: 'bridge' | 'session'
  mode: string | null
  device: string
  specKeys: readonly string[]
  /** Board default step (`start` after the generator's expansion). */
  start: number
  /** Board sequence, expanded: `<item id><phase>`. */
  seq: readonly string[]
  items: readonly Item[]
  /** Run-level tool and phrase while the session works with no crew out (board `tick`): the run trail (AC-23). */
  tick?: { tool: string; activity: string }
}

const ZERO: LiveFindings = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }

/** A trail of phrases, one per second from `fromMs` (a `live.tool` push appends them, ALY-264 D-02). */
const phraseTrail = (phrases: readonly string[], fromMs: number): LiveTrail => ({
  items: phrases.map((text, i) => ({ at: new Date(fromMs + (i + 1) * 1000).toISOString(), text })),
  verbs: [],
  count: phrases.length,
})

const crew = (
  id: string,
  role: LiveSubagentRole,
  task: string | null,
  te: string,
  dur: string,
  desc: string,
  progress: readonly string[],
  summary: string,
  tool: string | null,
  chips: ChipFields,
  outcome: 'pass' | 'blocked' = 'pass',
): CrewItem => ({ id, kind: 'crew', role, task, te, dur, desc, progress, summary, tool, outcome, chips })
const move = (id: string, task: string, from: LiveTaskStatus, to: LiveTaskStatus, ts: string): TaskItem => ({ id, kind: 'task', task, from, to, ts })
const bind = (id: string, ts: string, taskKey: string): MarkItem => ({ id, kind: 'bind', ts, taskKey })
const state = (id: string, ts: string, value: string, noteCode?: string): MarkItem => ({ id, kind: 'state', ts, state: value, noteCode })
const gate = (id: string, ts: string, value: string): MarkItem => ({ id, kind: 'gate', ts, gate: value })

const seq = (s: string) => s.trim().split(/\s+/)

// ---------------------------------------------------------------------------
// The boards' sessions (data.py S1..S4 with the TEXTS of Detailed Live). Chips: the board's chip as the field
// that produces it (plan decision d); a count chip the contract dropped (D-53) stays the outcome chip.

const S1: readonly Item[] = [
  bind('a0', '13:41', 'DEM-103'),
  crew('a1', 'armorer', null, '13:42', '38s', 'Armorer: preflight for /bridge mission DEM-103 DEM-105',
    ['Checking the Allye connection and team', 'Checking bun, vitest and the worktree'],
    'Ready: MCP connected, hooks paired, bun 1.4.3, worktree wt/DEM-103 clean', null, { next: 'mothership' }),
  crew('a2', 'strategist', null, '13:47', '4m 51s', 'Strategist: slice DEM-103 and DEM-105 into a validated DAG',
    ['Reading the spec anchors and the code guide', 'Checking cross-slice contracts'],
    '13 slices in 4 frontiers; 103.3 and 105.2 can run in parallel', null, { next: 'mothership' }),
  crew('a3', 'pilot', 'DEM-103.1', '13:56', '9m 02s', 'extend the shared Tree pattern for the shelf tree',
    ['Writing the depth-8 indent test', 'Running related vitest suites'],
    'Tree pattern gains depth-8 indent, box/item glyph and collapse-all; 6 tests added', null, { next: 'reviewers' }),
  crew('a4', 'copilot', 'DEM-103.1', '13:58', '1m 40s', 'rerun the slice verify commands', ['Rerunning vitest related for Tree'],
    'All 4 verify commands match the Pilot’s exit codes; no out-of-scope files', null, { checks: { ok: 4, run: 4 }, next: 'reviewers' }),
  move('a5', 'DEM-103.1', 'in_review', 'done', '13:59'),
  move('a6', 'DEM-103.2', 'in_review', 'done', '14:01'),
  bind('b0', '14:02', 'DEM-103.3'),
  move('b1', 'DEM-103.3', 'todo', 'in_progress', '14:02'),
  crew('b2', 'pilot', 'DEM-103.3', '14:09', '7m 12s', 'replace the desktop list pane with the tree',
    ['Writing the failing tree pane test', 'Replacing ShelfListPane with ShelfTreePane', 'Adjusting the old list pane tests', 'Running related vitest suites'],
    'Desktop tree with virtualization; list pane removed; 27 old tests adjusted', 'Edit', { next: 'reviewers' }),
  move('b3', 'DEM-103.3', 'in_progress', 'in_review', '14:09'),
  crew('b4', 'copilot', 'DEM-103.3', '14:11', '1m 52s', 'recheck the slice in the real checkout',
    ['Running related vitest suites', 'Comparing touched paths with the slice scope'],
    '5 of 5 verify commands match; touched paths inside the slice scope', 'Bash', { checks: { ok: 5, run: 5 }, next: 'reviewers' }),
  crew('b5', 'medic', 'DEM-103.3', '14:15', '3m 30s', 'review tests and regression risk',
    ['Reviewing the tree pane tests', 'Checking keyboard focus after Move to', 'Reviewing the tree diff'],
    '1 MEDIUM: focus does not return to ⋯ after Move to closes', 'Read', { findings: { ...ZERO, medium: 1 }, next: 'pilot_correction' }, 'blocked'),
  crew('b6', 'pilot', 'DEM-103.3', '14:19', '3m 41s', 'round 2: return focus to ⋯ after Move to',
    ['Writing the focus-return test', 'Running related vitest suites'],
    'Focus returns to the row ⋯ button; 1 test added', 'Edit', { attempt: 1, next: 'reviewers' }),
  crew('b7', 'pilot', 'DEM-105.2', '14:31', '14m 40s', 'derive the invoice theme from the shop tokens',
    ['Mapping --ay-* tokens to themeVariables', 'Writing the 26-theme snapshot test', 'Running related vitest suites'],
    'Invoice theme built from shop tokens for all 26 themes; no colour literals', 'Write', { next: 'reviewers' }),
  move('b8', 'DEM-105.2', 'todo', 'in_progress', '14:16'),
  crew('b9', 'copilot', 'DEM-103.3', '14:21', '1m 38s', 'round 2: recheck the fix', ['Running related vitest suites'],
    '5 of 5 verify commands match after the fix', 'Bash', { checks: { ok: 5, run: 5 }, next: 'reviewers' }),
  crew('b10', 'medic', 'DEM-103.3', '14:23', '2m 10s', 'round 2: confirm the MEDIUM is fixed', ['Rechecking focus return after Move to'],
    'MEDIUM fixed and covered by a test; no new findings', 'Read', { findings: ZERO, next: 'done' }),
  move('b11', 'DEM-103.3', 'in_review', 'done', '14:23'),
  bind('b12', '14:24', 'DEM-103.4'),
  move('b13', 'DEM-103.4', 'todo', 'in_progress', '14:24'),
]

const S2: readonly Item[] = [
  bind('c0', '13:05', 'DEM-104'),
  move('c1', 'DEM-104.4', 'in_review', 'done', '14:31'),
  crew('c2', 'copilot', 'DEM-104.5', '14:35', '1m 58s', 'recheck the evidence harness slice', ['Rerunning the payment-demo harness'],
    '3 of 3 verify commands match', null, { checks: { ok: 3, run: 3 }, next: 'mothership' }),
  move('c3', 'DEM-104.5', 'in_review', 'done', '14:36'),
  crew('c4', 'navigator', 'DEM-104.6', '14:44', '7m 50s', 'update the docs of the Payment link dock',
    ['Reading the final PaymentLinkDialog code', 'Staging the Payment link help page', 'Editing shop-handbook.md'],
    'Repo docs updated; 4 help pages staged to publish after the gates', 'Edit', { next: 'reviewers' }),
  move('c5', 'DEM-104.6', 'in_progress', 'in_review', '14:44'),
  crew('c6', 'shield', null, '14:52', '8m 03s', 'security review of the final diff',
    ['Checking the deep link parameter handling', 'Scanning for unsafe HTML rendering', 'Reviewing the clipboard and payment status calls'],
    'No CRITICAL or HIGH; 2 LOW noted for the sweep (copy timeout, aria-live)', 'Grep', { findings: { ...ZERO, low: 2 }, next: 'watcher' }),
  gate('c7', '14:52', 'SHIELD_CLEAR'),
  crew('c8', 'watcher', null, '14:58', '5m 44s', 'check the full diff against the spec',
    ['Mapping acceptance criteria to evidence', 'Reviewing the deviations ledger'],
    '31 of 31 ACs covered; nothing out of scope', 'Read', { checks: { ok: 31, run: 31 }, next: 'mothership' }),
  gate('c9', '14:58', 'WATCHER_APPROVED'),
  crew('c10', 'navigator', 'DEM-104.6', '15:01', '1m 30s', 'publish the approved help pages', ['Publishing the Payment link pages'],
    '4 help pages published', 'allye:kb_page_update', { next: 'done' }),
  move('c11', 'DEM-104.6', 'in_review', 'done', '15:01'),
  gate('c12', '15:02', 'MISSION_COMPLETE'),
]

const S3: readonly Item[] = [
  bind('d0', '14:20', 'DEM-107'),
  crew('d1', 'recon', 'DEM-107.1', '14:26', '5m 40s', 'find why the tags ignore the selected basket',
    ['Tracing itemPrices in BasketView', 'Checking the selectedBasket path'],
    'Reproduced with two baskets with one item; tags follow every basket', 'Grep', { next: 'reviewers' }),
  crew('d2', 'medic', 'DEM-107.1', '14:29', '3m 12s', 'diagnose the stale tags', ['Confirming the root cause with a failing test plan'],
    'Cause confirmed: selection only reorders items; fix the PriceTags input', 'Read', { next: 'mothership' }),
  state('d3', '14:30', 'waiting_input', 'permission_prompt'),
  state('d4', '14:33', 'working'),
  crew('d5', 'pilot', 'DEM-107.1', '14:40', '6m 50s', 'add the two-basket regression test',
    ['Writing the two-basket fixture', 'Running related vitest suites'], 'Regression test fails on develop as expected', 'Write', { next: 'reviewers' }),
  move('d6', 'DEM-107.1', 'in_progress', 'in_review', '14:40'),
]

const S4: readonly Item[] = [
  state('e0', '14:12', 'started'),
  state('e1', '14:12', 'working'),
  state('e2', '14:27', 'idle', 'turn_ended'),
  state('e3', '14:35', 'working'),
  state('e4', '14:52', 'error', 'cli_error_rate_limit'),
]

/** Deterministic UUIDs (the events endpoint takes a UUID run id), one per session. */
const runUuid = (shortId: string) => `00000000-0000-4000-8000-00000000${shortId}`

const SESSIONS: readonly SessionDef[] = [
  {
    shortId: '7f3a', runId: runUuid('7f3a'), agentKind: 'claude-code', role: 'bridge', mode: 'mission', device: 'dev-vps',
    specKeys: ['DEM-103', 'DEM-105'], start: 23, items: S1,
    seq: seq(`a0e a1s a1p a1e a2s a2p a2e a3s a3p a3e a4s a4e a5e a6e b0e b1e b2s b2p b2p b2p b2e b3e b4s b4p b4e
      b5s b5p b5p b5e b6s b7s b8e b6p b6e b9s b9e b10s b10e b11e b12e b13e`),
  },
  {
    shortId: 'b21c', runId: runUuid('b21c'), agentKind: 'claude-code', role: 'bridge', mode: 'launch', device: 'dev-laptop',
    specKeys: ['DEM-104'], start: 11, items: S2,
    seq: seq('c0e c1e c2s c2e c3e c4s c4p c4p c4e c5e c6s c6p c6p c6e c7e c8s c8p c8e c9e c10s c10e c11e c12e'),
  },
  {
    shortId: '3d90', runId: runUuid('3d90'), agentKind: 'claude-code', role: 'bridge', mode: 'repair', device: 'dev-vps',
    specKeys: ['DEM-107'], start: 7, items: S3,
    seq: seq('d0e d1s d1p d1e d2s d2e d3e d4e d5s d5p d5e d6e'),
  },
  {
    shortId: '9e05', runId: runUuid('9e05'), agentKind: 'codex', role: 'session', mode: null, device: 'dev-vps',
    specKeys: [], start: 4, items: S4, seq: seq('e0e e1e e2e e3e e4e'),
    tick: { tool: 'Edit', activity: 'Editing settings.py' },
  },
]

type SpecTask = readonly [key: string, title: string, status: LiveTaskStatus, deps: readonly string[], refs: string]

const SPECS: Record<string, { title: string; app: string; tasks: readonly SpecTask[] }> = {
  'DEM-103': {
    title: 'Expandable shelf tree',
    app: 'allye-app',
    tasks: [
      ['DEM-103.1', 'Extend the shared Tree pattern for the shelf tree (depth-8 indent, box/item glyph, collapse-all)', 'done', [], 'AC-04 · AC-05 · AC-11'],
      ['DEM-103.2', 'Build the shelf tree model and the no-refetch tree cache layer', 'done', [], 'BR-02 · BR-05 · AC-02'],
      ['DEM-103.3', 'Replace the desktop list pane with the shelf tree pane', 'in_progress', ['DEM-103.1', 'DEM-103.2'], 'BR-01 · AC-01 · AC-05'],
      ['DEM-103.4', 'Build the root, shelf and box overviews in main', 'todo', ['DEM-103.3'], 'AC-07 · AC-09 · AC-21'],
      ['DEM-103.5', 'Add the item crumbs bar, stock card and phone top bar', 'todo', ['DEM-103.2'], 'AC-26 · AC-28'],
      ['DEM-103.6', 'Replace the phone list levels with the phone tree list', 'todo', ['DEM-103.3'], 'AC-06 · AC-07 · NFR-04'],
      ['DEM-103.7', 'Move the Move to picker onto the tree, and retire list modules', 'todo', ['DEM-103.3'], 'AC-23 · AC-33'],
      ['DEM-103.8', 'Produce the fidelity evidence and the manual shelf-tree e2e flow', 'todo', ['DEM-103.4'], 'AC-31 · AC-32'],
      ['DEM-103.9', 'Update documentation', 'todo', ['DEM-103.8'], 'D-02'],
    ],
  },
  'DEM-105': {
    title: 'Themed invoice preview',
    app: 'allye-app',
    tasks: [
      ['DEM-105.1', 'Open invoice blocks in the preview by default', 'done', [], 'BR-01 · AC-01'],
      ['DEM-105.2', 'Derive the invoice theme from the shop tokens', 'todo', ['DEM-105.1'], 'BR-06 · AC-09 · D-06'],
      ['DEM-105.3', 'Draw the invoice page and add the themes with screenshots', 'todo', ['DEM-105.2'], 'BR-07 · AC-12'],
      ['DEM-105.4', 'Update documentation', 'todo', ['DEM-105.3'], 'BR-01 · D-06'],
    ],
  },
  'DEM-104': {
    title: 'Payment link dock',
    app: 'allye-app',
    tasks: [
      ['DEM-104.1', 'Add CopyButton, CodeBlock and Dialog xl/full sizes to the ui kit', 'done', [], 'AC-08 · AC-15'],
      ['DEM-104.2', 'Add payment status data: query key, status hook, guide data', 'done', [], 'AC-10 · BR-01'],
      ['DEM-104.3', 'Build PaymentLinkDialog, payment-store and AppShell mount with deep link', 'done', [], 'AC-07 · BR-06'],
      ['DEM-104.4', 'Wire entry points: menu item, tab dot, palette action and empty cart', 'done', [], 'AC-01 · D-02'],
      ['DEM-104.5', 'Add payment-demo evidence harness, screenshots runbook and deviations ledger', 'in_review', [], 'AC-31 · NFR-04'],
      ['DEM-104.6', 'Update documentation', 'in_progress', [], 'AC-31'],
    ],
  },
  'DEM-107': {
    title: 'Price tags follow the selected basket (sample)',
    app: 'allye-app',
    tasks: [
      ['DEM-107.1', 'Reproduce the stale tags with a two-basket fixture', 'in_progress', [], 'AC-01 · BR-01'],
      ['DEM-107.2', 'Scope PriceTags to the selected basket', 'todo', ['DEM-107.1'], 'AC-02 · AC-03'],
      ['DEM-107.3', 'Update documentation', 'todo', ['DEM-107.2'], 'D-01'],
    ],
  },
}

// ---------------------------------------------------------------------------
// Steps

export type DemoSteps = Readonly<Record<string, number>>

/** Short ids of the sample sessions, in the boards' strip order. */
export const DEMO_SESSION_IDS: readonly string[] = SESSIONS.map((s) => s.shortId)

/** Run id (a UUID) of a sample session. */
export function demoRunId(shortId: string): string {
  const def = SESSIONS.find((s) => s.shortId === shortId)
  if (!def) throw new Error(`unknown demo session ${shortId}`)
  return def.runId
}

/** Number of steps of a session's board sequence. */
export function demoTotal(shortId: string): number {
  return SESSIONS.find((s) => s.shortId === shortId)?.seq.length ?? 0
}

/** The boards' own first frame: every session at its board `start` (7f3a: Copilot checking DEM-103.3). */
export function demoBoardStartSteps(): DemoSteps {
  return Object.fromEntries(SESSIONS.map((s) => [s.shortId, s.start]))
}

/**
 * The harness default: the main session at the end of its story (21 rows, two pilots in parallel, DEM-105.2 still
 * building; the flight-log tree shows every row, ALY-264.7), the others at their board start.
 */
export function demoDefaultSteps(): DemoSteps {
  return { ...demoBoardStartSteps(), [DEMO_MAIN_SESSION]: demoTotal(DEMO_MAIN_SESSION) }
}

/** `?step=` of the harness: `end`, or an integer from 0 to the main session's total; anything else is null. */
export function parseDemoStep(raw: string | null): number | null {
  const total = demoTotal(DEMO_MAIN_SESSION)
  if (raw === 'end') return total
  if (raw === null || !/^\d{1,3}$/.test(raw)) return null
  const n = Number(raw)
  return n <= total ? n : null
}

// ---------------------------------------------------------------------------
// Fold

const clockSeconds = (clock: string) => {
  const [h, m, s = '0'] = clock.split(':')
  return Number(h) * 3600 + Number(m) * 60 + Number(s)
}
const durationSeconds = (dur: string) => {
  let total = 0
  for (const [, n, unit] of dur.matchAll(/(\d+)([ms])/g)) total += Number(n) * (unit === 'm' ? 60 : 1)
  return total
}

interface Folded {
  run: LiveRun
  /** Events of the run, newest first by creation order. */
  events: LiveEvent[]
  status: Map<string, LiveTaskStatus>
}

const STEP_GATES: Record<string, string> = { SHIELD_CLEAR: 'SHIELD_CLEAR', WATCHER_APPROVED: 'WATCHER_APPROVED', MISSION_COMPLETE: 'MISSION_COMPLETE' }

function foldSession(def: SessionDef, step: number, nowMs: number): Folded {
  const nowSec = clockSeconds(DEMO_NOW_CLOCK)
  const at = (clock: string, minusSeconds = 0) => nowMs - (nowSec - clockSeconds(clock) + minusSeconds) * 1000
  const iso = (ms: number) => new Date(ms).toISOString()
  const byId = new Map(def.items.map((it) => [it.id, it]))

  const status = new Map<string, LiveTaskStatus>()
  for (const key of def.specKeys) for (const [k, , s] of SPECS[key].tasks) status.set(k, s)

  const events: LiveEvent[] = []
  const subs = new Map<string, LiveSubagent>()
  const progress = new Map<string, number>()
  let created = -Infinity
  let runState = def.role === 'bridge' ? 'working' : 'started'
  let stateSince: number | null = null
  let noteCode: string | null = null
  let boundTask: string | null = null
  let lastGate: string | null = null
  const gates: string[] = []

  const push = (id: string, atMs: number, fields: Omit<LiveEvent, 'id' | 'at' | 'runId' | 'createdAt'>) => {
    // Server creation order (ALY-257 D-06): the board's sequence order, never before the event time.
    created = Math.max(atMs, created + 1)
    events.push({ id: `${def.shortId}-${id}`, at: iso(atMs), createdAt: iso(created), runId: def.runId, ...fields })
  }

  for (const token of def.seq.slice(0, Math.max(0, Math.min(step, def.seq.length)))) {
    const phase = token.slice(-1) as Phase
    const item = byId.get(token.slice(0, -1))
    if (!item) continue
    if (item.kind === 'crew') {
      const end = at(item.te)
      const start = end - durationSeconds(item.dur) * 1000
      const subId = `${def.shortId}-${item.id}`
      const base = { id: subId, type: `bridge-${item.role}`, role: item.role, taskKey: item.task, outcomeCode: null, desc: item.desc }
      if (phase === 's') {
        push(`${item.id}-start`, start, { kind: 'sub_start', subId, role: item.role, subType: base.type, taskKey: item.task, desc: item.desc })
        subs.set(subId, { ...base, state: 'running', outcome: null, startedAt: iso(start), endedAt: null, tool: item.tool, trail: phraseTrail(item.progress.slice(0, 1), start) })
        progress.set(subId, 0)
      } else if (phase === 'p') {
        const n = (progress.get(subId) ?? 0) + 1
        progress.set(subId, n)
        const sub = subs.get(subId)
        if (sub) subs.set(subId, { ...sub, trail: phraseTrail(item.progress.slice(0, n + 1), Date.parse(sub.startedAt)) })
      } else {
        const chips = {
          attempt: item.chips.attempt ?? null,
          next: item.chips.next ?? null,
          checks: item.chips.checks ?? null,
          findings: item.chips.findings ?? null,
          gate: item.chips.gate ?? null,
        }
        push(`${item.id}-stop`, end, { kind: 'sub_stop', subId, role: item.role, subType: base.type, taskKey: item.task, outcome: item.outcome, summary: item.summary, ...chips })
        subs.set(subId, { ...base, state: 'ended', outcome: item.outcome, startedAt: iso(start), endedAt: iso(end), tool: null, summary: item.summary, trail: phraseTrail(item.progress, start), ...chips })
      }
      continue
    }
    const atMs = at(item.ts)
    if (item.kind === 'task') {
      push(item.id, atMs, { kind: 'task', taskKey: item.task, from: item.from, to: item.to })
      status.set(item.task, item.to)
    } else if (item.kind === 'bind') {
      push(item.id, atMs, { kind: 'bind', taskKey: item.taskKey ?? null })
      if (item.taskKey && /\.\d+$/.test(item.taskKey)) boundTask = item.taskKey
    } else if (item.kind === 'state') {
      push(item.id, atMs, { kind: 'state', state: item.state })
      if (item.state && item.state !== runState) stateSince = atMs
      runState = item.state ?? runState
      noteCode = item.noteCode ?? null
    } else {
      push(item.id, atMs, { kind: 'gate', gate: item.gate })
      if (item.gate && STEP_GATES[item.gate] && !gates.includes(item.gate)) gates.push(item.gate)
      lastGate = item.gate ?? null
    }
  }

  // Board session state (engine `model`): the last state row, working while a crew member is out, idle after the
  // mission gate.
  const subagents = [...subs.values()]
  const out = subagents.filter((s) => s.state === 'running')
  let runStateNow = runState
  if (out.length > 0) runStateNow = 'working'
  if (lastGate === 'MISSION_COMPLETE') runStateNow = 'idle'
  if (runStateNow !== runState) noteCode = null

  const first = events[0]
  const startedAt = first ? Date.parse(first.at) : nowMs
  // A working session heartbeats, so its last event is the load time (the strip then keeps the boards' order).
  const lastEventAt =
    runStateNow === 'working' || events.length === 0 ? nowMs : Math.max(...events.map((e) => Date.parse(e.createdAt ?? e.at)))
  const spec = def.specKeys[0]
  const tick = runStateNow === 'working' && out.length === 0 ? def.tick : undefined
  const run: LiveRun = {
    id: def.runId,
    shortId: def.shortId,
    agentKind: def.agentKind,
    deviceName: def.device,
    role: def.role,
    mode: def.mode,
    state: runStateNow,
    stateSince: iso(stateSince ?? startedAt),
    startedAt: iso(startedAt),
    lastEventAt: iso(lastEventAt),
    endedAt: null,
    endReason: null,
    stale: false,
    tool: tick ? tick.tool : null,
    noteCode,
    attention: runStateNow === 'waiting_input' ? 'needs_you' : runStateNow === 'error' ? 'error' : null,
    binding: spec
      ? { epic: null, spec: { key: spec, title: SPECS[spec].title }, taskKey: boundTask, source: boundTask ? 'task_start' : 'spec_context' }
      : null,
    gates,
    returnedCount: subagents.filter((s) => s.state === 'ended').length,
    subagents,
    specKeys: [...def.specKeys],
    ...(tick ? { trail: phraseTrail([tick.activity], nowMs - 2000) } : {}),
  }
  return { run, events: events.reverse(), status }
}

function toSpec(key: string, status: ReadonlyMap<string, LiveTaskStatus>): LiveSpec {
  const spec = SPECS[key]
  const statusOf = (k: string): LiveTaskStatus => status.get(k) ?? spec.tasks.find((t) => t[0] === k)?.[2] ?? 'todo'
  return {
    key,
    title: spec.title,
    epic: null,
    apps: [spec.app],
    prLinked: false,
    projectKey: 'ALY',
    tasks: spec.tasks.map(([k, title, , deps, refs], position) => {
      const s = statusOf(k)
      const dependsOn = deps.map((d) => ({ key: d, status: statusOf(d) }))
      return { key: k, title, status: s, blocked: s === 'todo' && dependsOn.some((d) => d.status !== 'done'), position, dependsOn, refs: refs.split(' · ') }
    }),
  }
}

export interface DemoScenario {
  snapshot: LiveSnapshot
  /** Events of each run (by run id), newest first. */
  events: Readonly<Record<string, readonly LiveEvent[]>>
}

/**
 * The Live snapshot and every run's events with each session at its step (missing sessions at their board
 * start), for a harness loaded at `nowMs`. The snapshot carries no log rows: the timeline reads the events
 * endpoint (ALY-259 D-50). The trails are set directly, as the `live.tool` pushes would append them (ALY-264 D-02).
 */
export function demoScenario(steps: DemoSteps, nowMs: number): DemoScenario {
  const folded = SESSIONS.map((def) => foldSession(def, steps[def.shortId] ?? def.start, nowMs))
  const status = new Map<string, LiveTaskStatus>()
  for (const f of folded) for (const [k, s] of f.status) status.set(k, s)
  return {
    snapshot: {
      serverTime: new Date(nowMs).toISOString(),
      runs: folded.map((f) => f.run),
      specs: Object.keys(SPECS).map((key) => toSpec(key, status)),
      events: [],
    },
    events: Object.fromEntries(folded.map((f) => [f.run.id, f.events])),
  }
}

/**
 * One newest-first page of a run's events, as GET /api/live/runs/:id/events (ALY-257 D-08): the cursor is the
 * offset of the next older event. An unknown run or a malformed cursor gives an empty last page.
 */
export function demoEventsPage(events: readonly LiveEvent[] | undefined, before: string | null | undefined, limit = DEMO_PAGE_SIZE): LiveEventsPage {
  const offset = before == null ? 0 : /^\d{1,4}$/.test(before) ? Number(before) : Number.NaN
  if (!events || Number.isNaN(offset)) return { events: [], nextBefore: null }
  const size = Math.max(1, Math.min(100, Math.trunc(limit)))
  const page = events.slice(offset, offset + size)
  return { events: page, nextBefore: offset + size < events.length ? String(offset + size) : null }
}

/** The paired devices of the demo (the hook-credentials read): one per device the sessions report from. */
export function demoDevices(nowMs: number): HookDevice[] {
  const names = [...new Set(SESSIONS.map((s) => s.device))]
  return names.map((deviceName, i) => ({
    id: `device-demo-${i + 1}`,
    deviceName,
    clientKind: 'claude-code',
    clientName: 'Claude Code',
    tenantId: 'tenant-demo',
    tenantName: 'Demo tenant',
    createdAt: new Date(nowMs - 86_400_000).toISOString(),
    lastUsedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 30 * 86_400_000).toISOString(),
  }))
}
