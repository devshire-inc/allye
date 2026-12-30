import type { LiveRun, LiveSpec } from '@/types/live.types'
import { clarityOf, clarityTasks, gateTrail, missionSpec, runningSubagentKeys, runPr, stepLine, subagentKeys, type Clarity } from './clarity'
import { isEnded } from './derive'
import { crewRole, isKnownRole } from './crew-names'
import { crewLabel, outcomeView } from './format'
import { runGates } from './gates'
import { captainTrail, safeTaskKey } from './timeline'

// The snapshot's adapter of the clarity model (ALY-284 C-02): a session with no events pages, as the strip and the fleet
// rows see the runs they do not select. It has no task history, so a reopen is never known here.

/** ALY-325 AC-14: such a Watcher approves nothing, whatever gate it sends. */
const UNSUCCESSFUL: ReadonlySet<string> = new Set(['fail', 'blocked'])

export interface SnapshotClarityInput {
  run: LiveRun
  specs: readonly LiveSpec[]
  detailedLive: boolean
}

/** Null for a session that is not a mission. The trail is gated before anything reads it (AC-42). */
export function snapshotClarity({ run, specs, detailedLive }: SnapshotClarityInput): Clarity | null {
  const spec = missionSpec(run, specs, runningSubagentKeys(run), subagentKeys(run))
  if (spec === null) return null
  const ended = isEnded(run)
  const { trail, texts } = gateTrail(captainTrail({ pages: [], run }), detailedLive)
  const subagents = [...run.subagents].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  return clarityOf({
    tasks: clarityTasks(spec),
    steps: subagents.map((s) => ({ ...s, role: crewRole(s.role, s, run.role) })).map((s) => ({
      taskKey: safeTaskKey(s.taskKey),
      running: !ended && s.state === 'running',
      role: isKnownRole(s.role) ? s.role : null,
      roleLabel: crewLabel(s.role, s.type),
      line: texts ? stepLine(s.trail) : null,
    })),
    mode: run.mode,
    watcherPassed: runGates(run.gates).has('watcher') || subagents.some((s) => s.role === 'watcher' && s.gate === 'WATCHER_APPROVED' && !UNSUCCESSFUL.has(outcomeView(s.outcomeCode ?? s.outcome).word)),
    reopenedAfterWatcher: false,
    pr: runPr(run.pr),
    state: ended ? 'ended' : run.state,
    trail,
    texts,
  })
}
