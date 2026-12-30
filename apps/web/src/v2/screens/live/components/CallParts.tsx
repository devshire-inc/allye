import { memo, useMemo } from 'react'
import { PixelIcon } from '@v2/assets'

import { useLiveNow } from '@/hooks/use-live-clock'
import { commandElapsed, entryCommand, type CommandState } from '../model/command-state'
import { commandDuration, type TimelineCrewEntry } from '../model/timeline'
import { callChips } from '../model/summary'
import { ActivityTrail } from './ActivityTrail'
import { AgentText } from './AgentText'
import { DurationCell } from './DurationCell'
import { StepChips } from './StepChips'
import { densityOf } from './tree-view'

// What a crew call shows of its time and its outcome, shared by the tree's call row and the Ship view's detail (ALY-264 AC-20,
// D-10; ALY-267 D-22). The agent's RESULT renders here through `AgentText` only (D-44), so the two can never drift.

const NO_END = 'no end reported'
const COMMAND_CLASS = 'ml-ay-8 inline-flex items-center gap-ay-4'
const COMMAND_ICON = 10

/** A running command, the clock's only reader in a call row: a tick renders this leaf. Never a live region (AC-08). */
export const RunningCommand = memo(function RunningCommand({ atMs }: { atMs: number }) {
  const { ms, noEndReported } = commandElapsed({ state: 'running', atMs, endMs: null }, useLiveNow())
  return (
    <span data-command="running" className={COMMAND_CLASS}>
      <PixelIcon name="hourglass" size={COMMAND_ICON} title="command running" />
      {noEndReported || ms === null ? NO_END : commandDuration(ms)}
    </span>
  )
})

/** The exact state of the entry's command (ALY-270 AC-08, D-11): its hourglass and time, its final time, or no end reported. */
function CommandTime({ command }: { command: CommandState }) {
  if (command.state === 'running') return <RunningCommand atMs={command.atMs} />
  // An end is final: nothing here reads the clock.
  const { ms } = commandElapsed(command, command.atMs)
  return (
    <span data-command={ms === null ? 'no-end' : 'ended'} className={COMMAND_CLASS}>
      {ms === null ? NO_END : `done ${commandDuration(ms)}`}
    </span>
  )
}

/** "running <ticking>", the duration, or "start unknown", then its command when it reports one; nothing for an ended call with no end. */
export function CallMeta({ entry }: { entry: TimelineCrewEntry }) {
  const { trail, active } = entry
  const command = useMemo(() => entryCommand({ trail, active }), [trail, active])
  return (
    <>
      <CallTime entry={entry} />
      {command === null ? null : <CommandTime command={command} />}
    </>
  )
}

function CallTime({ entry }: { entry: TimelineCrewEntry }) {
  if (entry.active) {
    return (
      <>
        running <DurationCell startIso={entry.at} endIso={null} label="running" />
      </>
    )
  }
  if (!entry.startKnown) return <>start unknown</>
  return entry.endedAt ? <DurationCell startIso={entry.at} endIso={entry.endedAt} label="duration" /> : null
}

export interface CallOutcomeProps {
  entry: TimelineCrewEntry
  compact: boolean
  /** Motion allowed (not reduced): the accents are classes only then. */
  motion: boolean
  /** Task nodes of the tree, for the Strategist "✓ N slices" chip (D-20). */
  taskNodeCount: number
  /** Passed to the trail's fold button. */
  foldClass?: string
  /** Leave housekeeping out of the running trail (ALY-284 AC-11). Default false. */
  hideHousekeeping?: boolean
}

/**
 * The activity trail (ALY-264 AC-10, D-12), and once the call ended "↳ <summary>" (none when the row has neither a summary nor a
 * result template: the session row of AC-23) and the D-20 chips, drawn between the trail's stored list and its fold button (board
 * order).
 */
export function CallOutcome({ entry, compact, motion, taskNodeCount, foldClass, hideHousekeeping }: CallOutcomeProps) {
  const running = entry.active
  const trail = entry.trail ?? null
  const result = entry.result ?? entry.template.result
  const { chips, next } = callChips(entry, { taskNodeCount })
  const ended = running ? null : (
    <>
      {result === null ? null : (
        <span className="min-w-ay-0 text-ay-md text-ay-t2">
          ↳ {entry.result ? <AgentText text={entry.result} /> : entry.template.result}
        </span>
      )}
      <StepChips chips={chips} next={next} layout="inline" density={densityOf(compact)} />
    </>
  )
  if (trail === null) return ended
  return (
    <ActivityTrail
      callKey={entry.id}
      items={trail.items}
      count={Math.max(trail.count ?? trail.items.length, trail.items.length)}
      verbs={trail.verbs}
      running={running}
      compact={compact}
      motion={motion}
      foldClass={foldClass}
      hideHousekeeping={hideHousekeeping}
    >
      {ended}
    </ActivityTrail>
  )
}
