import { memo, useRef } from 'react'

import { useLiveNow } from '@/hooks/use-live-clock'
import { captainElapsed, captainHeadline, captainNoEnd, type Clarity } from '../model/clarity'
import { formatDuration } from '../model/format'
import { AgentText } from './AgentText'

// The clock leaves of the captain (ALY-284 NFR-01, AC-56): the model never takes the 1 s clock, so what moves with it
// (the elapsed time, and the headline that "Run a command" takes over after its 20 s hold, AC-04) lives here and a tick
// re-renders nothing else. Shared with the ship's now card (C-10). `atMs` is a replay's fixed data time.

/** The line in force, the same across the pushed and the stored copy of one line, new for a later line in the same words. */
function lineKey(runId: string, c: Clarity, nowMs: number, headline: string): string {
  const released = c.held !== null && nowMs >= c.held.releaseAtMs
  return [runId, headline, released, c.lines.filter((l) => l.text === headline).at(-1)?.at].join('\n')
}

export interface CaptainElapsedProps {
  runId: string
  clarity: Clarity
  /** A replay's time: the display is that time's, with no high-water mark. */
  atMs?: number
  className?: string
}

/**
 * The elapsed time of the headline; nothing without one, or for a command with no end reported. The stored copy of a pushed command can land with an `end`
 * earlier than what already ticked by: the mark keeps the display from stepping back (AC-05), per line.
 */
export const CaptainElapsed = memo(function CaptainElapsed({ runId, clarity, atMs, className }: CaptainElapsedProps) {
  const liveNow = useLiveNow()
  const mark = useRef<{ key: string; ms: number } | null>(null)
  const nowMs = atMs ?? liveNow
  const headline = captainHeadline(clarity, nowMs)
  // The key holds the phrase: it goes with the line (AC-53).
  if (headline === null || captainNoEnd(clarity, nowMs)) {
    mark.current = null
    return null
  }
  let ms = captainElapsed(clarity, nowMs)
  if (atMs === undefined) {
    const key = lineKey(runId, clarity, nowMs, headline)
    if (mark.current?.key === key) ms = Math.max(ms, mark.current.ms)
    mark.current = { key, ms }
  } else mark.current = null
  return (
    <span data-captain-elapsed="" className={className}>
      {formatDuration(ms)}
    </span>
  )
})

export interface CaptainHeadlineProps {
  clarity: Clarity
  /** The blinking cursor. Absent under reduced motion: it stays, still. */
  motion: boolean
  atMs?: number
  className?: string
}

/** "▸ <headline>" with its cursor; nothing without a line. */
export const CaptainHeadline = memo(function CaptainHeadline({ clarity, motion, atMs, className }: CaptainHeadlineProps) {
  const liveNow = useLiveNow()
  const headline = captainHeadline(clarity, atMs ?? liveNow)
  if (headline === null) return null
  return (
    <span data-captain-headline="" className={['truncate', className].filter(Boolean).join(' ')}>
      <span aria-hidden="true">▸</span> <AgentText text={headline} />
      <span aria-hidden="true" className={motion ? 'live-blink text-ay-a' : 'text-ay-a'}>
        ▍
      </span>
    </span>
  )
})
