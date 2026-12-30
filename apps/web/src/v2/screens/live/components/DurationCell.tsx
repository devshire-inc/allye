import { memo } from 'react'

import { durationMs, useLiveDuration, useLiveNow } from '@/hooks/use-live-clock'
import { formatDuration } from '../model/format'

// The only consumers of the shared 1 s clock on the screen (BR-07, AC-11): rows hold no clock, so a tick
// re-renders these small memoized cells and never the whole list.

export interface DurationCellProps {
  startIso: string
  /** Null keeps counting up to the corrected now. */
  endIso: string | null
  /** Accessible name of the value, e.g. "time in state". */
  label: string
  className?: string
}

export const DurationCell = memo(function DurationCell({ startIso, endIso, label, className }: DurationCellProps) {
  const ms = useLiveDuration(startIso, endIso)
  return (
    <span className={className} title={label} aria-label={`${label} ${formatDuration(ms)}`} data-duration="">
      {formatDuration(ms)}
    </span>
  )
})

export interface StaleLabelProps {
  lastEventAt: string
  className?: string
}

/** "no signal Nm" for a stale run (AC-06); `stale` itself comes from the server/realtime rule. */
export const StaleLabel = memo(function StaleLabel({ lastEventAt, className }: StaleLabelProps) {
  const now = useLiveNow()
  const minutes = Math.floor(durationMs(lastEventAt, null, now) / 60000)
  return (
    <span className={className} data-stale="">
      no signal {minutes}m
    </span>
  )
})
