import type { LiveRun, LiveSpec, LiveSubagent, LiveTaskStatus, LiveTrail, LiveTrailItem } from '@/types/live.types'
import { COMMAND_CAP_MS, entryCommand } from './command-state'
import { runSpecKey, sessionSpecKeys, workingOnKey } from './derive'
import { agentText, safeText } from './safe-text'
import { safeSpecKey, safeTaskKey } from './timeline'

// The one clarity model (ALY-284 BR-01, D-08): stage, current task, position, what is left and the captain's headline.
// Pure, reads no clock: `clock` is the DATA time the model is cut at (a replay cursor, CLARITY_HEAD live) and everything
// that ticks goes through `captainHeadline`, `captainElapsed`, `captainFinal`, `captainWait` and `captainActive`, so it
// runs once per snapshot patch or replay step and never on the 1 s clock (NFR-01). The head fields of `Clarity` are the
// line before any release: anything shown to the user reads these primitives.

export type ClarityStage = 'plan' | 'build' | 'between' | 'gates' | 'finish' | 'pr' | 'ended'

export interface ClarityTask {
  key: string
  title: string
  /** Cancelled tasks included: `clarityOf` filters them. */
  status: LiveTaskStatus
}

export interface ClarityStep {
  taskKey: string | null
  running: boolean
  role: string | null
  roleLabel: string | null
  line: string | null
}

export interface ClarityTrail {
  items: readonly LiveTrailItem[]
  count: number
}

export interface ClarityInput {
  tasks: readonly ClarityTask[]
  /** Dispatch order, oldest first. */
  steps: readonly ClarityStep[]
  mode: string | null
  watcherPassed: boolean
  reopenedAfterWatcher: boolean
  pr: number | null
  state: LiveRun['state'] | 'ended'
  trail: ClarityTrail | null
  texts: boolean
}

export interface ClarityLine {
  at: string
  atMs: number
  text: string
  housekeeping: boolean
}

/** The line the captain reads as: its text, and its exact command state when it has one. */
export interface ClarityHeadState {
  headline: string | null
  headAtMs: number | null
  headEndMs: number | null
  headExact: boolean
  nameWait: boolean
}

/** A "Run a command" line held back by an informative line (AC-04): it takes over at `releaseAtMs`. */
export interface ClarityHeldLine extends ClarityHeadState {
  headline: string
  headAtMs: number
  releaseAtMs: number
}

export interface Clarity extends ClarityHeadState {
  // Structure: survives texts=false.
  stage: ClarityStage
  word: string
  /** The word before ' · '. */
  stageShort: string
  /** Empty once ended: nothing is live, and `current`, the position, the board and the pips stay as the session stopped. */
  live: readonly string[]
  current: string | null
  next: string | null
  /** The task title, 'Next: <title>' or 'All tasks done'. */
  title: string | null
  position: string | null
  left: number | null
  /** '3 left' or 'none left'. */
  leftText: string | null
  done: number
  total: number
  /** One per task: consumers cap them. */
  pips: readonly ('done' | 'live' | 'todo')[]
  board: { key: string; nm: string; stage: string } | null
  crewOut: number
  /** No step running and not ended. */
  solo: boolean
  ended: boolean
  pr: number | null
  trailCount: number | null
  // Phrases: empty or null when texts=false.
  texts: boolean
  lines: readonly ClarityLine[]
  held: ClarityHeldLine | null
  /** The last two running steps. */
  crewLines: readonly { role: string; line: string }[]
}

export interface StageFacts {
  ended: boolean
  pr: number | null
  total: number
  done: number
  /** Size of the live set. */
  live: number
  /** Steps running. */
  crew: number
  gatesExpected: boolean
  watcherPassed: boolean
  reopenedAfterWatcher: boolean
  /** The last review runs while its tasks still wait for it (`inFinalReview`). */
  finalReview: boolean
}

export type StageRule = (facts: StageFacts) => { stage: ClarityStage; word: string }

/** The cut of a live model: nothing is later than it. */
export const CLARITY_HEAD = Infinity

const GATE_MODES: ReadonlySet<string> = new Set(['launch', 'mission', 'repair', 'optimize', 'shield'])
const BOARD_STAGE_MAX = 16
const STARTING = 'starting…'

const RUN_A_COMMAND = 'Run a command'
/** How long an informative line keeps the headline against "Run a command" (AC-04). */
const RUN_HOLD_MS = 20_000

const WAIT_AFTER_MS = 45_000
const ACTIVE_MAX_AGE_MS = 90_000
const ACTIVE_MAX_AHEAD_MS = 5000
const WAIT_NAME = /^(Wait|Run|Test|Lint|Typecheck|Build)\b/

// The key slot is the shape of LIVE_TASK_KEY, written out: `timeline.ts` must not be read at this module's load.
const HOUSEKEEPING =
  /^(Load the \w+ skill|Read (plan|packet-rules|workflow|delegation|state-contract|log|memory|discovery|publish|spec-lint|crew|SKILL)\.md|Find files|Find \.[a-z0-9]+ files|Update the mission log|Update task [A-Z][A-Z0-9]{1,9}-[0-9]+\.[0-9]+|Update a task|Set up the mission)$/

/** The fixed list of D-10: the app decides, never a plugin flag, and the text only ever decides this. */
export function isHousekeeping(text: string): boolean {
  return HOUSEKEEPING.test(text)
}

/** The stage table (AC-01): first matching row wins. */
export function stageOf(f: StageFacts): { stage: ClarityStage; word: string } {
  const open = f.total - f.done
  const allDone = f.total > 0 && open === 0
  if (f.ended) return { stage: 'ended', word: 'ended' }
  if (f.pr !== null && open === 0) return { stage: 'pr', word: `PR #${f.pr} open · wrapping up` }
  if (allDone && (f.crew > 0 || (f.gatesExpected && !f.watcherPassed) || f.reopenedAfterWatcher)) return { stage: 'gates', word: 'final gates' }
  if (f.finalReview) return { stage: 'gates', word: 'final gates' }
  if (allDone) return { stage: 'finish', word: 'finishing · before the PR' }
  if (f.live === 0 && f.done === 0) return { stage: 'plan', word: 'planning' }
  if (f.live > 0 && f.crew > 0) return { stage: 'build', word: 'building' }
  return { stage: 'between', word: f.live > 0 ? 'between steps' : 'between tasks' }
}

/** Nothing is left to build and only reviewers of the whole change are out: the last task is done after them, not before (Bridge 3). */
function inFinalReview(tasks: readonly ClarityTask[], running: readonly ClarityStep[]): boolean {
  const built = tasks.length > 0 && tasks.every((t) => t.status === 'in_review' || t.status === 'done')
  return built && running.length > 0 && running.every((s) => s.taskKey === null && (s.role === 'watcher' || s.role === 'shield'))
}

/** The running steps' keys first, then the tasks in progress or in review (AC-02). A key that is no task here never enters. */
function liveSet(tasks: readonly ClarityTask[], running: readonly ClarityStep[]): string[] {
  const known = new Set(tasks.map((t) => t.key))
  const live = new Set<string>()
  for (const { taskKey } of running) if (taskKey !== null && known.has(taskKey)) live.add(taskKey)
  for (const t of tasks) if (t.status === 'in_progress' || t.status === 'in_review') live.add(t.key)
  return [...live]
}

/** A phrase of the trail at the cut, with its item for the exact command state. */
interface Kept {
  line: ClarityLine
  item: LiveTrailItem
}

/** An `end` later than the cut is not known yet there, and neither is the result it brought. */
const asKnownAt = (item: LiveTrailItem, clock: number): LiveTrailItem =>
  item.end === undefined || Date.parse(item.end) <= clock ? item : { at: item.at, text: item.text, ...(item.tu === undefined ? {} : { tu: item.tu }) }

function keptLines(items: readonly LiveTrailItem[], clock: number): Kept[] {
  const kept = items.flatMap((item): Kept[] => {
    const atMs = Date.parse(item.at)
    const text = agentText(item.text)
    if (Number.isNaN(atMs) || atMs > clock || text === null) return []
    return [{ line: { at: item.at, atMs, text, housekeeping: isHousekeeping(text) }, item: asKnownAt(item, clock) }]
  })
  return kept.sort((a, b) => a.line.atMs - b.line.atMs)
}

/** AC-04: the headline line, and the "Run a command" line it holds back when the two are under 20 s apart. */
function headlineOf(kept: readonly Kept[]): { head: Kept | null; run: Kept | null } {
  const clean = kept.filter((k) => !k.line.housekeeping)
  const head = clean[clean.length - 1] ?? kept[kept.length - 1] ?? null
  if (head === null || head.line.text !== RUN_A_COMMAND) return { head, run: null }
  const informative = clean.filter((k) => k.line.text !== RUN_A_COMMAND)
  const prior = informative[informative.length - 1]
  return prior !== undefined && head.line.atMs - prior.line.atMs < RUN_HOLD_MS ? { head: prior, run: head } : { head, run: null }
}

/** D-14: the exact state belongs to the newest line, and `entryCommand` is the only reader of `tu` and `end`. */
function headState(kept: readonly Kept[], { line, item }: Kept, ended: boolean) {
  const newest = kept[kept.length - 1].line === line
  const command = newest && item.tu !== undefined ? entryCommand({ trail: { items: kept.map((k) => k.item) }, active: !ended }) : null
  return {
    headline: line.text,
    headAtMs: command?.atMs ?? line.atMs,
    headEndMs: command?.endMs ?? null,
    headExact: command !== null,
    nameWait: item.tu === undefined && item.end === undefined && WAIT_NAME.test(line.text),
  }
}

const NO_HEAD: ClarityHeadState = { headline: null, headAtMs: null, headEndMs: null, headExact: false, nameWait: false }

function positionOf(c: { current: string | null; next: string | null; extra: number; done: number; total: number; allDone: boolean }): string | null {
  if (c.total === 0) return null
  if (c.allDone) return `all ${c.total} done`
  const place = `${c.done + 1} of ${c.total}`
  if (c.current !== null) return `${c.current}${c.extra > 0 ? ` +${c.extra}` : ''} · ${place}`
  return c.next !== null ? `next ${c.next} · ${place}` : place
}

function titleOf(tasks: readonly ClarityTask[], current: string | null, next: string | null, allDone: boolean): string | null {
  if (current !== null) return tasks.find((t) => t.key === current)?.title ?? null
  if (allDone) return 'All tasks done'
  const upcoming = tasks.find((t) => t.key === next)
  return upcoming === undefined ? null : `Next: ${upcoming.title}`
}

/**
 * The model of one mission session. `rule` is the mutation seam of AC-44: product code never passes it. Without `texts`
 * no item is read, whatever the adapter left in the trail (AC-42).
 */
export function clarityOf(input: ClarityInput, clock: number = CLARITY_HEAD, rule: StageRule = stageOf): Clarity {
  const tasks = input.tasks.filter((t) => t.status !== 'cancelled')
  const running = input.steps.filter((s) => s.running)
  const ended = input.state === 'ended'
  const total = tasks.length
  const done = tasks.filter((t) => t.status === 'done').length
  const allDone = total > 0 && done === total
  const left = total === 0 ? null : total - done
  const crew = ended ? 0 : running.length

  const taken = liveSet(tasks, running)
  const live = ended ? [] : taken
  const current = taken[0] ?? null
  const next = tasks.find((t) => t.status === 'todo')?.key ?? null
  const { stage, word } = rule({
    ended,
    pr: input.pr,
    total,
    done,
    live: taken.length,
    crew: running.length,
    gatesExpected: (input.mode !== null && GATE_MODES.has(input.mode)) || input.steps.some((s) => s.role === 'watcher'),
    watcherPassed: input.watcherPassed,
    reopenedAfterWatcher: input.reopenedAfterWatcher,
    finalReview: inFinalReview(tasks, running),
  })
  const stageShort = word.split(' · ')[0]

  const trail = input.trail
  const texts = input.texts && trail !== null
  const items = texts ? trail.items : []
  const kept = keptLines(items, clock)
  const { head, run } = headlineOf(kept)
  const later = clock === CLARITY_HEAD ? 0 : items.filter((item) => Date.parse(item.at) > clock).length

  return {
    stage,
    word,
    stageShort,
    live,
    current,
    next,
    title: titleOf(tasks, current, next, allDone),
    position: positionOf({ current, next, extra: taken.length - 1, done, total, allDone }),
    left,
    leftText: left === null ? null : left === 0 ? 'none left' : `${left} left`,
    done,
    total,
    pips: tasks.map((t) => (t.status === 'done' ? 'done' : taken.includes(t.key) ? 'live' : 'todo')),
    board:
      total === 0
        ? null
        : {
            key: allDone ? 'ALL DONE' : (current ?? next ?? ''),
            nm: `${allDone ? total : done + 1}/${total}`,
            stage: stageShort.toUpperCase().slice(0, BOARD_STAGE_MAX),
          },
    crewOut: crew,
    solo: crew === 0 && !ended,
    ended,
    pr: input.pr,
    trailCount: trail === null ? null : Math.max(0, trail.count - later),
    texts,
    lines: kept.map((k) => k.line),
    ...(head === null ? NO_HEAD : headState(kept, head, ended)),
    held: head === null || run === null ? null : { ...headState(kept, run, ended), releaseAtMs: head.line.atMs + RUN_HOLD_MS },
    crewLines: texts ? running.slice(-2).map((s) => ({ role: s.roleLabel ?? 'Crew', line: agentText(s.line) ?? STARTING })) : [],
  }
}

/**
 * The texts gate (AC-42, D-12): only with Detailed Live on and items present does a phrase pass. The count stays, as
 * the withheld "N actions"; a trail with nothing to count stays null.
 */
export function gateTrail(trail: LiveTrail | null | undefined, detailedLive: boolean): { trail: ClarityTrail | null; texts: boolean } {
  const items = trail?.items ?? []
  if (detailedLive && items.length > 0) return { trail: { items, count: trail?.count ?? items.length }, texts: true }
  const count = trail?.count ?? 0
  return { trail: count > 0 ? { items: [], count } : null, texts: false }
}

const holdsTask = (spec: LiveSpec, key: string) => spec.tasks.some((t) => t.key === key)

/** The spec of the newest key that belongs to one of `specs`. */
function newestSpecKey(specs: readonly LiveSpec[], taskKeys: readonly string[]): string | null {
  for (let i = taskKeys.length - 1; i >= 0; i -= 1) {
    const spec = specs.find((s) => holdsTask(s, taskKeys[i]))
    if (spec !== undefined) return spec.key
  }
  return null
}

/**
 * The working-on spec of a session: the spec of its newest running keyed step, else the strong binding, else the spec of its
 * newest keyed step, ended ones included, else `workingOnKey`, which a last touch can move (a spec of another session never takes over).
 */
export function missionSpecKey(run: LiveRun, specs: readonly LiveSpec[], runningTaskKeys: readonly string[], stepTaskKeys: readonly string[] = runningTaskKeys): string | null {
  const own = sessionSpecKeys(run)
  const session = specs.filter((s) => own.includes(s.key))
  return newestSpecKey(session, runningTaskKeys) ?? safeSpecKey(runSpecKey(run)) ?? newestSpecKey(session, stepTaskKeys) ?? workingOnKey(run)
}

/**
 * The working-on spec when it is readable, has a task and the session works on it: the strong binding, or a crew step of the run,
 * running or ended, on one of its tasks (`stepTaskKeys`), which keeps a lost bind (LV-152). A spec only read reaches `specKeys` and
 * makes no mission. Cancelled tasks count, so a session that became a mission stays one (D-09).
 */
export function missionSpec(run: LiveRun, specs: readonly LiveSpec[], runningTaskKeys: readonly string[], stepTaskKeys: readonly string[]): LiveSpec | null {
  const key = missionSpecKey(run, specs, runningTaskKeys, stepTaskKeys)
  const spec = specs.find((s) => s.key === key)
  if (spec === undefined || spec.tasks.length === 0) return null
  return key === safeSpecKey(runSpecKey(run)) || stepTaskKeys.some((k) => holdsTask(spec, k)) ? spec : null
}

const dispatchKeys = (subagents: readonly LiveSubagent[]) =>
  [...subagents].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).flatMap((s) => safeTaskKey(s.taskKey) ?? [])

/** The task keys of a run's running subagents, in dispatch order. */
export function runningSubagentKeys(run: LiveRun): string[] {
  return dispatchKeys(run.subagents.filter((s) => s.state === 'running'))
}

/** The task keys of all a run's subagents, ended ones included, in dispatch order. */
export function subagentKeys(run: LiveRun): string[] {
  return dispatchKeys(run.subagents)
}

export function isMissionSession(run: LiveRun, specs: readonly LiveSpec[]): boolean {
  return missionSpec(run, specs, runningSubagentKeys(run), subagentKeys(run)) !== null
}

/** The task list of the model, in the order of the tree's nodes, with the same cleaning. */
export function clarityTasks(spec: LiveSpec): ClarityTask[] {
  return spec.tasks
    .filter((t) => safeTaskKey(t.key) !== null)
    .sort((a, b) => a.position - b.position || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((t) => ({ key: t.key, title: safeText(t.title, 120, 'untitled'), status: t.status }))
}

/** The newest phrase of a step that is not housekeeping (AC-13). */
export function stepLine(trail: Pick<LiveTrail, 'items'> | null | undefined): string | null {
  const items = trail?.items ?? []
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const text = agentText(items[i].text)
    if (text !== null && !isHousekeeping(text)) return text
  }
  return null
}

const PR_MAX = 9999999

/** A reported pull request number, null when it is out of contract. */
export function runPr(pr: unknown): number | null {
  return typeof pr === 'number' && Number.isInteger(pr) && pr >= 1 && pr <= PR_MAX ? pr : null
}

/** The lines the headline can come from, newest last (AC-41). */
export function headlineLines(c: Clarity, max: number): readonly ClarityLine[] {
  return c.lines.filter((l) => !l.housekeeping).slice(-max)
}

/** The line in force at `nowMs`, the data time in a replay: an existing object, so a frame allocates nothing. */
const headAt = (c: Clarity, nowMs: number): ClarityHeadState => (c.held !== null && nowMs >= c.held.releaseAtMs ? c.held : c)

/** The headline at `nowMs`: "Run a command" takes over once the line that held it back is 20 s old (AC-04). */
export function captainHeadline(c: Clarity, nowMs: number): string | null {
  return headAt(c, nowMs).headline
}

/** Milliseconds, clamped: the exact state when the headline has one (24 h cap, as `commandElapsed`), else the age of the phrase. */
export function captainElapsed(c: Clarity, nowMs: number): number {
  const head = headAt(c, nowMs)
  if (head.headAtMs === null) return 0
  if (head.headEndMs !== null) return Math.max(0, head.headEndMs - head.headAtMs)
  if (head.headExact && c.ended) return 0
  const ms = nowMs - head.headAtMs
  if (!(ms > 0)) return 0
  return head.headExact ? Math.min(ms, COMMAND_CAP_MS) : ms
}

/** The exact state no longer ticks: its end is known, or its run ended with none reported. */
export function captainFinal(c: Clarity, nowMs: number): boolean {
  const head = headAt(c, nowMs)
  return head.headEndMs !== null || (head.headExact && c.ended)
}

/** The exact state has no time to show: its run ended with no end reported, what `commandElapsed` reads as `noEndReported`. */
export function captainNoEnd(c: Clarity, nowMs: number): boolean {
  const head = headAt(c, nowMs)
  return head.headExact && head.headEndMs === null && c.ended
}

/** Older than 45 s: `exact` by the command state (popcorn and elapsed), `age` by the line's name (the text only). */
export function captainWait(c: Clarity, nowMs: number): 'none' | 'age' | 'exact' {
  const head = headAt(c, nowMs)
  if (c.ended || head.headAtMs === null || head.headEndMs !== null) return 'none'
  const age = nowMs - head.headAtMs
  if (head.headExact) return age > WAIT_AFTER_MS && age < COMMAND_CAP_MS ? 'exact' : 'none'
  return head.nameWait && age > WAIT_AFTER_MS ? 'age' : 'none'
}

/** The age window of AC-28; the caller adds the connection and needs-you. */
export function captainActive(c: Clarity, nowMs: number): boolean {
  const { headAtMs } = headAt(c, nowMs)
  if (!c.solo || headAtMs === null) return false
  const age = nowMs - headAtMs
  return age <= ACTIVE_MAX_AGE_MS && age >= -ACTIVE_MAX_AHEAD_MS
}
