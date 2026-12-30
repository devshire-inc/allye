import { useEffect } from 'react'

import { useLiveNow } from '@/hooks/use-live-clock'

import { formatDuration } from '../model/format'
import { remainingMs } from '../model/requests'

// The time left on a request (ALY-270 AC-04): a leaf, so the second tick re-renders this line and nothing above it. Each
// reading comes from `expiresAt` and the shared server-adjusted clock, never from counted ticks, so a clock jump or a
// tab that was hidden reads right on its first tick. Plain text, in no live region: it is never announced.

const SECOND_MS = 1000

export interface CountdownProps {
  expiresAt: string
  /** Called once the time left reads zero; stable, or it runs again on every change. */
  onZero(): void
}

export function Countdown({ expiresAt, onZero }: CountdownProps) {
  const left = remainingMs(expiresAt, useLiveNow())
  useEffect(() => {
    if (left === 0) onZero()
  }, [left, onZero])
  if (left === 0) return null
  // Rounded up: the last second reads 1s, never 0s with the controls still on.
  return <span className="font-mono text-ay-xs tabular-nums text-ay-m">{`expires in ${formatDuration(Math.ceil(left / SECOND_MS) * SECOND_MS)}`}</span>
}
