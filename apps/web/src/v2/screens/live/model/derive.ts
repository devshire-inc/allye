import type {
  LiveRun,
  LiveSpec,
  LiveSpecTask,
  LiveTaskStatus,
  LiveTrail,
} from '@/types/live.types'
import { crewRole } from './crew-names'
import { roleLabel, SHORT_ID_PLACEHOLDER, shortKey, stateLabel } from './format'
import { safeSpecKey, type TimelineCrewEntry, type TimelineEntry } from './timeline'

// Pure derivations of the Live screen (ALY-204 D-04). They take the snapshot, never read the
// clock and never recompute `attention` (BR-04).

export function isEnded(run: LiveRun): boolean {
  return run.endedAt !== null || run.state === 'ended'
}

/** Lower is shown first: bridge before session, live before ended, attention lifts one step. */
export function runRank(run: LiveRun): number {
  return (run.role === 'bridge' ? 0 : 2) + (isEnded(run) ? 4 : 0) - (run.attention ? 1 : 0)
}

function time(iso: string): number {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

/**
 * Runs without a `shortId` last (BR-02), then rank ascending, then `startedAt` ascending (so an arrival appends), then
 * `shortId` (D-02; ALY-264 AC-05, D-15). The last event never moves a run.
 */
export function compareRuns(a: LiveRun, b: LiveRun): number {
  return (
    Number(a.shortId === null) - Number(b.shortId === null) ||
    runRank(a) - runRank(b) ||
    time(a.startedAt) - time(b.startedAt) ||
    compareShortIds(a.shortId, b.shortId)
  )
}

function compareShortIds(a: string | null, b: string | null): number {
  if (a === null || b === null) return 0 // both null (the sort is stable): the null check above ordered the rest
  return a < b ? -1 : a > b ? 1 : 0
}

export function orderRuns(runs: readonly LiveRun[]): LiveRun[] {
  return [...runs].sort(compareRuns)
}

/**
 * The strip order (ALY-264 AC-05, D-15). Not frozen, or frozen without previous ids: the base order (`orderRuns`).
 * Frozen (the pointer is over the strip or keyboard focus is visible inside it): the runs still in `runs` keep their
 * place in `prevIds` (with their new data, so badges stay live; an ended run keeps its slot), and runs not in
 * `prevIds` are appended in base order. Ids no longer in `runs` drop out (there is no data left to draw). Pure.
 */
export function stableOrder(prevIds: readonly string[] | null, runs: readonly LiveRun[], frozen: boolean): LiveRun[] {
  const base = orderRuns(runs)
  if (!frozen || prevIds === null) return base
  const byId = new Map(runs.map((run) => [run.id, run]))
  const kept: LiveRun[] = []
  const placed = new Set<string>()
  for (const id of prevIds) {
    const run = byId.get(id)
    if (run && !placed.has(id)) {
      kept.push(run)
      placed.add(id)
    }
  }
  return [...kept, ...base.filter((run) => !placed.has(run.id))]
}

export type LiveTaskView = LiveTaskStatus | 'blocked'

/** `blocked` only when the server says so and the task is still `todo` (BR-05). */
export function taskView(task: Pick<LiveSpecTask, 'status' | 'blocked'>): LiveTaskView {
  return task.blocked && task.status === 'todo' ? 'blocked' : task.status
}

export interface LiveLevel {
  done: number
  total: number
  /** done / total, 0 when the spec has no live task. */
  ratio: number
}

/** Done tasks over all non-cancelled tasks (BR-05). A spec without live tasks is 0/0 with ratio 0. */
export function specLevel(spec: Pick<LiveSpec, 'tasks'>): LiveLevel {
  const live = spec.tasks.filter((t) => t.status !== 'cancelled')
  const done = live.filter((t) => t.status === 'done').length
  return { done, total: live.length, ratio: live.length ? done / live.length : 0 }
}

export function specsByKey(snapshot: { readonly specs: readonly LiveSpec[] }): Map<string, LiveSpec> {
  return new Map(snapshot.specs.map((s) => [s.key, s]))
}

/** The bound spec key of a run, or null for a null or hidden binding. */
export function runSpecKey(run: LiveRun): string | null {
  const b = run.binding
  return b && !('hidden' in b) ? b.spec.key : null
}

/** Most spec keys of one session (ALY-257 D-12). */
export const RUN_SPEC_KEYS_MAX = 8

/**
 * The spec keys of a session (ALY-259 BR-06, D-42; ALY-264 AC-06, D-01, D-17): `run.specKeys` (the one the
 * session works on first, at most 8) when the API sends it, an empty list meaning "no spec"; the bound spec key only
 * when it sends none (an older API). Only spec-key shapes, without repeats. Empty for a plain session or a hidden binding.
 */
export function runSpecKeys(run: LiveRun): string[] {
  const out: string[] = []
  const add = (key: unknown) => {
    const safe = safeSpecKey(key)
    if (safe !== null && !out.includes(safe) && out.length < RUN_SPEC_KEYS_MAX) out.push(safe)
  }
  if (Array.isArray(run.specKeys)) run.specKeys.slice(0, RUN_SPEC_KEYS_MAX).forEach(add)
  else add(runSpecKey(run))
  return out
}

/**
 * The spec the session works on (ALY-264 AC-06 amended 2026-10-30, D-01 app clause): the strong binding's spec
 * (`binding.spec`, launch or task_start) when it is visible and a valid spec key, else `specKeys[0]`; a spec the
 * session only read never takes over. Null is "no spec" (both empty). A display hint only, never authorization.
 */
export function workingOnKey(run: LiveRun): string | null {
  return safeSpecKey(runSpecKey(run)) ?? runSpecKeys(run)[0] ?? null
}

/**
 * Every spec key of a session with the working-on key first (ALY-264 AC-06 v4): `workingOnKey`, then the other
 * `runSpecKeys` in their order. A bound spec that `specKeys` does not carry is still a session spec; empty is "no spec".
 */
export function sessionSpecKeys(run: LiveRun): string[] {
  const keys = runSpecKeys(run)
  const working = workingOnKey(run)
  return working === null ? keys : [working, ...keys.filter((key) => key !== working)]
}

/** The readable specs of a session, in `runSpecKeys` order; keys missing from the snapshot are skipped. */
export function sessionSpecs(snapshot: { readonly specs: readonly LiveSpec[] }, run: LiveRun): LiveSpec[] {
  const byKey = specsByKey(snapshot)
  return runSpecKeys(run).flatMap((key) => {
    const spec = byKey.get(key)
    return spec ? [spec] : []
  })
}

export function runTaskKey(run: LiveRun): string | null {
  const b = run.binding
  return b && !('hidden' in b) ? b.taskKey : null
}

export function isHiddenBinding(run: LiveRun): boolean {
  return run.binding !== null && 'hidden' in run.binding
}

/** Level of the run's bound spec; null when it has no readable spec (design "no spec"). */
export function runLevel(run: LiveRun, specs: ReadonlyMap<string, LiveSpec>): LiveLevel | null {
  const key = runSpecKey(run)
  const spec = key ? specs.get(key) : undefined
  return spec ? specLevel(spec) : null
}

export function runningSubagentCount(run: LiveRun): number {
  return run.subagents.filter((s) => s.state === 'running').length
}

export type SessionChipKind = 'ended' | 'error' | 'needs_you' | 'crew_out' | 'captain' | 'working'
export type SessionChipTone = 'muted' | 'red' | 'warn' | 'accent'

/** The session chip (ALY-264 AC-27): `label` is `${glyph} ${word}`, fixed words only. */
export interface SessionChip {
  kind: SessionChipKind
  glyph: string
  word: string
  label: string
  tone: SessionChipTone
}

function chip(kind: SessionChipKind, glyph: string, word: string, tone: SessionChipTone): SessionChip {
  return { kind, glyph, word, label: `${glyph} ${word}`, tone }
}

/**
 * The one session chip of the tree root, the session card, the strip card and the now marker (ALY-264 AC-27, BR-01,
 * D-11; LtTreeDesk/LtTreePhone `sessChip`), by precedence: "✓ ended" once the run ended (a step with no stop never
 * keeps it active), "✕ error", "? needs you" (wins over crew out, where the boards show crew out),
 * "▶ crew out N" while N crew steps run, else "▶ working" (an idle session too: never idle, Q-03). A mission passes its
 * `stageShort` (`Clarity`): with no step running its last row reads "▶ commander · <stage>" instead (ALY-284 AC-19). Pure.
 */
export function sessionChip(run: LiveRun, stageShort?: string | null): SessionChip {
  if (isEnded(run)) return chip('ended', '✓', 'ended', 'muted')
  if (run.state === 'error') return chip('error', '✕', 'error', 'red')
  if (run.state === 'waiting_input') return chip('needs_you', '?', 'needs you', 'warn')
  const crew = runningSubagentCount(run)
  if (crew > 0) return chip('crew_out', '▶', `crew out ${crew}`, 'accent')
  if (stageShort) return chip('captain', '▶', `commander · ${stageShort}`, 'accent')
  return chip('working', '▶', 'working', 'accent')
}

/** "<calls> crew calls · <actions> actions" of the session card (ALY-264 AC-28); the duration comes from the clock. */
export interface CardStats {
  /** Crew step segments (one crew entry per segment, ALY-264 D-05). */
  calls: number
  /** Sum of the known trail counts (`activityCount`, D-06); null when none is known (no activity, D-17). */
  actions: number | null
}

/**
 * Card stats from the merged entries (ALY-264 AC-28; LtTreeDesk `crew`/`acts`): calls are the crew entries, actions
 * the sum of their trail counts plus the run-level trail (main-session tools, as the boards add the session's own
 * actions). A null count adds 0; when no count is known at all, actions stay null and the card omits them. Pure.
 */
export function cardStats(entries: readonly TimelineEntry[], runTrail?: Pick<LiveTrail, 'count'> | null): CardStats {
  const crew = entries.filter((e): e is TimelineCrewEntry => e.kind === 'crew')
  const counts = [...crew.map((e) => trailCount(e.trail)), trailCount(runTrail)].filter((n): n is number => n !== null)
  return { calls: crew.length, actions: counts.length > 0 ? counts.reduce((a, n) => a + n, 0) : null }
}

function trailCount(trail: Pick<LiveTrail, 'count'> | null | undefined): number | null {
  const n = trail?.count
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : null
}

/** "<n> idle/working flips hidden" (ALY-264 AC-28, D-11): `run.stateFlips` when it is a count above 0, else null. */
export function flipsHidden(run: LiveRun): number | null {
  const n = run.stateFlips
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

const NOTE_STATES = new Set(['waiting_input', 'idle', 'error'])

/**
 * The one-line status of a run: `working · bridge mission · 3.1 · 2 crew out · Edit`.
 * Waiting, idle and error runs show the note code, the others the current tool.
 * The note is the server's `noteCode` as is; the screen may map codes to copy.
 */
export function sessionLine(run: LiveRun): string {
  const ended = isEnded(run)
  const parts: string[] = [ended ? stateLabel('ended') : stateLabel(run.state)]
  if (run.role === 'bridge') parts.push(run.mode ? `bridge ${run.mode}` : 'bridge')
  const taskKey = runTaskKey(run)
  if (taskKey) parts.push(shortKey(taskKey))
  const crew = runningSubagentCount(run)
  if (crew) parts.push(`${crew} crew out`)
  const tail = !ended && NOTE_STATES.has(run.state) ? run.noteCode : run.tool
  if (tail) parts.push(tail)
  return parts.join(' · ')
}

/**
 * Who is on each task key right now (LtDesk engine `who`: `<role> · <session>`): a running subagent
 * (`engineer · a1b2`) wins over a live run bound to the task (`claude-code · a1b2`). Later running subagents
 * overwrite earlier ones. Session tasks pass only the selected run (ALY-259 BR-06).
 */
export function whoIsOnTask(runs: readonly LiveRun[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const run of runs) {
    if (isEnded(run)) continue
    for (const sub of run.subagents) {
      if (sub.state === 'running' && sub.taskKey) {
        out[sub.taskKey] = `${roleLabel(crewRole(sub.role, sub, run.role), sub.type).toLowerCase()} · ${run.shortId ?? SHORT_ID_PLACEHOLDER}`
      }
    }
  }
  for (const run of runs) {
    const taskKey = runTaskKey(run)
    if (taskKey && !isEnded(run) && !Object.prototype.hasOwnProperty.call(out, taskKey)) {
      out[taskKey] = `${run.agentKind} · ${run.shortId ?? SHORT_ID_PLACEHOLDER}`
    }
  }
  return out
}
