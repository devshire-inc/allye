import { cva } from 'class-variance-authority'

import type { LiveAttention } from '@/types/live.types'

// "needs you" / "error" / "blocked": glyph + word, the server's `attention` as is (never recomputed).
const ATTENTION: Record<LiveAttention, { glyph: string; word: string }> = {
  needs_you: { glyph: '?', word: 'needs you' },
  error: { glyph: '✕', word: 'error' },
  blocked: { glyph: '▲', word: 'blocked' },
}

const badge = cva(
  'inline-flex items-center gap-ay-4 whitespace-nowrap rounded-ay-pill border border-current bg-ay-bg px-ay-8 text-ay-xs font-semibold',
  {
    variants: { tone: { warn: 'text-ay-warn', red: 'text-ay-red' } },
    defaultVariants: { tone: 'warn' },
  },
)

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/** Word of an attention code ("needs you", "error", "blocked"); null for none or an unknown code. */
export function attentionWord(attention: string | null | undefined): string | null {
  return typeof attention === 'string' && own(ATTENTION, attention) ? ATTENTION[attention as LiveAttention].word : null
}

export interface AttentionBadgeProps {
  attention: LiveAttention | null | undefined
  className?: string
}

export function AttentionBadge({ attention, className }: AttentionBadgeProps) {
  if (!attention || !own(ATTENTION, attention)) return null
  const { glyph, word } = ATTENTION[attention]
  return (
    <span className={badge({ tone: attention === 'needs_you' ? 'warn' : 'red', className })} data-attention={attention}>
      <span aria-hidden="true">{glyph}</span>
      <span>{word}</span>
    </span>
  )
}
