import { cva } from 'class-variance-authority'
import { memo } from 'react'
import { FOCUS_RING } from '@v2/ui/focus'

import type { LiveSpecTask } from '@/types/live.types'
import { shortKey } from '../model/format'
import { safeText } from '../model/safe-text'
import { TASK_VIEWS, TaskGlyph, taskGlyphView } from './TaskGlyph'

// One task line of Live (ALY-264 AC-30; LtTreeDesk v149 aside "session tasks" and the spec peek task list): glyph,
// short key, title, status word in the view colour. A button that opens the task peek when `openKey` is a task key of
// the line's spec (the caller passes `taskKeyOfSpec`, ALY-259 BR-08), else a plain line. Two densities:
// `column` (session tasks: gap 9 is 8, padding 4/0, key 38 wide as `w-ay-40`) and `peek` (spec peek rows: padding
// 7/8 is 6/8, gap 10, key `--ay-live-peek-key` 44, hover `ay-r`).

const item = cva('', { variants: { density: { column: 'min-w-ay-0', peek: 'flex' } } })

const line = cva('flex w-full min-w-ay-0 items-center text-left', {
  variants: {
    density: {
      column: 'gap-ay-8 py-ay-4',
      peek: 'gap-ay-10 rounded-ay-8 px-ay-8 py-ay-6 text-ay-t',
    },
    button: { true: FOCUS_RING, false: '' },
  },
  compoundVariants: [
    { density: 'column', button: true, class: 'rounded-ay-8' },
    { density: 'peek', button: true, class: 'bg-transparent hover:bg-ay-r' },
  ],
})

const key = cva('font-mono text-ay-sm font-bold', {
  variants: { density: { column: 'w-ay-40 shrink-0 text-ay-t', peek: 'live-peek-key' } },
})

/** Most code points of the title per density (column 120, peek 100). */
const TITLE_MAX = { column: 120, peek: 100 } as const

export type TaskLineDensity = 'column' | 'peek'

export interface TaskLineProps {
  task: LiveSpecTask
  /** The validated task key a click opens (`taskKeyOfSpec`), or null for a plain line. */
  openKey: string | null
  /** Stable callback: opens the peek of `taskKey`; `opener` gets the focus back. */
  onOpen: (taskKey: string, opener: HTMLElement) => void
  density: TaskLineDensity
}

export const TaskLine = memo(function TaskLine({ task, openKey, onOpen, density }: TaskLineProps) {
  const view = taskGlyphView(task)
  const look = TASK_VIEWS[view]
  const parts = (
    <>
      <TaskGlyph view={view} size="sm" className={look.text} />
      <span className={key({ density })}>{safeText(shortKey(task.key), 24)}</span>
      <span className="min-w-ay-0 flex-1 truncate text-ay-md text-ay-t2">{safeText(task.title, TITLE_MAX[density], 'untitled')}</span>
      <span data-status="" className={`whitespace-nowrap font-mono text-ay-xs ${look.text}`}>
        {look.word}
      </span>
    </>
  )
  return (
    <li data-task={safeText(task.key)} data-view={view} className={item({ density })}>
      {openKey !== null ? (
        <button
          type="button"
          data-task-line=""
          onClick={(e) => onOpen(openKey, e.currentTarget)}
          className={line({ density, button: true })}
        >
          {parts}
        </button>
      ) : (
        <div data-task-line="" className={line({ density, button: false })}>
          {parts}
        </div>
      )}
    </li>
  )
})
