import { cva } from 'class-variance-authority'

import type { StepChip as StepChipModel } from '../model/timeline'

// Step chips of a timeline row (ALY-259 BR-04, plan decision d; LtDesk engine chipSt): mono bold, the tone color
// on its border over bg; h22 is 24, radius 6 is 8, 10.5 is xs (as the session state chip, LV-75). The status chips
// and the blue "→ correction round" chip come from the pure D-20 table (`summary.ts`, ALY-264 AC-24); every label
// is fixed vocabulary. ALY-264.7: the tree's node and state chips use the same chip (LtTreeDesk chipSt) with the
// lit `accent` and the `muted` tones and a dashed border (queued, back with the captain, a past state). ALY-264.9:
// the tree's chips follow its density (board chipSt: desk 22/8/10.5 is h 24, padding 8, `text-ay-xs`; phone 20/6/9.5
// is h 20, padding 6, `text-ay-2xs`).

export type ChipDensity = 'desk' | 'phone'

const chip = cva(
  'inline-flex shrink-0 items-center whitespace-nowrap rounded-ay-8 border bg-ay-bg font-mono font-bold',
  {
    variants: {
      density: { desk: 'h-ay-24 px-ay-8 text-ay-xs', phone: 'h-ay-20 px-ay-6 text-ay-2xs' },
      tone: {
        ok: 'border-ay-g text-ay-g',
        warn: 'border-ay-warn text-ay-warn',
        error: 'border-ay-red text-ay-red',
        next: 'border-ay-blue text-ay-blue',
        accent: 'border-ay-a text-ay-a',
        muted: 'border-ay-m text-ay-m',
      },
      dashed: { true: 'border-dashed', false: 'border-solid' },
      // A past session state on the tree (LtTreeDesk: opacity .8).
      dim: { true: 'opacity-80', false: '' },
    },
    defaultVariants: { density: 'desk', tone: 'ok', dashed: false, dim: false },
  },
)

export function Chip({ chip: c, density = 'desk' }: { chip: StepChipModel; density?: ChipDensity }) {
  return (
    <span data-chip="" data-tone={c.tone} className={chip({ tone: c.tone, density })}>
      {c.label}
    </span>
  )
}

export type TreeChipTone = 'ok' | 'warn' | 'error' | 'next' | 'accent' | 'muted'

export interface TreeChipProps {
  label: string
  tone: TreeChipTone
  dashed?: boolean
  dim?: boolean
  density?: ChipDensity
}

/** A node or state chip of the flight-log tree (fixed vocabulary only). */
export function TreeChip({ label, tone, dashed = false, dim = false, density = 'desk' }: TreeChipProps) {
  return (
    <span data-chip="" data-tone={tone} data-dashed={dashed ? 'true' : 'false'} className={chip({ tone, dashed, dim, density })}>
      {label}
    </span>
  )
}

const group = cva('flex gap-ay-6', {
  variants: {
    // Desktop: the chips column (pt 9 -> 8, column, end aligned, gap 5 -> 6). Phone: inline in the meta line.
    layout: { column: 'flex-col items-end pt-ay-8', inline: 'flex-wrap items-center' },
  },
  defaultVariants: { layout: 'column' },
})

export interface StepChipsProps {
  chips: readonly StepChipModel[]
  next: StepChipModel | null
  /** Who reported the chips; the accessible name of the group (BR-04). */
  label?: string
  layout?: 'column' | 'inline'
  density?: ChipDensity
}

/** The chips of one step, labelled as reported by the agent; nothing when there is no chip. */
export function StepChips({ chips, next, label = 'reported by the agent', layout = 'column', density = 'desk' }: StepChipsProps) {
  if (chips.length === 0 && next === null) return null
  return (
    <span role="group" aria-label={label} data-step-chips="" className={group({ layout })}>
      {chips.map((c) => (
        <Chip key={c.label} chip={c} density={density} />
      ))}
      {next ? <Chip chip={next} density={density} /> : null}
    </span>
  )
}
