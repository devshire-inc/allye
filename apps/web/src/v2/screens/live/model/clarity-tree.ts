import type { LiveEventsPage, LiveRun, LiveSpec } from '@/types/live.types'
import { clarityOf, clarityTasks, gateTrail, missionSpec, runPr, stepLine, type Clarity } from './clarity'
import { finishOf, type FinishModel } from './clarity-finish'
import { cardStats, isEnded, type CardStats } from './derive'
import { runGates } from './gates'
import { isUnsuccessful } from './summary'
import { captainTrail, type TimelineCrewEntry, type TimelineEntry } from './timeline'

// The tree's adapter of the clarity model (ALY-284 C-02): the selected session, read from its merged entries and pages.

export interface TreeClarity {
  clarity: Clarity
  finish: FinishModel
}

export interface TreeClarityInput {
  run: LiveRun
  /** `mergeTimeline` of the run. */
  entries: readonly TimelineEntry[]
  specs: readonly LiveSpec[]
  pages: readonly LiveEventsPage[]
  detailedLive: boolean
}

const isCrew = (e: TimelineEntry): e is TimelineCrewEntry => e.kind === 'crew'

const endsOf = (watchers: readonly TimelineCrewEntry[]) => watchers.flatMap((e) => (e.endedAt !== null ? [Date.parse(e.endedAt)] : []))

/** ALY-325 AC-14: a Watcher that failed or was blocked approves nothing, whatever gate it sends. */
const approves = (e: TimelineCrewEntry) => e.role === 'watcher' && e.report?.gate === 'WATCHER_APPROVED' && !isUnsuccessful(e)

/** A task of `spec` left done after the Watcher gate passed: the newest approval, any ended Watcher only when the run's gates alone report the pass. */
function reopenedAfterWatcher(entries: readonly TimelineEntry[], crew: readonly TimelineCrewEntry[], spec: LiveSpec, gatePassed: boolean): boolean {
  const watchers = crew.filter((e) => e.role === 'watcher' && !isUnsuccessful(e))
  const approved = endsOf(watchers.filter(approves))
  const ends = approved.length > 0 || !gatePassed ? approved : endsOf(watchers)
  if (ends.length === 0) return false
  const watcherEnd = Math.max(...ends)
  const keys = new Set(spec.tasks.map((t) => t.key))
  return entries.some((e) => e.kind === 'task' && e.from === 'done' && keys.has(e.taskKey) && Date.parse(e.at) > watcherEnd)
}

/** Null for a session that is not a mission. The trail is gated before anything reads it (AC-42). */
export function treeClarity({ run, entries, specs, pages, detailedLive }: TreeClarityInput): TreeClarity | null {
  const crew = entries.filter(isCrew).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const keysOf = (list: readonly TimelineCrewEntry[]) => list.flatMap((e) => e.taskKey ?? [])
  const spec = missionSpec(run, specs, keysOf(crew.filter((e) => e.active)), keysOf(crew))
  if (spec === null) return null
  const { trail, texts } = gateTrail(captainTrail({ pages, run }), detailedLive)
  const gatePassed = runGates(run.gates).has('watcher')
  const clarity = clarityOf({
    tasks: clarityTasks(spec),
    steps: crew.map((e) => ({ taskKey: e.taskKey, running: e.active, role: e.role, roleLabel: e.roleLabel, line: texts ? stepLine(e.trail) : null })),
    mode: run.mode,
    watcherPassed: gatePassed || crew.some(approves),
    reopenedAfterWatcher: reopenedAfterWatcher(entries, crew, spec, gatePassed),
    pr: runPr(run.pr),
    state: isEnded(run) ? 'ended' : run.state,
    trail,
    texts,
  })
  return { clarity, finish: finishOf(clarity, crew) }
}

/**
 * The card's "<calls> crew calls · <actions> actions" with the captain's actions joined from the stored head-page
 * trail and the snapshot (ALY-286, LV-157): the run-ended delta nulls `run.trail`, the stored `runTrail` keeps the
 * count, so it holds after the end; `joinTrail` takes the larger count, so a live run never counts the captain twice.
 * Only the count passes (gate closed), never a phrase.
 */
export function sessionCardStats(entries: readonly TimelineEntry[], pages: readonly LiveEventsPage[], run: LiveRun): CardStats {
  return cardStats(entries, gateTrail(captainTrail({ pages, run }), false).trail)
}
