import { useEffect, useRef } from 'react'

import type { LiveSpecTask } from '@/types/live.types'
import { taskView, type LiveTaskView } from '../model/derive'

// Segmented task level bar (ALY-205 BR-04, AC-03, D-08; ALY-215 AC-08, Live.dc.html 767-775). One span per
// non-cancelled task with the design pattern of its view, so it reads without color: solid done, 90deg
// stripes 4/7 in progress and 2/5 in review, 45deg stripes 2/6 blocked, bg with an inset outline todo. The
// patterns live in live-static.css (`live-seg-<view>`, lengths on --ay-live-stripe-*); the 1px inset is the
// segment's own border. The design's background-color .3 s becomes an opacity fade on the one segment whose
// view changed (never a first mount or a switch to another spec).

const VIEWS: Record<LiveTaskView, { text: string; border: string; order: number }> = {
  done: { text: 'done', border: 'border-ay-g', order: 0 },
  in_review: { text: 'in review', border: 'border-ay-blue', order: 1 },
  in_progress: { text: 'in progress', border: 'border-ay-cyan', order: 2 },
  blocked: { text: 'blocked', border: 'border-ay-red', order: 3 },
  todo: { text: 'todo', border: 'border-ay-b2', order: 4 },
  cancelled: { text: 'cancelled', border: 'border-ay-b2', order: 5 },
}

const ownView = (v: string): v is LiveTaskView => Object.prototype.hasOwnProperty.call(VIEWS, v)

/** View of a task; a status this client does not know (or a prototype key) counts as todo. */
function safeView(t: LevelBarTask): LiveTaskView {
  const v = taskView(t)
  return ownView(v) ? v : 'todo'
}

/** `key` is optional: when present it ties a segment to its task, so a bar switching to another spec never fades. */
export type LevelBarTask = Pick<LiveSpecTask, 'status' | 'blocked'> & { key?: string }

export interface LevelBarSummary {
  done: number
  total: number
  counts: Partial<Record<LiveTaskView, number>>
  label: string
}

/** Counts and the accessible label, e.g. "3 of 5 tasks done: 3 done, 1 in review, 1 todo". */
export function summarizeLevel(tasks: readonly LevelBarTask[]): LevelBarSummary {
  const counts: Partial<Record<LiveTaskView, number>> = {}
  let total = 0
  for (const t of tasks) {
    if (t.status === 'cancelled') continue
    const v = safeView(t)
    counts[v] = (counts[v] ?? 0) + 1
    total += 1
  }
  const done = counts.done ?? 0
  if (total === 0) return { done, total, counts, label: 'No tasks' }
  const parts = (Object.keys(VIEWS) as LiveTaskView[])
    .filter((v) => counts[v])
    .sort((a, b) => VIEWS[a].order - VIEWS[b].order)
    .map((v) => `${counts[v]} ${VIEWS[v].text}`)
  return { done, total, counts, label: `${done} of ${total} tasks done: ${parts.join(', ')}` }
}

export interface LevelBarProps {
  tasks: readonly LevelBarTask[]
  /** Extra classes; an `h-ay-*` or `gap-ay-*` class replaces the default height (8) or gap (2), so callers size
   *  the bar with the design heights (mission 14, spec rows 10, strip and cards 6; ALY-215 AC-09). */
  className?: string
}

/** Height locks per design height (literal class names, so Tailwind generates them). The root grows on an auto
 *  basis (`grow`, never `flex-1`): in a flex-col parent a 0% basis overrides the height and the segments
 *  collapse to their border, and a stretched column (equal-height strip cards) must not grow the bar taller. */
const HEIGHT_LOCK: Record<string, string> = {
  'h-ay-6': 'min-h-ay-6 max-h-ay-6',
  'h-ay-8': 'min-h-ay-8 max-h-ay-8',
  'h-ay-10': 'min-h-ay-10 max-h-ay-10',
  'h-ay-14': 'min-h-ay-14 max-h-ay-14',
}

/** The default height and gap, each dropped when the caller passes its own; the height is locked as min and max. */
function barSize(className: string | undefined): string {
  const classes = (className ?? '').split(/\s+/)
  const own = (prefix: string) => classes.some((c) => c.startsWith(prefix))
  const height = classes.find((c) => c.startsWith('h-ay-'))
  const lock = Object.prototype.hasOwnProperty.call(HEIGHT_LOCK, height ?? 'h-ay-8') ? HEIGHT_LOCK[height ?? 'h-ay-8'] : ''
  return [height ? '' : 'h-ay-8', lock, own('gap-ay-') ? '' : 'gap-ay-2'].filter(Boolean).join(' ')
}

interface SegState {
  key: string | undefined
  view: LiveTaskView
  fade: boolean
}

/** Fade a segment only when the same task (same index and key) changed view since the last commit; keep it
 *  while the view holds, so a later render never drops or replays it. First mounts never fade. */
function nextSegs(prev: readonly SegState[] | null, live: readonly LevelBarTask[]): SegState[] {
  return live.map((t, i) => {
    const view = safeView(t)
    const key = typeof t.key === 'string' ? t.key : undefined
    const p = prev?.[i]
    if (!p || p.key !== key) return { key, view, fade: false }
    return { key, view, fade: p.view !== view ? true : p.fade }
  })
}

export function LevelBar({ tasks, className }: LevelBarProps) {
  const { total, label } = summarizeLevel(tasks)
  const live = tasks.filter((t) => t.status !== 'cancelled')
  const committed = useRef<SegState[] | null>(null)
  const segs = nextSegs(committed.current, live)
  useEffect(() => {
    committed.current = segs
  })
  return (
    <span
      role="img"
      aria-label={label}
      data-total={total}
      className={['inline-flex min-w-ay-40 grow', barSize(className), className].filter(Boolean).join(' ')}
    >
      {segs.map(({ view, fade }, i) => (
        // Keyed by the view: a view change mounts a new segment, so its fade plays once.
        <span
          key={`${i}:${view}`}
          aria-hidden="true"
          data-view={view}
          className={`live-seg live-seg-${view} ${fade ? 'live-seg-in ' : ''}block min-w-ay-4 flex-1 self-stretch border ${VIEWS[view].border}`}
        />
      ))}
    </span>
  )
}
