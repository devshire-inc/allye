import type { LiveTaskStatus, LiveTrailItem } from '@/types/live.types'
import { clarityOf, clarityTasks, missionSpec, stepLine, type Clarity, type ClarityStep } from '../../model/clarity'
import { appliedSessionItems, type ShipEvent, type ShipInput, type ShipStartEvent, type ShipStopEvent, type ShipTaskEvent } from './ship-events'
import type { ShipModel } from './ship-model'
import { runShipGates } from './ship-roles'

// The ship's adapter of the clarity model (ALY-284 C-02, AC-25): the state at the cursor, never the final snapshot. Steps, task
// moves and gates come from the events applied; only the head of the list, the live state, reads the run itself. `sessionTrail` is
// already gated (`gateTrail` in the host), so no phrase gets here with Detailed Live off.

export type ShipClarityFacts = Pick<ShipModel, 'calls' | 'tasks' | 'gates' | 'pr' | 'sessionEnded' | 'atHead'> & {
  /** The whole list: a task's status before its first move lives in that move. */
  events: readonly ShipEvent[]
  /** The events of this point, oldest first. */
  applied: readonly ShipEvent[]
}

/** A crew member's phrases as far as the clock: its entry holds the end of the step. */
const itemsAt = ({ entry }: ShipStartEvent, clock: number): LiveTrailItem[] => (entry.trail?.items ?? []).filter((item) => !(Date.parse(item.at) > clock))

/** One step per start, in dispatch order. */
function stepsAt(applied: readonly ShipEvent[], sessionEnded: boolean, texts: boolean, clock: number): ClarityStep[] {
  const stopped = new Set(applied.flatMap((e) => (e.kind === 'stop' ? [e.stepKey] : [])))
  return applied.flatMap((e) =>
    e.kind !== 'start'
      ? []
      : [{ taskKey: e.taskKey, running: !sessionEnded && !stopped.has(e.stepKey), role: e.role, roleLabel: e.entry.roleLabel, line: texts ? stepLine({ items: itemsAt(e, clock) }) : null }],
  )
}

/** The tree's rule on the ship's events: a task left done after the newest approval, any ended Watcher only when the run's gates alone report the pass. */
function reopenedAfterWatcher({ applied, calls }: ShipClarityFacts, keys: ReadonlySet<string>, gatePassed: boolean): boolean {
  const watchers = applied.filter((e): e is ShipStopEvent => e.kind === 'stop' && calls.get(e.agent)?.role === 'watcher' && e.unsuccessful !== true)
  const approved = watchers.filter((e) => e.gate === 'watcher')
  const ends = (approved.length > 0 || !gatePassed ? approved : watchers).map((e) => e.t)
  if (ends.length === 0) return false
  const watcherEnd = Math.max(...ends)
  return applied.some((e): e is ShipTaskEvent => e.kind === 'task' && e.from === 'done' && keys.has(e.taskKey) && e.t > watcherEnd)
}

/**
 * Every task's status at the cursor. `tasks` has no task cancelled by the end of the session, and that end is no fact of a past
 * cursor: such a task stands on its moves, so the crates can keep their own rule.
 */
function statusesAt({ tasks, events, applied, atHead }: ShipClarityFacts): ReadonlyMap<string, LiveTaskStatus> {
  if (atHead) return tasks
  const statuses = new Map<string, LiveTaskStatus>()
  for (const e of events) if (e.kind === 'task' && !statuses.has(e.taskKey)) statuses.set(e.taskKey, e.from)
  for (const e of applied) if (e.kind === 'task') statuses.set(e.taskKey, e.to)
  return statuses
}

/** Null for a session that is not a mission. `clock` is the data time of the cut, `CLARITY_HEAD` at the head. */
export function shipClarity(input: ShipInput, facts: ShipClarityFacts, clock: number): Clarity | null {
  const { run, specs, sessionTrail } = input
  const { applied, gates, pr, sessionEnded, atHead } = facts
  const trail = sessionTrail ?? null
  const texts = trail !== null && trail.items.length > 0
  const steps = stepsAt(applied, sessionEnded, texts, clock)

  const spec = missionSpec(run, specs, steps.flatMap((s) => (s.running && s.taskKey !== null ? [s.taskKey] : [])), steps.flatMap((s) => s.taskKey ?? []))
  if (spec === null) return null

  const items = texts ? appliedSessionItems(input, applied) : []
  // The counted actions came before the phrases the API keeps, so a replay holds them for the first of those.
  const unserved = (trail?.count ?? 0) - (trail?.items.length ?? 0)
  const count = atHead ? (trail?.count ?? 0) : items.length === 0 ? 0 : unserved + items.length

  const statuses = statusesAt(facts)
  return clarityOf(
    {
      tasks: clarityTasks(spec).map((task) => ({ ...task, status: statuses.get(task.key) ?? task.status })),
      steps,
      mode: run.mode,
      watcherPassed: gates.watcher,
      reopenedAfterWatcher: reopenedAfterWatcher(facts, new Set(spec.tasks.map((t) => t.key)), atHead && runShipGates(run.gates).watcher),
      pr,
      state: sessionEnded ? 'ended' : atHead ? run.state : 'running',
      trail: trail === null ? null : { items, count },
      texts,
    },
    clock,
  )
}
