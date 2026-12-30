import { cva } from 'class-variance-authority'

import type { SessionChip } from '../model/derive'

// The session chip (ALY-264 AC-27): the card, the strip card and the tree root render the one `sessionChip` of the
// run, glyph + word + tone, so a state is never conveyed by color alone (ALY-205 BR-04). Fixed words only.

const badge = cva('inline-flex items-center whitespace-nowrap text-ay-xs', {
  variants: {
    // `badge`: boxed glyph and word; `chip`: the session card chip (LtTreeDesk chipSt: mono bold, the tone color on
    // its border over bg; h22 is 24, radius 6 is 8, 10.5 is xs).
    look: {
      badge: 'gap-ay-6 font-semibold',
      chip: 'h-ay-24 shrink-0 gap-ay-4 rounded-ay-8 border border-current bg-ay-bg px-ay-8 font-mono font-bold',
    },
    // LtTreeDesk TONE: ended m, error red, needs you warn, crew out and working a.
    tone: {
      muted: 'text-ay-m',
      red: 'text-ay-red',
      warn: 'text-ay-warn',
      accent: 'text-ay-a',
    },
    dim: { true: 'opacity-70', false: '' },
  },
  defaultVariants: { look: 'badge', tone: 'muted', dim: false },
})

const glyphBox = cva(
  'inline-flex size-ay-24 shrink-0 items-center justify-center rounded-ay-8 border font-mono text-ay-sm font-bold border-current',
  { variants: { ended: { true: 'border-dashed', false: 'border-solid' } }, defaultVariants: { ended: false } },
)

export interface SessionStateBadgeProps {
  /** The run's `sessionChip`. */
  chip: SessionChip
  /** Show the glyph only (the word stays for assistive technology). */
  compact?: boolean
  /** `chip` draws the bordered state chip of the session card (glyph bare, word shown). */
  look?: 'badge' | 'chip'
  className?: string
}

export function SessionStateBadge({ chip, compact = false, look = 'badge', className }: SessionStateBadgeProps) {
  const ended = chip.kind === 'ended'
  return (
    <span className={badge({ look, tone: chip.tone, dim: ended, className })} data-state={chip.kind}>
      <span aria-hidden="true" className={look === 'chip' ? undefined : glyphBox({ ended })}>
        {chip.glyph}
      </span>
      {/* A space for the text content ("▶ crew out 2"); whitespace between flex items is not drawn. */}{' '}
      <span className={compact ? 'sr-only' : undefined}>{chip.word}</span>
    </span>
  )
}
