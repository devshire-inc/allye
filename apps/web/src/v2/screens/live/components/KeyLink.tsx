import { FOCUS_RING } from '@v2/ui/focus'

import type { LiveSpec } from '@/types/live.types'
import { resolvePeekTarget, type OpenKey } from '../model/peek'
import { safeText } from '../model/safe-text'

// Key link (ALY-259 BR-08, D-43; engine.py linkSt): a spec or task key that is in the snapshot is a
// button styled as a link (mono bold accent on ay-as, dotted underline) that opens its peek; any other value is
// plain text. Keys inside agent text are never passed here (AC-25). The font size comes from the caller.

const LINK = `inline rounded-ay-4 bg-ay-as px-ay-4 font-mono font-bold text-ay-a underline decoration-dotted underline-offset-4 ${FOCUS_RING}`

/** Most characters of a key shown as text (keys are short; a longer value is not a key). */
const KEY_TEXT_MAX = 32

export interface KeyLinkProps {
  value: string
  /** Shown on the button in place of `value`, which still resolves and names it; never on the plain text. */
  label?: string
  specs: readonly LiveSpec[]
  onOpen: OpenKey
  className?: string
}

export function KeyLink({ value, label, specs, onOpen, className }: KeyLinkProps) {
  const target = resolvePeekTarget(value, specs)
  if (!target) {
    return (
      <span data-key-text="" className={className}>
        {safeText(value, KEY_TEXT_MAX)}
      </span>
    )
  }
  return (
    <button
      type="button"
      data-key-link={target.kind}
      aria-label={label === undefined ? undefined : value}
      onClick={(e) => onOpen(target, e.currentTarget)}
      className={[LINK, className].filter(Boolean).join(' ')}
    >
      {label ?? value}
    </button>
  )
}
