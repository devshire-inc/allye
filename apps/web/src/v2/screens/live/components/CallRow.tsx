import { cva } from 'class-variance-authority'
import { CrewGlyph } from '@v2/assets/crew'

import type { LiveSpec } from '@/types/live.types'
import { shortKey, withoutRoleWord } from '../model/format'
import type { OpenKey } from '../model/peek'
import { isBlocking } from '../model/summary'
import type { TreeCallRow } from '../model/tree'
import { AgentText } from './AgentText'
import { CallMeta, CallOutcome } from './CallParts'
import { KeyLink } from './KeyLink'
import { TimeCell } from './TreeParts'
import { DENSITY, densityOf, isDeep, rail } from './tree-view'

// One call row of the flight-log tree (ALY-264 AC-20, D-10; LtTreeDesk and LtTreePhone v149 `pushCall`): one stored
// step segment, at the density of the tree (`DENSITY`: the phone draws the 24 glyph box, no time column). The role
// glyph (accent ring, glow and bob while running), the role label in Silkscreen (`font-ay-hud`), the START text
// without its leading role word, and at the right "running <ticking>" or the duration; while running a
// "progress" tag with "N actions so far" (desktop), "▸ starting…" before the first phrase and the activity trail
// whose newest phrase is PROGRESS (ALY-264.9, AC-10, D-12; `ActivityTrail`); once ended "↳ <summary>" (none when the
// row has neither a summary nor a result template: the session row of AC-23), the D-20 chips and the trail folded to
// "▸ N actions · <verbs>" (`CallParts`, shared with the ship's detail). Agent texts go through `AgentText` only (D-44); the only link
// is the step's own task key.
// ALY-284 AC-09: with a task title the START text gives way to "<short key> · <title>", the short key still that link.
// Durations tick on the shared clock (`DurationCell`); the row holds no timer.

// Board cardSt: radius 10 is 8 (gap and padding by density); the running call sits on `as` with an inset `b2` ring.
const card = cva('flex min-w-ay-0 items-start rounded-ay-8', {
  variants: { running: { true: 'bg-ay-as ring-1 ring-inset ring-ay-b2', false: 'bg-transparent' } },
  defaultVariants: { running: false },
})

// Board nodeSt: 28 square (phone 24, by density), radius 7 is 8, on `p`; accent ring and glow while running, amber
// after a blocking result.
const glyphBox = cva('flex shrink-0 items-center justify-center rounded-ay-8 bg-ay-p ring-1', {
  variants: {
    look: {
      running: 'text-ay-a ring-ay-a shadow-ay-glow',
      warn: 'text-ay-warn ring-ay-b2',
      ended: 'text-ay-t2 ring-ay-b2',
    },
  },
  defaultVariants: { look: 'ended' },
})

export interface CallRowProps {
  row: TreeCallRow
  specs: readonly LiveSpec[]
  onOpenKey: OpenKey
  compact: boolean
  /** Motion allowed (not reduced): the accents are classes only then. */
  motion: boolean
  /** The call started after the tree mounted: its card rises once. */
  rise: boolean
  /** Task nodes of the tree, for the Strategist "✓ N slices" chip (D-20). */
  taskNodeCount: number
  /** The title of the step's task (ALY-284 AC-09); absent: the row shows the dispatch description. */
  taskTitle?: string
  /** Leave housekeeping out of the running trail (ALY-284 AC-11). */
  hideHousekeeping?: boolean
}

export function CallRow({ row, specs, onOpenKey, compact, motion, rise, taskNodeCount, taskTitle, hideHousekeeping }: CallRowProps) {
  const { entry } = row
  const running = entry.active

  const trail = entry.trail ?? null
  // The received count, for the progress tag and "N actions so far" (AC-21: never the revealed one).
  const actions = trail === null ? null : Math.max(trail.count ?? trail.items.length, trail.items.length)
  const showProgress = running && (actions ?? 0) > 0

  const look = running ? 'running' : isBlocking(entry) ? 'warn' : 'ended'
  const density = densityOf(compact)
  const d = DENSITY[density]
  const startText = entry.start !== null ? withoutRoleWord(entry.start, entry.roleLabel) : null

  return (
    <li data-kind="call" data-depth={row.depth} data-entry-id={entry.id} data-row-id={row.id} data-running={running ? 'true' : 'false'}>
      <div className="flex items-start gap-ay-10">
        <TimeCell at={entry.at} align="call" kind={entry.startKnown ? 'start' : 'stop'} compact={compact} />
        <div data-rail="" className={rail({ par: row.par, density, deep: isDeep(row.depth) })}>
          <div className={[card({ running }), d.card, rise ? 'live-rise' : ''].filter(Boolean).join(' ')}>
            <span data-call-glyph="" className={[glyphBox({ look }), d.glyphBox, running && motion ? 'live-bob' : ''].filter(Boolean).join(' ')}>
              <CrewGlyph role={entry.role} size={d.glyph} />
            </span>
            <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
              <span className="flex min-w-ay-0 flex-wrap items-baseline gap-ay-8">
                <span className={`shrink-0 font-ay-hud ${d.role} ${running ? 'text-ay-a' : 'text-ay-t2'}`}>{entry.roleLabel}</span>
                {entry.taskKey !== null && taskTitle === undefined ? <KeyLink value={entry.taskKey} specs={specs} onOpen={onOpenKey} className="text-ay-sm" /> : null}
                <span className={`min-w-ay-0 flex-1 ${d.start} ${running ? 'text-ay-t' : 'text-ay-t2'}`}>
                  {entry.taskKey !== null && taskTitle !== undefined ? (
                    <>
                      <KeyLink value={entry.taskKey} label={shortKey(entry.taskKey)} specs={specs} onOpen={onOpenKey} className="text-ay-sm" /> · {taskTitle}
                    </>
                  ) : startText !== null ? (
                    <AgentText text={startText} />
                  ) : (
                    withoutRoleWord(entry.template.start, entry.roleLabel)
                  )}
                </span>
                <span
                  data-call-meta=""
                  className={`shrink-0 whitespace-nowrap font-mono ${d.callMeta} tabular-nums ${running ? 'text-ay-a' : 'text-ay-m'}`}
                >
                  <CallMeta entry={entry} />
                </span>
              </span>
              {showProgress ? (
                <span className="flex items-center gap-ay-8">
                  <span className="shrink-0 rounded-ay-4 border border-ay-a px-ay-4 font-ay-hud text-ay-2xs text-ay-a">progress</span>
                  {!compact && actions !== null && actions > 0 ? (
                    <span className="font-mono text-ay-2xs text-ay-m">{`${actions} actions so far`}</span>
                  ) : null}
                </span>
              ) : null}
              {row.starting !== null ? <span className="font-mono text-ay-xs text-ay-a">{row.starting}</span> : null}
              <CallOutcome entry={entry} compact={compact} motion={motion} taskNodeCount={taskNodeCount} hideHousekeeping={hideHousekeeping} />
            </div>
          </div>
        </div>
      </div>
    </li>
  )
}
