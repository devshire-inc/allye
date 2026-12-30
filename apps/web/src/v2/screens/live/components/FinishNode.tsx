import { cva } from 'class-variance-authority'
import { useId, useState } from 'react'
import { CrewGlyph } from '@v2/assets/crew'
import { FOCUS_RING } from '@v2/ui/focus'

import type { ClarityLine } from '../model/clarity'
import type { FinishModel } from '../model/clarity-finish'
import { clockSeconds, formatDuration } from '../model/format'
import { AgentText } from './AgentText'
import { DurationCell } from './DurationCell'
import { TreeChip } from './StepChips'
import { PixelGlyph, TimeCell } from './TreeParts'
import { DENSITY, STAR_GLYPH, densityOf, rail, type TreeDensity } from './tree-view'

// The Finish node (ALY-284 AC-17, AC-18; LcTreeDesk and LcTreePhone v163 `finish`, `capf`, one renderer at two
// densities): after the groups of the flight log, outside the model's nodes (C-05); `data-finish-live` is how follow mode
// finds it while finishing. The head is no control, as on the boards: the caret only says a list is there. The list is the live tail while finishing (no fold on any live `capf`
// row of the golden) and folded once ended. It reads `FinishModel` only, so without texts there is no line (AC-42),
// and a duration to now ticks in `DurationCell`, the one leaf here (NFR-01). `data-captain-fold` stays off the fold:
// that attribute drops the scroll margin, and this list scrolls under the pinned card (AC-15).

/** Phrases of the live tail (the Captain card's AC-13). */
const LINES: Record<TreeDensity, number> = { desk: 3, phone: 2 }

/** The board's 14 glyph in both densities. */
const GLYPH = 14

// Board btnSt of `finish`: lit while finishing, plain with a list, else dashed on nothing at .6.
const box = cva('flex w-full min-w-ay-0 items-center rounded-ay-8 border text-left', {
  variants: {
    look: {
      live: 'border-solid border-ay-a bg-ay-as',
      listed: 'border-solid border-ay-b bg-ay-p',
      quiet: 'border-dashed border-ay-b bg-transparent opacity-60',
    },
  },
})

const GLYPH_TONE: Record<FinishModel['chip']['tone'], string> = { accent: 'text-ay-a', ok: 'text-ay-g', muted: 'text-ay-m' }

/** `MM:SS`, as the Captain card (the board's `hms(at).slice(3)`). */
const phraseClock = (at: string) => clockSeconds(at)?.slice(3) ?? ''

function FinishLines({ lines, live, size, id }: { lines: readonly ClarityLine[]; live: boolean; size: string; id?: string }) {
  return (
    <ol id={id} aria-label="Commander lines" className="m-ay-0 flex min-w-ay-0 list-none flex-col gap-ay-2 p-ay-0">
      {lines.map((line, i) => {
        const newest = live && i === lines.length - 1
        return (
          <li key={`${line.at}-${i}`} data-phrase="" className={`flex min-w-ay-0 items-baseline gap-ay-8 ${size} ${newest ? 'text-ay-t2' : 'text-ay-m'}`}>
            <span className="w-ay-40 shrink-0 font-mono text-ay-2xs tabular-nums text-ay-m">{phraseClock(line.at)}</span>{' '}
            <span data-mark="" aria-hidden="true" className="w-ay-10 shrink-0">
              {newest ? '▸' : '·'}
            </span>{' '}
            <AgentText text={line.text} className="truncate" />
          </li>
        )
      })}
    </ol>
  )
}

export interface FinishNodeProps {
  finish: FinishModel
  compact: boolean
  motion: boolean
}

export function FinishNode({ finish, compact, motion }: FinishNodeProps) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const density = densityOf(compact)
  const d = DENSITY[density]
  const { chip, lines, live, truncated } = finish
  const first = lines[0]
  const listed = first !== undefined
  const shown = live ? lines.slice(-LINES[density]) : open ? lines : []

  let duration = null
  if (listed) duration = finish.durationMs === null ? <DurationCell startIso={first.at} endIso={null} label="finish time" /> : formatDuration(finish.durationMs)

  return (
    <li data-kind="finish" data-depth="1" data-finish-live={live ? '' : undefined}>
      <div className="flex items-start gap-ay-10">
        <TimeCell at={first?.at} align="node" compact={compact} />
        <div data-finish-head="" className={`${box({ look: live ? 'live' : listed ? 'listed' : 'quiet' })} ${d.node}`}>
          <span data-finish-caret="" aria-hidden="true" className="w-ay-12 shrink-0 font-mono text-ay-sm text-ay-m">
            {listed ? '▾' : '·'}
          </span>
          <PixelGlyph d={STAR_GLYPH} name="star" className={GLYPH_TONE[chip.tone]} />
          <span className={`shrink-0 font-mono font-bold ${d.nodeLabel} ${live ? 'text-ay-a' : 'text-ay-t'}`}>Finish</span>
          <span className={`min-w-ay-0 flex-1 truncate ${d.nodeTitle} text-ay-t2`}>{finish.text}</span>
          <TreeChip label={chip.label} tone={chip.tone} dashed={chip.dashed} density={density} />
          <span data-finish-meta="" className={`shrink-0 whitespace-nowrap font-mono tabular-nums ${d.nodeMeta} ${live ? 'text-ay-a' : 'text-ay-m'}`}>
            {truncated !== null ? 'at least ' : null}
            {duration}
          </span>
        </div>
      </div>
      {listed ? (
        <div className="flex items-start gap-ay-10 pt-ay-6">
          <TimeCell at={first.at} align="call" compact={compact} />
          <div data-rail="" className={rail({ density })}>
            {/* Board cardSt, not pinned: live on ay-as with the accent border (the captain works alone), else ay-p. */}
            <div
              data-finish-card=""
              className={[
                'flex min-w-ay-0 flex-1 items-start rounded-ay-12 border',
                compact ? 'gap-ay-8 p-ay-8' : 'gap-ay-10 px-ay-12 py-ay-10',
                live ? 'border-ay-a bg-ay-as' : 'border-ay-b bg-ay-p',
              ].join(' ')}
            >
              <span className={['flex shrink-0 items-center justify-center rounded-ay-8 bg-ay-p text-ay-a ring-1 ring-ay-a', d.glyphBox, live && motion ? 'live-bob' : ''].filter(Boolean).join(' ')}>
                <CrewGlyph role="mothership" size={GLYPH} />
              </span>
              <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
                <span className="font-ay-hud text-ay-xs uppercase text-ay-a">Commander</span>
                {shown.length > 0 ? <FinishLines lines={shown} live={live} size={d.progress} id={live ? undefined : listId} /> : null}
                {truncated !== null ? (
                  <span data-finish-note="" className="truncate font-mono text-ay-xs text-ay-m">
                    showing the newest {live ? shown.length : truncated.shown} of {truncated.count}
                  </span>
                ) : null}
                {live ? null : (
                  <button
                    type="button"
                    data-finish-fold=""
                    aria-expanded={open}
                    aria-controls={open ? listId : undefined}
                    onClick={() => setOpen(!open)}
                    className={`relative cursor-pointer self-start rounded-ay-8 border border-dashed border-ay-b2 bg-transparent px-ay-8 py-ay-2 font-mono ${d.fold} text-ay-m coarse:after:absolute coarse:after:inset-x-ay-0 coarse:after:-inset-y-ay-14 ${FOCUS_RING}`}
                  >
                    {`${open ? '▾' : '▸'} ${lines.length} Commander actions`}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </li>
  )
}
