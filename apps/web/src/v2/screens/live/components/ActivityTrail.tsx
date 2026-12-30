import { useContext, useId, useMemo, useRef, useState, type ReactNode } from 'react'

import type { LiveTrail, LiveTrailItem } from '@/types/live.types'
import { isHousekeeping } from '../model/clarity'
import { clockSeconds } from '../model/format'
import { verbsLine } from '../model/summary'
import { TrailFoldEpoch } from '../hooks/use-follow'
import { phraseKeys, usePhraseReveal } from '../hooks/use-phrase-reveal'
import { AgentText } from './AgentText'
import { DENSITY, TRAIL_LINES, densityOf, trailOpacity } from './tree-view'

// The activity trail of a call, or of the run under the root of a session without crew calls (ALY-264 AC-10, AC-23,
// D-02, D-12, D-16, D-17; LtTreeDesk and LtTreePhone v149 `pushCall`). It replaced the flickering PROGRESS ticker.
// While the source runs: the last 4 phrases (3 on the phone), oldest at the top, the older lines dimmed from .45
// rising to 1, the newest as PROGRESS (accent, "▸", the blinking cursor) and "+k earlier" when more phrases exist
// than are shown (k from the exact count, never "50+"). Once it ended: a dashed disclosure button
// "▸ N actions · Read ×3 · Edit ×3 · Run" that expands to "▾ N actions" and the stored list (a segment the server
// sends with counts only shows the same words, not a button); as on the board, the list sits above the call's summary
// and chips (`children`) and the button below them. No phrase and no count: nothing but `children` (D-17). Every phrase is
// already the output of `agentText` and renders through `AgentText` only (D-44, AC-11): a text node, never markup,
// a link or a `title`. A push of several phrases is revealed one by one, 250 ms apart (`usePhraseReveal`, ALY-264.15,
// AC-21): the tick restarts on each revealed phrase, "+k earlier" counts only the phrases before the shown window
// (the queued ones are later, not earlier), and the count is the received one (`count`, from `CallRow`).
// ALY-264.16 (AC-22): expanding the stored list never stops following; the jump pill folds it again (the expanded
// state belongs to the fold epoch of `TrailFoldEpoch`, so an older one reads as folded).
// ALY-284 AC-11: `hideHousekeeping` drops housekeeping from the running list, so also from PROGRESS and "+k earlier"
// (LcTreeDesk counts visible phrases there); the received count, the fold and the stored list keep every phrase.

export interface ActivityTrailProps {
  /** The call (or the session root) the trail belongs to: a change drops the reveal queue (AC-21). */
  callKey: string
  /** Phrases oldest to newest, each already cleaned by `agentText` (the crew entry's `trail.items`). */
  items: readonly LiveTrailItem[]
  /** The received count, at least the phrase count (`CallRow`: `activityCount` plus the accepted pushes, else the phrases). */
  count: number
  /** Verbs in first-occurrence order (the fold line). */
  verbs: LiveTrail['verbs']
  running: boolean
  compact: boolean
  /** Motion allowed (not reduced): the tick and the cursor blink are classes only then. */
  motion: boolean
  /** Ended only: the call's "↳ <summary>" and chips, drawn between the stored list and the fold button (board order). */
  children?: ReactNode
  /** Added to the fold button: a host that needs a bigger touch target than the tree's rows. */
  foldClass?: string
  /** Leave housekeeping out of the running list (ALY-284 AC-11). Default false. */
  hideHousekeeping?: boolean
}

/** `MM:SS` of a phrase (the board's `hms(at).slice(3)`); empty when the time is unreadable. */
const phraseClock = (at: string) => clockSeconds(at)?.slice(3) ?? ''

export function ActivityTrail({ callKey, items, count: total, verbs, running, compact, motion, children, foldClass, hideHousekeeping = false }: ActivityTrailProps) {
  const epoch = useContext(TrailFoldEpoch)
  const [expanded, setExpanded] = useState<{ open: boolean; epoch: number }>({ open: false, epoch })
  const open = expanded.open && expanded.epoch === epoch
  const listId = useId()
  const visible = useMemo(() => (hideHousekeeping && running ? items.filter((item) => !isHousekeeping(item.text)) : items), [hideHousekeeping, running, items])
  const reveal = usePhraseReveal(callKey, visible, { running, reducedMotion: !motion })
  const keys = phraseKeys(reveal.shown)
  const newestKey = running ? reveal.newestKey : null
  // The newest phrase ticks only when it changed after the trail mounted, keyed by the phrase (one keyframe).
  const firstKey = useRef(newestKey)
  const tick = motion && newestKey !== null && newestKey !== firstKey.current

  if (total === 0) return running ? null : <>{children}</>
  const density = densityOf(compact)
  const d = DENSITY[density]

  if (running) {
    const revealed = reveal.shown
    if (revealed.length === 0) return null
    const from = Math.max(0, revealed.length - TRAIL_LINES[density])
    const shown = revealed.slice(from)
    // The queued phrases are newer than the shown window: only the ones before it are "earlier", and hidden ones never are.
    const earlier = total - (items.length - visible.length) - (reveal.received - revealed.length) - shown.length
    return (
      <ol data-trail="running" className="m-ay-0 mt-ay-2 flex min-w-ay-0 list-none flex-col gap-ay-2 p-ay-0">
        {earlier > 0 ? <li className="pl-ay-16 font-mono text-ay-2xs text-ay-m">{`+${earlier} earlier`}</li> : null}
        {shown.map((item, j) => {
          const newest = j === shown.length - 1
          return (
            <li
              key={keys[from + j]}
              data-phrase=""
              data-progress={newest ? '' : undefined}
              className={[
                'flex min-w-ay-0 items-baseline gap-ay-8',
                d.progress,
                newest ? 'font-semibold text-ay-a' : `text-ay-m ${trailOpacity(j, shown.length)}`,
                newest && tick ? 'live-tick' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <span className="w-ay-40 shrink-0 font-mono text-ay-2xs font-normal tabular-nums text-ay-m">{phraseClock(item.at)}</span>{' '}
              <span aria-hidden="true" className="w-ay-10 shrink-0">
                {newest ? '▸' : '·'}
              </span>{' '}
              <AgentText text={item.text} className="truncate" />
              {newest ? (
                <span aria-hidden="true" className={motion ? 'live-blink ml-ay-2' : 'ml-ay-2'}>
                  ▍
                </span>
              ) : null}
            </li>
          )
        })}
      </ol>
    )
  }

  // Ended: the fold (board foldSt: mono 10.5, phone 10, muted, dashed b2 border, radius 6 is 8, padding 3/7 is 2/8).
  const line = verbsLine(verbs)
  const fold = `inline-flex max-w-full self-start rounded-ay-8 border border-dashed border-ay-b2 bg-transparent px-ay-8 py-ay-2 text-left font-mono ${d.fold} text-ay-m`
  const words = open ? `${total} actions` : `${total} actions${line !== '' ? ` · ${line}` : ''}`
  if (reveal.shown.length === 0) {
    return (
      <>
        {children}
        <span data-trail-fold="" className={fold}>
          <span aria-hidden="true">▸</span> {words}
        </span>
      </>
    )
  }
  const list = open ? (
    <ol id={listId} data-trail="stored" className="m-ay-0 flex min-w-ay-0 list-none flex-col gap-ay-2 p-ay-0">
      {reveal.shown.map((item, j) => (
        <li key={keys[j]} data-phrase="" className={`flex min-w-ay-0 items-baseline gap-ay-8 ${d.progress} text-ay-m`}>
          <span className="w-ay-40 shrink-0 font-mono text-ay-2xs tabular-nums">{phraseClock(item.at)}</span>{' '}
          <span aria-hidden="true" className="w-ay-10 shrink-0">
            ·
          </span>{' '}
          <AgentText text={item.text} className="truncate" />
        </li>
      ))}
    </ol>
  ) : null
  return (
    <>
      {list}
      {children}
      <button
        type="button"
        data-trail-fold=""
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setExpanded({ open: !open, epoch })}
        className={[fold, 'cursor-pointer', foldClass].filter(Boolean).join(' ')}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> {words}
      </button>
    </>
  )
}
