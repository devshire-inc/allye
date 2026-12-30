import {
  LIVE_NEXT_STEPS,
  LIVE_STEP_GATES,
  LIVE_STEP_PHASES,
  type LiveChecks,
  type LiveFindings,
  type LiveNextStep,
  type LiveStepGate,
  type LiveStepPhase,
  type LiveTaskStatus,
} from '@/types/live.types'
import { outcomeView } from './format'
import type { StepChip, TimelineCrewEntry } from './timeline'
import type { TreeCallRow, TreeModel, TreeNode } from './tree'

// Chip and short-form table of a returned crew call (ALY-264 D-20, AC-24), the folded node summary (AC-19), the
// node chips, meta and default open state (AC-26) and the fold verbs line (AC-10). Pure: every word is fixed
// vocabulary built from enum-checked report values (D-44), never agent text, and the clock is never read (the
// component ticks durations).

// ---------------------------------------------------------------------------
// Report

/** The raw result fields a call reported (ALY-257 D-02, D-06; ALY-262 AC-12), each checked on the way in. */
export interface CallReport {
  /** Free outcome text code (`pass`, `fail`, `blocked`, …), kept as a string, never shown. */
  outcome: string | null
  /** Free outcome code (`ready`, `approved` included), kept as a string, never shown. */
  outcomeCode: string | null
  /** All five counts in 0..99, else null. */
  findings: LiveFindings | null
  /** Integers in 0..99 with `run` > 0 and `ok` <= `run`, else null. */
  checks: LiveChecks | null
  /** A non-negative integer, else null. */
  attempt: number | null
  gate: LiveStepGate | null
  next: LiveNextStep | null
  phase: LiveStepPhase | null
}

/** Report fields as they come from a stop event, a stored step or a subagent (any of them may be malformed). */
export type CallReportFields = { [K in keyof CallReport]?: unknown }

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 99
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null =>
  typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : null

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const

function validFindings(v: unknown): LiveFindings | null {
  if (v === null || typeof v !== 'object') return null
  const f = v as Record<string, unknown>
  if (!SEVERITIES.every((k) => isCount(f[k]))) return null
  return { critical: f.critical as number, high: f.high as number, medium: f.medium as number, low: f.low as number, info: f.info as number }
}

function validChecks(v: unknown): LiveChecks | null {
  if (v === null || typeof v !== 'object') return null
  const { ok, run } = v as Record<string, unknown>
  return isCount(ok) && isCount(run) && run > 0 && ok <= run ? { ok, run } : null
}

/** Checks every field against its enum or range: a malformed value is null, a raw server string is never kept as a chip. */
export function callReport(fields: CallReportFields): CallReport {
  const attempt = fields.attempt
  return {
    outcome: str(fields.outcome),
    outcomeCode: str(fields.outcomeCode),
    findings: validFindings(fields.findings),
    checks: validChecks(fields.checks),
    attempt: typeof attempt === 'number' && Number.isInteger(attempt) && attempt >= 0 ? attempt : null,
    gate: oneOf(LIVE_STEP_GATES, fields.gate),
    next: oneOf(LIVE_NEXT_STEPS, fields.next),
    phase: oneOf(LIVE_STEP_PHASES, fields.phase),
  }
}

const EMPTY_REPORT: CallReport = callReport({})
/** The entry's report; an entry built by hand without one reports nothing. */
const reportOf = (e: TimelineCrewEntry): CallReport => e.report ?? EMPTY_REPORT

/** The outcome code that decides: `outcomeCode`, else `outcome`. */
const resultCode = (r: CallReport) => r.outcomeCode ?? r.outcome
const failed = (r: CallReport) => outcomeView(resultCode(r)).word === 'fail'
const blockedOutcome = (r: CallReport) => outcomeView(resultCode(r)).word === 'blocked'

/** A step gate counts only for the role that may report it (ALY-257 D-02). */
const GATE_ROLES: Record<LiveStepGate, string> = { SHIELD_CLEAR: 'shield', WATCHER_APPROVED: 'watcher' }
/** The chip words of a gate (ALY-323 AC-02): who passed it, by the name on screen. */
const GATE_CHIPS: Record<LiveStepGate, string> = { SHIELD_CLEAR: 'SHIELD CLEAR', WATCHER_APPROVED: 'INSPECTOR APPROVED' }
const gateOf = (r: CallReport, role: string | null): LiveStepGate | null =>
  r.gate !== null && role !== null && GATE_ROLES[r.gate] === role ? r.gate : null

const BLOCKING: ReadonlyArray<readonly ['critical' | 'high' | 'medium', StepChip['tone']]> = [
  ['critical', 'error'],
  ['high', 'error'],
  ['medium', 'warn'],
]

function topBlocking(r: CallReport): { text: string; tone: StepChip['tone'] } | null {
  const f = r.findings
  if (f === null) return null
  for (const [k, tone] of BLOCKING) if (f[k] > 0) return { text: `${f[k]} ${k.toUpperCase()}`, tone }
  return null
}

/** "N <SEVERITY>" of the highest blocking severity (CRITICAL, HIGH, MEDIUM), else null. */
export function blockingFindings(e: TimelineCrewEntry): string | null {
  return topBlocking(reportOf(e))?.text ?? null
}

/** The call asked a correction round (`next = pilot_correction`, AC-24, D-05). */
export function asksCorrection(e: TimelineCrewEntry): boolean {
  return reportOf(e).next === 'pilot_correction'
}

const FAILED = '✕ failed'
const BLOCKED = '! blocked'

/** Short form of a blocking result (D-20): "N MEDIUM" for blocking findings, "✕ failed", "! blocked"; else null. */
export function blockingShort(e: TimelineCrewEntry): string | null {
  const r = reportOf(e)
  return topBlocking(r)?.text ?? (failed(r) ? FAILED : blockedOutcome(r) ? BLOCKED : null)
}

/** The call reports the gate of its role. */
export const reportsGate = (e: TimelineCrewEntry): boolean => gateOf(reportOf(e), e.role) !== null

/** The call returned with a result and left nothing to do: not failed, no finding from MEDIUM up, no correction asked. */
export function isClean(e: TimelineCrewEntry): boolean {
  const r = reportOf(e)
  return !e.active && resultCode(r) !== null && !isUnsuccessful(e) && topBlocking(r) === null && r.next !== 'pilot_correction'
}

/** The step reports no success (ALY-325 AC-14): its gate and its end count for nothing. */
export function isUnsuccessful(e: TimelineCrewEntry): boolean {
  const r = reportOf(e)
  return !e.active && (failed(r) || blockedOutcome(r))
}

/** AC-25: outcome blocked or fail, or findings MEDIUM+ with a correction round asked. */
export function isBlocking(e: TimelineCrewEntry): boolean {
  const r = reportOf(e)
  return failed(r) || blockedOutcome(r) || (topBlocking(r) !== null && r.next === 'pilot_correction')
}

/** A passing gate call with MEDIUM+ findings: "N MEDIUM · disposition" (D-20, AC-25); else null. */
export function gateDisposition(e: TimelineCrewEntry): string | null {
  const r = reportOf(e)
  const findings = topBlocking(r)
  if (e.active || findings === null || gateOf(r, e.role) === null || isBlocking(e)) return null
  return `${findings.text} · disposition`
}

// ---------------------------------------------------------------------------
// Chips (D-20, AC-24)

export interface ChipOptions {
  /** Task nodes of the session's tree (Strategist "✓ N slices"); unknown outside the tree, so no slice chip. */
  taskNodeCount?: number
}

/** Outcome chips, shown only when no status chip exists. Any other code reads "↩ returned"; no code, no chip. */
const OUTCOME_CHIPS: Record<string, StepChip> = {
  pass: { label: '✓ passed', tone: 'ok' },
  success: { label: '✓ passed', tone: 'ok' },
  approved: { label: '✓ passed', tone: 'ok' },
  ready: { label: '✓ ready', tone: 'ok' },
  advisory: { label: '✓ advisory', tone: 'ok' },
  fail: { label: FAILED, tone: 'error' },
  failure: { label: FAILED, tone: 'error' },
  blocked: { label: BLOCKED, tone: 'warn' },
  warning: { label: '! warning', tone: 'warn' },
}
/** An outcome code outside the table: no verdict, so the neutral blue of the flow chips. */
const RETURNED: StepChip = { label: '↩ returned', tone: 'next' }
const CORRECTION: StepChip = { label: '→ correction round', tone: 'next' }

const PHASE_WORDS: Record<LiveStepPhase, string> = { stage: 'staged', publish: 'published' }

function outcomeChip(r: CallReport): StepChip | null {
  const code = resultCode(r)
  if (code === null) return null
  return own(OUTCOME_CHIPS, code) ? OUTCOME_CHIPS[code] : RETURNED
}

const sliceCount = (role: string | null, opts: ChipOptions): number | null =>
  role === 'strategist' && isCount(opts.taskNodeCount) && opts.taskNodeCount > 0 ? opts.taskNodeCount : null
const slices = (n: number) => `✓ ${n} ${n === 1 ? 'slice' : 'slices'}`

/**
 * RESULT chips of a report (D-20): status chips in the order gate, findings, checks, round, phase, slice count; the
 * outcome chip only when none of them exists; a "→ correction round" chip only for `next = pilot_correction`
 * (AC-24: no chip for the other next values). The phase and slice chips claim success, so a failed or blocked
 * call has none.
 */
export function reportChips(r: CallReport, role: string | null, opts: ChipOptions = {}): { chips: StepChip[]; next: StepChip | null } {
  const status: StepChip[] = []
  const passing = !failed(r) && !blockedOutcome(r)
  const gate = gateOf(r, role)
  if (gate !== null) status.push({ label: `★ ${GATE_CHIPS[gate]}`, tone: 'ok' })
  if (r.findings !== null) {
    const top = topBlocking(r)
    const f = r.findings
    if (top !== null) {
      status.push(gate !== null && r.next !== 'pilot_correction' && passing ? { label: `${top.text} · disposition`, tone: 'warn' } : { label: `! ${top.text}`, tone: top.tone })
    } else if (f.low > 0) status.push({ label: `✓ ${f.low} LOW`, tone: 'ok' })
    else if (f.info > 0) status.push({ label: `✓ ${f.info} INFO`, tone: 'ok' })
    else status.push({ label: '✓ clear', tone: 'ok' })
  }
  if (r.checks !== null) {
    const { ok, run } = r.checks
    const unit = role === 'watcher' ? 'ACs' : 'checks'
    status.push(ok < run ? { label: `! ${ok}/${run} ${unit}`, tone: 'warn' } : { label: `✓ ${ok}/${run} ${unit}`, tone: 'ok' })
  }
  if (r.attempt === 1 || r.attempt === 2) status.push({ label: `✓ round ${r.attempt + 1}`, tone: 'ok' })
  if (passing && r.phase !== null) status.push({ label: `✓ ${PHASE_WORDS[r.phase]}`, tone: 'ok' })
  const n = sliceCount(role, opts)
  if (passing && n !== null) status.push({ label: slices(n), tone: 'ok' })
  const outcome = status.length === 0 ? outcomeChip(r) : null
  return { chips: outcome !== null ? [outcome] : status, next: r.next === 'pilot_correction' ? CORRECTION : null }
}

/** Chips of a call row: none while it runs; an entry built without a report keeps the chips it carries. */
export function callChips(entry: TimelineCrewEntry, opts: ChipOptions = {}): { chips: StepChip[]; next: StepChip | null } {
  if (entry.active) return { chips: [], next: null }
  if (entry.report === undefined) return { chips: entry.chips, next: entry.next }
  return reportChips(entry.report, entry.role, opts)
}

/**
 * Short form of a call in a folded summary (D-20): "…" while running; "N MEDIUM" for blocking findings (not on a
 * passing gate); "✕ failed"; "! blocked"; "✓ CLEAR" for a Shield gate; "✓ ok/run" for checks; "✓ staged" /
 * "✓ published"; "✓ N slices"; "↩ returned" for an unknown outcome code; else "✓".
 */
export function callShort(entry: TimelineCrewEntry, opts: ChipOptions = {}): string {
  if (entry.active) return '…'
  const r = reportOf(entry)
  const gate = gateOf(r, entry.role)
  const top = topBlocking(r)
  if (top !== null && (gate === null || r.next === 'pilot_correction')) return top.text
  if (failed(r)) return FAILED
  if (blockedOutcome(r)) return BLOCKED
  if (gate === 'SHIELD_CLEAR') return '✓ CLEAR'
  if (r.checks !== null) return `${r.checks.ok < r.checks.run ? '!' : '✓'} ${r.checks.ok}/${r.checks.run}`
  if (r.phase !== null) return `✓ ${PHASE_WORDS[r.phase]}`
  const n = sliceCount(entry.role, opts)
  if (n !== null) return slices(n)
  const outcome = outcomeChip(r)
  if (outcome === RETURNED || outcome?.tone === 'warn') return outcome.label
  return '✓'
}

// ---------------------------------------------------------------------------
// Task status words

const STATUS_WORDS: Record<LiveTaskStatus, string> = {
  todo: 'todo',
  in_progress: 'in progress',
  in_review: 'in review',
  done: 'done',
  cancelled: 'cancelled',
}

/** Fixed word of a task status (task move rows: `KEY from → to`; a folded task node with no call). */
export function taskStatusWord(status: LiveTaskStatus): string {
  return own(STATUS_WORDS, status) ? STATUS_WORDS[status] : 'todo'
}

// ---------------------------------------------------------------------------
// Nodes (AC-19, AC-26)

export type NodeStatus = 'queued' | 'running' | 'waiting' | 'done'

const callsOf = (node: TreeNode): TreeCallRow[] => node.rows.filter((r): r is TreeCallRow => r.kind === 'call')

/** Task nodes of the tree (the docs node included): the Strategist's slice count (D-20). */
export function taskNodeCount(model: TreeModel): number {
  return model.nodes.filter((n) => n.kind === 'task' || n.kind === 'docs').length
}

const isQueued = (node: TreeNode) => node.queued ?? !node.rows.some((r) => r.kind === 'call' || r.kind === 'task')

/**
 * A phase node whose calls all returned is done only once the flow moved on, since live data cannot know whether
 * another call of the phase will come (the boards, which know their script, keep it waiting): (a) the run ended,
 * unless the phase is `unfinished`;
 * (b) Planning: its plan check passed; (c) Final gates: the Inspector approved (`closed`, set by `buildTree`); (d) a later node other than
 * "Other" is not queued (a call persisting in "Other" says nothing about the flow).
 * Build is over with its tasks and not before: they move while it runs. "Other" has no place in the flow: done once its calls returned.
 */
function phaseDone(node: TreeNode, model: TreeModel, calls: readonly TreeCallRow[]): boolean {
  if (calls.length === 0 || calls.some((r) => r.entry.active)) return false
  if (node.kind === 'other' || node.closed === true || (model.ended && node.unfinished !== true)) return true
  if (node.kind === 'build' && node.closed === false) return false
  const i = model.nodes.indexOf(node)
  return i >= 0 && model.nodes.slice(i + 1).some((n) => n.kind !== 'other' && !isQueued(n))
}

/**
 * Status of a node (AC-18, AC-26): queued with no call and no task move, unless its task is done; done when its task is done (a task node)
 * or by `phaseDone` (a phase node); running while a call runs; else waiting.
 */
export function nodeStatus(node: TreeNode, model: TreeModel): NodeStatus {
  // A finished task can have no step here (done by an earlier session): it is done, not waiting to start.
  if (isQueued(node)) return node.taskStatus === 'done' ? 'done' : 'queued'
  const calls = callsOf(node)
  const done = node.taskKey !== null ? node.taskStatus === 'done' : phaseDone(node, model, calls)
  if (done) return 'done'
  return calls.some((r) => r.entry.active) ? 'running' : 'waiting'
}

/**
 * Folded summary of a node (AC-19), the text after "<label> · ": its round-0 calls as "<Role> <short>", joined by
 * " ∥ " inside a parallel group and " · " otherwise, then " → round N ✓" (or "…" while a round call runs or
 * returned blocking) when rounds exist. A node with no call: its task status word, else its title.
 */
export function nodeSummary(node: TreeNode, model: TreeModel): string {
  const opts = { taskNodeCount: taskNodeCount(model) }
  let out = ''
  let group = 0
  let prevGroup: number | null = null
  let lastRound: number | null = null
  const roundCalls: TreeCallRow[] = []
  for (const row of node.rows) {
    if (row.kind === 'round') lastRound = row.segment
    else if (row.kind === 'par') group += 1
    else if (row.kind === 'call') {
      if (lastRound !== null) {
        roundCalls.push(row)
        continue
      }
      const g = row.par ? group : null
      const part = `${row.entry.roleLabel} ${callShort(row.entry, opts)}`
      out += out === '' ? part : `${g !== null && g === prevGroup ? ' ∥ ' : ' · '}${part}`
      prevGroup = g
    }
  }
  if (lastRound !== null) {
    const ok = roundCalls.length > 0 && roundCalls.every((r) => !r.entry.active && !isBlocking(r.entry))
    out += `${out === '' ? '' : ' '}→ round ${lastRound + 1} ${ok ? '✓' : '…'}`
  }
  if (out !== '') return out
  return node.taskKey !== null ? taskStatusWord(node.taskStatus ?? 'todo') : node.title
}

export interface NodeChip {
  label: string
  /** `accent` is the lit running chip (accent border on the row); `muted` the queued one. */
  tone: 'ok' | 'warn' | 'next' | 'accent' | 'muted'
  dashed: boolean
}

/** The Navigator of the docs node returned its stage phase (AC-26). */
const staged = (node: TreeNode) =>
  callsOf(node).some((r) => r.entry.role === 'navigator' && !r.entry.active && reportOf(r.entry).phase === 'stage' && !failed(reportOf(r.entry)))

const NO_LIVE: readonly string[] = []

/** A task someone took: review counts, as in the live set (ALY-284 BR-03). */
const TASK_TAKEN: ReadonlySet<LiveTaskStatus | null | undefined> = new Set<LiveTaskStatus>([
  'in_progress',
  'in_review',
])

const STATUS_CHIPS = {
  queued: { label: 'queued', tone: 'muted', dashed: true },
  starting: { label: '▶ starting', tone: 'accent', dashed: false },
  running: { label: '▶ running', tone: 'accent', dashed: false },
  review: { label: 'in review', tone: 'next', dashed: true },
  staged: { label: 'staged · publish after gates', tone: 'next', dashed: true },
  back: { label: 'back with the Commander', tone: 'next', dashed: true },
  ended: { label: 'ended', tone: 'muted', dashed: true },
  done: { label: '✓ done', tone: 'ok', dashed: false },
} as const satisfies Record<string, NodeChip>

/**
 * The status chip of every node kind (ALY-284 AC-07, D-07): done, running, then by what the node holds. With no call
 * its task decides, so a task someone took reads "▶ starting" whatever `nodeStatus` says, and on an ended run nothing
 * starts, so it stays queued (ALY-284.20); with a returned call the work went back to the captain, unless the docs node
 * staged (its stage phase, AC-26).
 */
function statusChip(node: TreeNode, status: NodeStatus, model: TreeModel): NodeChip {
  if (status === 'done') return STATUS_CHIPS.done
  if (status === 'running') return STATUS_CHIPS.running
  if (callsOf(node).length === 0) {
    // Its Engineer has one call for all tasks, in the Build node: the task itself says how far it is.
    const build = model.ended ? undefined : model.nodes.find((n) => n.kind === 'build')
    if (build !== undefined && node.taskStatus === 'in_review') return STATUS_CHIPS.review
    if (build !== undefined && node.taskStatus === 'in_progress') return nodeStatus(build, model) === 'running' ? STATUS_CHIPS.running : STATUS_CHIPS.back
    return !model.ended && TASK_TAKEN.has(node.taskStatus) ? STATUS_CHIPS.starting : STATUS_CHIPS.queued
  }
  // The session is over and this phase was not finished: nobody goes on with it.
  if (model.ended && node.taskKey === null) return STATUS_CHIPS.ended
  return node.kind === 'docs' && staged(node) ? STATUS_CHIPS.staged : STATUS_CHIPS.back
}

/**
 * Chips of a node row (AC-25, AC-26; ALY-284 AC-08): the amber alert first, then "▸ now" on a task of the live set
 * (both shown open or folded), then the status chip while folded (a queued node always shows it). `live` comes from
 * the clarity model; without one no node is marked.
 */
export function nodeChips(node: TreeNode, model: TreeModel, open: boolean, live: readonly string[] = NO_LIVE): NodeChip[] {
  const chips: NodeChip[] = []
  if (node.alert != null) chips.push({ label: node.alert, tone: 'warn', dashed: false })
  if (node.taskKey !== null && live.includes(node.taskKey)) chips.push({ label: '▸ now', tone: 'accent', dashed: false })
  const status = nodeStatus(node, model)
  if (open && status !== 'queued') return chips
  chips.push(statusChip(node, status, model))
  return chips
}

export interface NodeMeta {
  /** Start of the node's first call. */
  startedAt: string
  /** First start to last end once the node is done or the run ended; null while it ticks (or without an end). */
  ms: number | null
  /** The component ticks `now - startedAt` on the shared clock. */
  active: boolean
}

const time = (iso: string | null | undefined): number => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isNaN(t) ? NaN : t
}

/** Duration of a node (AC-26): first call start to last call end, active (ticking) until done or the run ended; null without a call. */
export function nodeMeta(node: TreeNode, model: TreeModel): NodeMeta | null {
  const calls = callsOf(node).filter((r) => Number.isFinite(time(r.entry.at)))
  if (calls.length === 0) return null
  const first = calls.reduce((a, b) => (time(b.entry.at) < time(a.entry.at) ? b : a))
  const t0 = time(first.entry.at)
  const ends = calls.filter((r) => !r.entry.active).map((r) => time(r.entry.endedAt)).filter(Number.isFinite)
  const end = ends.length > 0 ? Math.max(...ends) : null
  if ((nodeStatus(node, model) === 'done' && end !== null) || model.ended) {
    return { startedAt: first.entry.at, ms: end !== null ? Math.max(0, end - t0) : null, active: false }
  }
  return { startedAt: first.entry.at, ms: null, active: true }
}

/** AC-26: open by default when running, or waiting while nothing in a live run is running; a queued node never. */
export function defaultOpen(node: TreeNode, model: TreeModel): boolean {
  const status = nodeStatus(node, model)
  return status === 'running' || (status === 'waiting' && model.running === 0 && !model.ended)
}

// ---------------------------------------------------------------------------
// Fold verbs (AC-10)

/** "Read ×3 · Edit ×3 · Run": the verbs in first-occurrence order, "×n" only when n > 1. */
export function verbsLine(verbs: readonly { verb: string; n: number }[]): string {
  return verbs
    .filter((v) => Number.isInteger(v.n) && v.n > 0)
    .map((v) => (v.n > 1 ? `${v.verb} ×${v.n}` : v.verb))
    .join(' · ')
}
