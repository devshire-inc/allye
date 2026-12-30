import { Fragment, useEffect, useId, useState, type ReactNode, type RefObject } from 'react'
import { CrewGlyph } from '@v2/assets/crew'
import { Button } from '@v2/ui'
import { FOCUS_RING } from '@v2/ui/focus'

import { pinnedHeight } from '../hooks/use-follow'
import type { Clarity, ClarityLine } from '../model/clarity'
import { clockSeconds } from '../model/format'
import { AgentText } from './AgentText'
import { CaptainElapsed, CaptainHeadline } from './CaptainElapsed'
import { TreeChip } from './StepChips'
import { TaskPips } from './TaskPips'
import { useAnswerOffered } from './TreeRows'
import { TimeCell } from './TreeParts'
import { DENSITY, densityOf, type TreeDensity } from './tree-view'

// The Captain card (ALY-284 AC-12, AC-13, AC-14, AC-16, D-03; LcTreeDesk and LcTreePhone v163 `capRow`, one renderer at
// two densities): pinned at the top of the flight log, on the page background, out of the tree's row list. It reads
// `Clarity` only: without texts the model carries no phrase and the card is the structure (AC-42), and what moves with
// the clock sits in the `CaptainElapsed` leaves (AC-56). Not a live region: `AttentionAnnouncer` stays the only one. The
// card's height reaches the scroll margin of the rows as a style (AC-15, C-06), never through state.

/** Phrases of the live card (AC-13). */
const LINES: Record<TreeDensity, number> = { desk: 3, phone: 2 }

/** The board's 14 glyph in both densities (the tree's rows have 16 and 14). */
const GLYPH = 14

const HEIGHT_VAR = '--ay-live-captain-h'

/** `MM:SS`, as the activity trail (the board's `hms(at).slice(3)`). */
const phraseClock = (at: string) => clockSeconds(at)?.slice(3) ?? ''

/** The board's sub line; only a withheld trail (AC-42) leaves a count on an ended card, where the fold has nothing to open. */
function subLine(c: Clarity): ReactNode {
  const count = c.trailCount ?? 0
  if (!c.texts) return count > 0 ? `${count} actions` : null
  if (c.ended) return null
  if (c.crewOut === 0) return count > 0 ? `${count} actions so far` : null
  return (
    <>
      {`crew out ${c.crewOut}:  `}
      {c.crewLines.map(({ role, line }, i) => (
        <Fragment key={i}>
          {i > 0 ? '   ' : ''}
          {`${role} · `}
          <AgentText text={line} />
        </Fragment>
      ))}
    </>
  )
}

function PhraseList({ lines, live, size, id }: { lines: readonly ClarityLine[]; live: boolean; size: string; id?: string }) {
  return (
    <ol id={id} className={`m-ay-0 flex min-w-ay-0 list-none flex-col gap-ay-2 p-ay-0 ${live ? '' : 'live-captain-list'}`}>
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

export interface CaptainCardProps {
  runId: string
  clarity: Clarity
  compact: boolean
  motion: boolean
  /** The pinned element: read at scroll time by follow mode for its height. */
  pinnedRef: RefObject<HTMLDivElement | null>
  /** The server's needs-you state of this run (ALY-286.11); the card then points at the answer. */
  needsYou?: boolean
  /** The "Answer" control: pauses follow and brings the row's answer slot into view. It never answers. */
  onAnswer?: () => void
}

/** Needs you: "Answer" when a request can be decided here (the slot stays in its row, with its gates), else the terminal (ALY-286.11). */
function AnswerPointer({ onAnswer }: { onAnswer?: () => void }) {
  const offered = useAnswerOffered()
  if (offered && onAnswer !== undefined)
    return (
      <Button data-captain-answer="" variant="secondary" size="sm" className="self-start" onClick={onAnswer}>
        Answer
      </Button>
    )
  return (
    <span data-captain-answer-hint="" className="font-mono text-ay-xs text-ay-warn">
      answer in the terminal
    </span>
  )
}

export function CaptainCard({ runId, clarity: c, compact, motion, pinnedRef, needsYou = false, onAnswer }: CaptainCardProps) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const density = densityOf(compact)
  const d = DENSITY[density]

  useEffect(() => {
    const pinned = pinnedRef.current
    const list = pinned?.closest<HTMLElement>('.live-tl-list')
    if (pinned == null || list == null) return undefined
    const write = () => list.style.setProperty(HEIGHT_VAR, `${pinnedHeight(pinned)}px`)
    write()
    const observer = new ResizeObserver(write)
    observer.observe(pinned)
    return () => {
      observer.disconnect()
      list.style.removeProperty(HEIGHT_VAR)
    }
  }, [pinnedRef])

  const live = !c.ended
  const sub = subLine(c)
  const canFold = c.ended && c.lines.length > 0
  const shown = live ? c.lines.slice(-LINES[density]) : open ? c.lines : []

  return (
    <div ref={pinnedRef} role="region" aria-label="Commander" tabIndex={-1} className={`sticky top-ay-0 z-10 mt-ay-6 flex items-start gap-ay-10 bg-ay-bg pb-ay-4 ${FOCUS_RING}`}>
      <TimeCell at={c.lines[0]?.at} align="call" compact={compact} />
      {/* Board cardSt: padding 10/12 (phone 8), radius 12, gap 10 (phone 8); live on ay-as, the accent border only when the captain works alone. */}
      <div
        data-captain-card=""
        className={[
          'flex min-w-ay-0 flex-1 items-start rounded-ay-12 border',
          compact ? 'gap-ay-8 p-ay-8' : 'gap-ay-10 px-ay-12 py-ay-10',
          live ? `bg-ay-as ${c.solo ? 'border-ay-a' : 'border-ay-b2'}` : 'border-ay-b bg-ay-p',
        ].join(' ')}
      >
        <span
          data-captain-glyph=""
          className={['flex shrink-0 items-center justify-center rounded-ay-8 bg-ay-p text-ay-a ring-1 ring-ay-a', d.glyphBox, live && motion ? 'live-bob' : ''].filter(Boolean).join(' ')}
        >
          <CrewGlyph role="mothership" size={GLYPH} />
        </span>
        <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
          <span className="flex min-w-ay-0 flex-wrap items-center gap-ay-8">
            <span className="shrink-0 font-ay-hud text-ay-xs uppercase text-ay-a">Commander</span>
            <TreeChip label={c.word} tone={live ? 'accent' : 'muted'} density={density} />
            {c.pr !== null && (c.left ?? 0) > 0 ? <TreeChip label={`PR #${c.pr}`} tone="next" density={density} /> : null}
            <span className="flex-1" />
            {live ? <CaptainElapsed runId={runId} clarity={c} className="font-mono text-ay-xs tabular-nums text-ay-m" /> : null}
          </span>
          {live ? <CaptainHeadline clarity={c} motion={motion} className={`font-semibold text-ay-t ${compact ? 'text-ay-md' : 'text-ay-base'}`} /> : null}
          {c.position !== null ? (
            <span className="flex min-w-ay-0 flex-col gap-ay-4">
              <span className="flex min-w-ay-0 items-center gap-ay-8">
                <span className="whitespace-nowrap font-mono text-ay-xs font-bold text-ay-a">{c.position}</span>
                <TaskPips pips={c.pips} className="live-pips flex-1" />
                <span className="whitespace-nowrap font-mono text-ay-xs text-ay-t2">{c.leftText}</span>
              </span>
              {c.title !== null ? <span className="truncate text-ay-sm text-ay-t2">{c.title}</span> : null}
            </span>
          ) : null}
          {shown.length > 0 ? <PhraseList lines={shown} live={live} size={d.progress} id={live ? undefined : listId} /> : null}
          {needsYou && live ? <AnswerPointer onAnswer={onAnswer} /> : null}
          {sub !== null ? (
            <span data-captain-sub="" className="truncate font-mono text-ay-xs text-ay-m">
              {sub}
            </span>
          ) : null}
          {canFold ? (
            <button
              type="button"
              data-captain-fold=""
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              onClick={() => setOpen(!open)}
              className={`relative cursor-pointer self-start rounded-ay-8 border border-dashed border-ay-b2 bg-transparent px-ay-8 py-ay-2 font-mono ${d.fold} text-ay-m coarse:after:absolute coarse:after:inset-x-ay-0 coarse:after:-inset-y-ay-14 ${FOCUS_RING}`}
            >
              {`${open ? '▾' : '▸'} ${Math.max(c.trailCount ?? 0, c.lines.length)} Commander actions`}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
