import { cva } from 'class-variance-authority'

import type { Clarity } from '../model/clarity'

// One pip per task (ALY-284 AC-12; LcTreeDesk `pips`): done in the ok colour, live in the accent, the others outlined.
// Decorative: the position and "R left" beside it say the same in words. Shared with the ship's now card (C-10).

const pip = cva('live-pip h-ay-6 flex-1 rounded-ay-4', {
  variants: {
    state: {
      done: 'bg-ay-g',
      live: 'bg-ay-a',
      todo: 'ring-1 ring-inset ring-ay-b2',
    },
  },
})

export interface TaskPipsProps {
  pips: Clarity['pips']
  /** Consumers with a fixed room cut the row here. */
  max?: number
  className?: string
}

export function TaskPips({ pips, max = pips.length, className }: TaskPipsProps) {
  return (
    <span aria-hidden="true" className={['flex gap-ay-2', className].filter(Boolean).join(' ')}>
      {pips.slice(0, max).map((state, i) => (
        <span key={i} data-pip={state} className={pip({ state })} />
      ))}
    </span>
  )
}
