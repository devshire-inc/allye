import { useId, useMemo, type ReactNode } from 'react'
import { Button } from '@v2/ui'

import type { LiveRun, LiveSpec } from '@/types/live.types'

import { AgentText } from '../../components/AgentText'
import { CallMeta, CallOutcome } from '../../components/CallParts'
import { DurationCell } from '../../components/DurationCell'
import { useLiveClarity } from '../../hooks/use-live-clarity'
import { headlineLines, type Clarity } from '../../model/clarity'
import { isEnded } from '../../model/derive'
import { clockSeconds, formatDuration, shortKey, withoutRoleWord } from '../../model/format'
import { noteLabel } from '../../model/note-labels'
import { taskNodeCount } from '../../model/summary'
import type { TimelineCrewEntry, TimelineEntry } from '../../model/timeline'
import { startingText, UNTITLED_TASK, type TreeModel } from '../../model/tree'
import type { ShipEvent } from '../model/ship-events'
import { sessionMs } from '../model/ship-model'
import type { ShipCall, ShipModel } from '../model/ship-model'
import { shipTree, treeLinkOf } from '../model/tree-link'

// What a card tells beyond its rows (ALY-325 AC-07, AC-08): a member's step, what the Commander did, and the question. The parts are the
// flight log's own.

export const LINK = 'h-auto self-start border-ay-a px-ay-10 py-ay-4 font-mono text-ay-sm font-normal text-ay-a hover:text-ay-a coarse:h-auto coarse:min-h-ay-tree-row-touch'

/** The fold is a control of the details, and a phone needs it at the 44 px step; the tree's rows keep theirs. */
const FOLD_TOUCH = 'coarse:min-h-ay-tree-row-touch coarse:items-center'

/** What the Commander did (ALY-284 AC-41): the last lines, whatever line the headline holds. */
const COMMANDER_LINES = 8

/**
 * The step as it stood at the cursor: `call.entry` holds the end of the step, and a replay shows no future. At the head every
 * phrase is applied and the entry goes back as it came.
 */
function entryAtCursor(call: ShipCall, events: readonly ShipEvent[]): TimelineCrewEntry {
  const { entry } = call
  const items = entry.trail?.items ?? []
  const step = entry.stepKey ?? entry.id
  const said = events.filter((event) => event.kind === 'phrase' && event.stepKey === step).length
  if (said >= items.length && call.running === entry.active) return entry
  const trail = entry.trail == null ? null : { ...entry.trail, items: items.slice(0, said), count: Math.max(0, (entry.trail.count ?? items.length) - items.length + said) }
  const clipped = { ...entry, trail, progress: null }
  return call.running ? { ...clipped, active: true, endedAt: null, result: null, chips: [], next: null } : clipped
}

export interface MemberDetailsProps {
  call: ShipCall
  events: readonly ShipEvent[]
  /** The model's clock: a replay's time. */
  clock: number
  run: LiveRun
  specs: readonly LiveSpec[]
  entries: readonly TimelineEntry[]
  compact: boolean
  motion: boolean
  onOpenInTree(nodeId: string | null): void
}

/** The title of a keyed call, from its task node as the tree's row (ALY-284 AC-09): a task with no node or no title has none. */
function callTitle({ nodes }: TreeModel, taskKey: string | null): string | null {
  const title = taskKey === null ? null : nodes.find((node) => node.taskKey === taskKey)?.title
  return title == null || title === UNTITLED_TASK ? null : title
}

/**
 * The tree's call row in the panel's column (ALY-267 AC-45), built from the same parts and model functions: one step segment, its latest.
 * With the clarity layer on it follows the row's rules (ALY-284 AC-09, AC-10, AC-11), on the same test as the row: the layer, not
 * the mission.
 */
export function MemberDetails({ call, events, clock, run, specs, entries, compact, motion, onOpenInTree }: MemberDetailsProps) {
  const entry = useMemo(() => entryAtCursor(call, events), [call, events])
  const tree = useMemo(() => shipTree({ run, entries, specs }), [run, entries, specs])
  const link = treeLinkOf(tree, entry)
  const clarity = useLiveClarity() !== null
  const title = clarity ? callTitle(tree, entry.taskKey) : null
  const starting = startingText(entry, clarity)

  const segment = entry.segment ?? 0
  const startText = entry.start !== null ? withoutRoleWord(entry.start, entry.roleLabel) : null
  // An ended session has no crew out at its head, so a running call is a replay's: its time is event time (D-10), not a live cell.
  const replayed = call.running && isEnded(run)
  const counted = entry.active && entry.trail?.items.length === 0 ? (entry.trail.count ?? 0) : 0

  return (
    <div className="flex min-w-ay-0 flex-col gap-ay-8">
      <span data-part="step-task" className="flex min-w-ay-0 flex-wrap items-baseline gap-ay-8">
        {title === null ? (
          <span className="font-mono text-ay-xs text-ay-t2">{entry.taskKey ?? 'no task key'}</span>
        ) : (
          <span className="min-w-ay-0 text-ay-sm text-ay-t">
            <span className="font-mono text-ay-xs text-ay-t2">{shortKey(entry.taskKey)}</span> · {title}
          </span>
        )}
        <span className="flex-1" />
        <span className="whitespace-nowrap font-mono text-ay-xs tabular-nums text-ay-m">
          {replayed ? `running ${formatDuration(Math.max(0, clock - call.startedAt))}` : <CallMeta entry={entry} />}
        </span>
      </span>
      {segment > 0 ? <span className="font-ay-hud text-ay-2xs text-ay-blue">{`↻ segment ${segment + 1} (resumed)`}</span> : null}
      {link?.round != null ? <span className="font-mono text-ay-xs text-ay-blue">{link.round}</span> : null}
      {title !== null ? null : <span className="min-w-ay-0 text-ay-md text-ay-t">{startText !== null ? <AgentText text={startText} /> : withoutRoleWord(entry.template.start, entry.roleLabel)}</span>}
      {starting !== null ? <span className="font-mono text-ay-xs text-ay-a">{starting}</span> : null}
      {counted > 0 ? (
        <span data-testid="ship-member-count" className="font-mono text-ay-xs text-ay-a">
          <span aria-hidden="true" className={motion ? 'live-blink' : undefined}>
            ···
          </span>{' '}
          {`${counted} actions`}
        </span>
      ) : null}
      <CallOutcome entry={entry} compact={compact} motion={motion} taskNodeCount={taskNodeCount(tree)} foldClass={FOLD_TOUCH} hideHousekeeping={clarity} />
      {link === null ? null : (
        <Button variant="secondary" size="sm" className={LINK} onClick={() => onOpenInTree(link.nodeId)}>
          {`Open in the tree · ${entry.taskKey !== null ? shortKey(entry.taskKey) : entry.roleLabel}`} <span aria-hidden="true">↗</span>
        </Button>
      )}
    </div>
  )
}

/**
 * The card's "N crew calls · M actions" from the events applied, so a replay counts only its past. Unknown actions stay out (D-17).
 * The session's own counted actions came before the phrases the API keeps: a replay holds them for the first of those, or the end.
 * A mission's clarity model has that count at the cursor, its stored phrases included, so they are not counted a second time.
 */
function statsLine(run: LiveRun, events: readonly ShipEvent[], captainCount: number | null): string {
  const unserved = Math.max(0, (run.trail?.count ?? 0) - (run.trail?.items.length ?? 0))
  const reached = !isEnded(run) || events.some((event) => event.kind === 'end' || (event.kind === 'phrase' && event.agent === null))
  let calls = 0
  let actions = captainCount ?? (reached ? unserved : 0)
  for (const event of events) {
    if (event.kind === 'start') {
      calls += 1
      actions += event.hiddenActions
    } else if (event.kind === 'phrase' && (captainCount === null || event.agent !== null)) actions += 1
  }
  return actions > 0 ? `${calls} crew calls · ${actions} actions` : `${calls} crew calls`
}

/** ALY-284 AC-41, AC-42: the headline-class lines with their times, cut at a replay's cursor by the model. No line, no heading. */
function CommanderDid({ clarity }: { clarity: Clarity | null | undefined }) {
  const headingId = useId()
  const lines = clarity?.texts === true ? headlineLines(clarity, COMMANDER_LINES) : []
  if (lines.length === 0) return <span className="font-mono text-ay-xs text-ay-m">no action lines to show</span>
  return (
    <>
      <span id={headingId} className="pt-ay-4 font-ay-hud text-ay-2xs uppercase text-ay-a">
        what the Commander did
      </span>
      <ol aria-labelledby={headingId} className="m-ay-0 flex min-w-ay-0 list-none flex-col gap-ay-8 p-ay-0">
        {lines.map((line, i) => (
          <li key={`${line.atMs}-${i}`} className="flex min-w-ay-0 items-baseline gap-ay-8 text-ay-sm text-ay-t2">
            <span data-time="" className="w-ay-40 shrink-0 font-mono text-ay-2xs tabular-nums text-ay-m">
              {clockSeconds(line.atMs)?.slice(3)}
            </span>
            <AgentText text={line.text} className="truncate" />
          </li>
        ))}
      </ol>
    </>
  )
}

export interface SessionStatsProps {
  run: LiveRun
  model: ShipModel
  events: readonly ShipEvent[]
}

/** The session's numbers, at the foot of its open card. An ended session's time is the model's, which a replay holds at its cursor. */
export function SessionStats({ run, model, events }: SessionStatsProps) {
  return (
      <span data-testid="ship-leader-stats" className="font-mono text-ay-xs text-ay-t2">
        {`${statsLine(run, events, model.clarity?.trailCount ?? null)} · `}
        {isEnded(run) ? formatDuration(sessionMs(run, model.clock)) : <DurationCell startIso={run.startedAt} endIso={null} label="session time" />}
      </span>
  )
}

/** The session seen from its bridge. */
export const LeaderDetails = ({ model }: { model: ShipModel }) => <CommanderDid clarity={model.clarity} />

interface NeedsYouProps {
  who: string
  noteCode: string | null
  motion: boolean
  /** False once only the answer's own state is left to show: the session no longer asks. */
  asking: boolean
  /** What answers it; null keeps the terminal hint. */
  answer: ReactNode
}

/**
 * A replay at a question of the past: nothing waits for an answer now, so nothing asks for one. State rows carry no note code, so
 * the moment is all there is to show.
 */
export function AskedEarlier({ asker }: { asker: string }) {
  return (
    <div role="group" aria-label="Asked earlier" className="flex min-w-ay-0 flex-col gap-ay-8">
      <span className="font-ay-hud text-ay-xs text-ay-m">{`asked here · ${asker}`}</span>
    </div>
  )
}

/**
 * AC-46, BR-05: the view says so, the hand and the alert are in the scene, and the terminal answers unless a slot does (ALY-270
 * AC-09). One component with the slot in one place: needs-you clearing must not remount it, a remount with an open would take the
 * keyboard on a data event, and a state of the answer stays for the owner after the session stopped asking (AC-05).
 */
export function NeedsYou({ who, noteCode, motion, asking, answer }: NeedsYouProps) {
  const label = asking ? noteLabel(noteCode) : null
  return (
    <div role="group" aria-label={asking ? 'Needs you' : 'Your answer'} className="flex min-w-ay-0 flex-col gap-ay-8">
      {asking ? (
        <span className="flex items-center gap-ay-8">
          <span aria-hidden="true" className={motion ? 'live-blink text-ay-warn' : 'text-ay-warn'}>
            ●
          </span>
          <span className="font-ay-hud text-ay-xs text-ay-warn">{`needs you · ${who}`}</span>
        </span>
      ) : null}
      {label === null ? null : <span className="text-ay-md text-ay-t">{label}</span>}
      {answer ?? <span className="text-ay-sm text-ay-m">answer in the terminal</span>}
    </div>
  )
}
