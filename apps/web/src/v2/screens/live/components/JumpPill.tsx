import { Button } from '@v2/ui'

// The floating jump pill of the flight log (ALY-264 AC-22, AC-30; LtTreeDesk and LtTreePhone v149 `jumpSt`): shown
// while the tree does not follow, "↓ jump to active" plus " · N new" once visible changes were applied since the
// pause. A `@v2/ui` Button (primary: accent fill, `ai` text), mono 11 bold (`text-ay-xs`), the board's 999 radius
// (`rounded-ay-pill`), its 30 height as the small 32 step, its 0 6px 18px shadow as `shadow-ay-sm`; centred at
// the bottom of the viewport, 18 above it on desktop (a zero-height `sticky bottom-ay-0` anchor, the pill `bottom-ay-16` in it, ALY-286.9: the section must be `overflow-clip`, a
// hidden one would be its scroll container and the pill would never leave its end). On the phone the section is as long as the story
// and the page scrolls it (LV-151), so the pill stays 12 above the tab bar instead. A button, never a live region:
// AttentionAnnouncer stays the only one. While only the captain works the pill goes up to his card instead (ALY-284
// AC-22; LcTreeDesk v163 `jumpTxt`, which keeps the count).

export interface JumpPillProps {
  /** Visible changes since the pause ("N new"); none shows the bare label. */
  count: number
  /** Only the captain works: the jump lands on his card. */
  captain?: boolean
  onJump: () => void
  compact: boolean
}

export function JumpPill({ count, captain = false, onJump, compact }: JumpPillProps) {
  const label = captain ? '↑ jump to Commander' : '↓ jump to active'
  const button = (
    <Button
      size="sm"
      data-jump-pill=""
      onClick={onJump}
      className="pointer-events-auto rounded-ay-pill font-mono text-ay-xs font-bold shadow-ay-sm"
    >
      {count > 0 ? `${label} · ${count} new` : label}
    </Button>
  )
  // Desktop: a zero-height sticky anchor (`live-jump-anchor`) at the section's end, the pill 16 above it.
  return compact ? (
    <div className="pointer-events-none inset-x-ay-0 z-10 flex justify-center fixed bottom-ay-tabbar-safe mb-ay-12">{button}</div>
  ) : (
    <div className="live-jump-anchor pointer-events-none sticky bottom-ay-0 z-10">
      <div className="absolute inset-x-ay-0 bottom-ay-16 flex justify-center">{button}</div>
    </div>
  )
}
