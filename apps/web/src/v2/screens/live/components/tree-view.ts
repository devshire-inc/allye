import { cva } from 'class-variance-authority'

import type { LiveTaskStatus } from '@/types/live.types'
import type { TaskGlyphView } from './TaskGlyph'

// Pure view tables of the flight-log tree rows (ALY-264.7, ALY-264.8; LtTreeDesk and LtTreePhone v149): the two
// densities, the rail classes, the task-status colours and the Final gates star path. No component and no date or
// text logic lives here (the time and START helpers are `model/format.ts`).

/** The board density (AC-30): `desk` on desktop, `phone` below the Live compact breakpoint (one renderer). */
export type TreeDensity = 'desk' | 'phone'

export const densityOf = (compact: boolean): TreeDensity => (compact ? 'phone' : 'desk')

/**
 * Per-density classes of the tree (board values; LtTreePhone `phone ? a : b`). Desk: node button gap 10, padding
 * 9/10 is 8/10, min height 44; call card gap 10, padding 9/12 is 8/12, glyph box 28 with the 15 glyph as 16; role
 * 10.5, START 13.5, meta 11; row padding 12; task text 11.5, round 10.5; root box 32, label 15. Phone: node gap 7 is
 * 6, padding 8/6, min height 44 (the touch target, ALY-286.10; the board draws 40); card gap 8, padding 7/8 is 6/8, glyph box 24 with the 13 glyph as 14; role 9.5,
 * START 12.5, meta 10; row padding 8; task text 10.5, round 9.5; root box 26 is 28, label 14. Activity trail
 * (ALY-264.9, board `pushCall` trail): phrases 12.5 (`progress`, phone 11.5), the fold button 10.5 (phone 10).
 */
export const DENSITY = {
  desk: {
    node: 'live-tree-node gap-ay-10 px-ay-10 py-ay-8',
    nodeLabel: 'text-ay-md',
    nodeTitle: 'text-ay-md',
    nodeSummary: 'text-ay-sm',
    nodeMeta: 'text-ay-xs',
    card: 'gap-ay-10 px-ay-12 py-ay-8',
    glyphBox: 'size-ay-28',
    glyph: 16,
    role: 'text-ay-xs',
    start: 'text-ay-md',
    callMeta: 'text-ay-xs',
    progress: 'text-ay-md',
    rowPad: 'px-ay-12',
    taskText: 'text-ay-sm',
    round: 'text-ay-xs',
    rootBox: 'size-ay-32',
    rootLabel: 'text-ay-lg',
    fold: 'text-ay-xs',
  },
  phone: {
    node: 'live-tree-node-phone gap-ay-6 px-ay-6 py-ay-8',
    nodeLabel: 'text-ay-sm',
    nodeTitle: 'text-ay-sm',
    nodeSummary: 'text-ay-xs',
    nodeMeta: 'text-ay-2xs',
    card: 'gap-ay-8 px-ay-8 py-ay-6',
    glyphBox: 'size-ay-24',
    glyph: 14,
    role: 'text-ay-2xs',
    start: 'text-ay-sm',
    callMeta: 'text-ay-2xs',
    progress: 'text-ay-sm',
    rowPad: 'px-ay-8',
    taskText: 'text-ay-xs',
    round: 'text-ay-2xs',
    rootBox: 'size-ay-28',
    rootLabel: 'text-ay-base',
    fold: 'text-ay-2xs',
  },
} as const satisfies Record<TreeDensity, Record<string, string | 14 | 16>>

/**
 * The rail of a row under a node (board `railFor`): padding 12 (phone 8) after a 1 px `b2` border, or the 2 px
 * dashed blue border of a parallel group (AC-16); one indent per level deeper than the node's own rows (AC-17):
 * 22 on desktop (`live-tree-deep`), 12 on the phone (`live-tree-deep-phone`).
 */
export const rail = cva('flex min-w-ay-0 flex-1 flex-col gap-ay-4', {
  variants: {
    par: { true: 'border-l-2 border-dashed border-ay-blue', false: 'border-l border-solid border-ay-b2' },
    density: { desk: 'pl-ay-12', phone: 'pl-ay-8' },
    deep: { true: '', false: '' },
  },
  compoundVariants: [
    { deep: true, density: 'desk', class: 'live-tree-deep' },
    { deep: true, density: 'phone', class: 'live-tree-deep-phone' },
  ],
  defaultVariants: { par: false, density: 'desk', deep: false },
})

/** Rows of a node sit at depth 2; a round puts the later rows at depth 3. */
export const isDeep = (depth: number) => depth > 2

/** Task-status glyph and colour (board TSV); cancelled is drawn as todo. */
export const TASK_VIEW: Record<LiveTaskStatus, { glyph: TaskGlyphView; color: string }> = {
  todo: { glyph: 'todo', color: 'text-ay-m' },
  in_progress: { glyph: 'in_progress', color: 'text-ay-cyan' },
  in_review: { glyph: 'in_review', color: 'text-ay-blue' },
  done: { glyph: 'done', color: 'text-ay-g' },
  cancelled: { glyph: 'todo', color: 'text-ay-m' },
}

/** The board's Final gates star (LtTreeDesk `D.star`), a 9 by 9 pixel path in `currentColor`. */
export const STAR_GLYPH =
  'M4 0h1v1h-1zM4 1h1v1h-1zM3 2h3v1h-3zM0 3h9v1h-9zM1 4h7v1h-7zM2 5h5v1h-5zM2 6h2v1h-2zM5 6h2v1h-2zM1 7h2v1h-2zM6 7h2v1h-2z'

/** Phrases of a running trail (AC-10, AC-30): the last 4 on desktop, 3 on the phone. */
export const TRAIL_LINES: Record<TreeDensity, number> = { desk: 4, phone: 3 }

/**
 * Opacity of the older lines of a running trail (AC-29: .45 rising to 1; board `0.45 + 0.55 (j + 1) / n` on the
 * opacity scale), by the number of shown lines; the newest line is full. Literal classes, so the build keeps them.
 */
const TRAIL_OPACITY: Record<number, readonly string[]> = {
  2: ['opacity-75'],
  3: ['opacity-65', 'opacity-80'],
  4: ['opacity-60', 'opacity-75', 'opacity-85'],
}

/** The opacity class of older line `j` (0 the oldest) of `n` shown lines; '' for the newest or out of range. */
export const trailOpacity = (j: number, n: number): string => TRAIL_OPACITY[n]?.[j] ?? ''
