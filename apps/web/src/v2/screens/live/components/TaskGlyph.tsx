import { cva } from 'class-variance-authority'

import type { LiveSpecTask } from '@/types/live.types'
import { taskView, type LiveTaskView } from '../model/derive'

// Pixel task glyphs (ALY-207 D-06): 9 by 9 grids ported from the Live design, one distinct shape per view,
// drawn as runs of unit rectangles in `currentColor` (the caller sets the token color).

function pixels(rows: readonly string[]): string {
  let d = ''
  rows.forEach((row, y) => {
    let x = 0
    while (x < row.length) {
      if (row[x] === 'X') {
        let w = 1
        while (row[x + w] === 'X') w += 1
        d += `M${x} ${y}h${w}v1h-${w}z`
        x += w
      } else x += 1
    }
  })
  return d
}

export type TaskGlyphView = Exclude<LiveTaskView, 'cancelled'>

// Task view vocabulary (ALY-207 BR-03, BR-04): the status word and its token colour per view (the session task lines,
// the key peek). Moved here from the removed task tile (ALY-264.18).
export const TASK_VIEWS: Record<TaskGlyphView, { word: string; text: string }> = {
  todo: { word: 'todo', text: 'text-ay-m' },
  in_progress: { word: 'in progress', text: 'text-ay-cyan' },
  in_review: { word: 'in review', text: 'text-ay-blue' },
  done: { word: 'done', text: 'text-ay-g' },
  blocked: { word: 'blocked', text: 'text-ay-red' },
}

/** The glyph view of a task: a status this client does not know (or `cancelled`, never drawn) counts as todo. */
export function taskGlyphView(task: Pick<LiveSpecTask, 'status' | 'blocked'>): TaskGlyphView {
  const v = taskView(task)
  return Object.prototype.hasOwnProperty.call(TASK_VIEWS, v) ? (v as TaskGlyphView) : 'todo'
}

export const TASK_GLYPH_PATHS: Record<TaskGlyphView, string> = {
  todo: pixels(['..X...X..', '...X.X...', '..XXXXX..', '.X.....X.', 'X.......X', 'X.X...X.X', 'X.X...X.X', '...X.X...', '.........']),
  in_progress: pixels(['..X...X..', '...X.X...', '..XXXXX..', '.XX.X.XX.', 'XXXXXXXXX', 'X.XXXXX.X', 'X.X...X.X', '...X.X...', '.........']),
  in_review: pixels(['.XXXX....', 'X....X...', 'X.XX.X...', 'X.XX.X...', 'X....X...', '.XXXX.X..', '......XX.', '.......XX', '........X']),
  done: pixels(['.........', '........X', '.......XX', 'X.....XX.', 'XX...XX..', '.XX.XX...', '..XXX....', '...X.....', '.........']),
  blocked: pixels(['X.......X', '.X.....X.', '..X...X..', '...X.X...', '....X....', '...X.X...', '..X...X..', '.X.....X.', 'X.......X']),
}

const glyph = cva('shrink-0', {
  variants: {
    size: { sm: 'size-ay-12', md: 'size-ay-20' },
    dim: { true: 'opacity-60', false: '' },
  },
  defaultVariants: { size: 'md', dim: false },
})

export interface TaskGlyphProps {
  view: TaskGlyphView
  size?: 'sm' | 'md'
  className?: string
}

export function TaskGlyph({ view, size = 'md', className }: TaskGlyphProps) {
  return (
    <svg
      aria-hidden="true"
      data-glyph={view}
      viewBox="0 0 9 9"
      shapeRendering="crispEdges"
      className={glyph({ size, dim: view === 'todo', className })}
    >
      <path d={TASK_GLYPH_PATHS[view]} fill="currentColor" />
    </svg>
  )
}
