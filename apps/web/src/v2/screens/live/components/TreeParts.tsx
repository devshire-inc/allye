import { cva } from 'class-variance-authority'

import { clockSeconds } from '../model/format'

// Shared components of the flight-log tree rows (ALY-264.7; LtTreeDesk v149 rows): the 58 time column and the
// pixel glyph for the shapes the crew set has none for (the board's Final gates star). Presentational; the view
// tables are in `tree-view.ts`, the time format in `model/format.ts`.

const time = cva('live-tree-time font-mono text-ay-xs tabular-nums text-ay-m', {
  variants: {
    // The board aligns the time with the row text: node rows 14 down, call rows 12, the others centred.
    align: { node: 'pt-ay-14', call: 'pt-ay-12', center: '' },
  },
  defaultVariants: { align: 'center' },
})

export interface TimeCellProps {
  at: string | null | undefined
  align?: 'node' | 'call' | 'center'
  /** `stop`: the stop time of a step whose start is unknown (ALY-264 AC-02). */
  kind?: 'start' | 'stop'
  /** Phones have no time column (LtTreePhone). */
  compact: boolean
}

/** The 58 time column (desktop only); an empty column keeps the rows aligned. */
export function TimeCell({ at, align, kind = 'start', compact }: TimeCellProps) {
  if (compact) return null
  return (
    <span data-time={kind} className={time({ align })}>
      {clockSeconds(at)}
    </span>
  )
}

export interface PixelGlyphProps {
  /** 9 by 9 pixel path. */
  d: string
  /** `data-glyph` value (the view or shape name). */
  name: string
  className?: string
}

/** A 16 pixel glyph (the board's 15, on the spacing scale) painted in `currentColor`; decorative. */
export function PixelGlyph({ d, name, className }: PixelGlyphProps) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-glyph={name}
      viewBox="0 0 9 9"
      shapeRendering="crispEdges"
      className={['block size-ay-16 shrink-0', className].filter(Boolean).join(' ')}
    >
      <path d={d} fill="currentColor" />
    </svg>
  )
}
