/**
 * The browser's local calendar date and UTC offset for the Todos views (BR-04).
 * `today` is a YYYY-MM-DD local date; `utcOffset` is minutes EAST of UTC (the negative of
 * Date.getTimezoneOffset()). Recomputed at local midnight, on visibilitychange (tab visible)
 * and on window focus, and by a guard tick at most every minute so a computer that slept
 * through midnight (timer drift) corrects itself.
 */
import { useEffect, useState } from 'react'
import { localIsoDate, utcOffsetMinutes } from '@/v2/screens/todos/model/classify'

export interface LocalToday {
  today: string
  utcOffset: number
}

/** Longest wait between two checks: the drift guard. */
export const LOCAL_TODAY_GUARD_MS = 60_000
/** setTimeout stores the delay in 32 bits; never wait longer than this. */
const MAX_DELAY_MS = 2_147_000_000

export function readLocalToday(now: Date = new Date()): LocalToday {
  return { today: localIsoDate(now), utcOffset: utcOffsetMinutes(now) }
}

/** Milliseconds to the next local midnight, by calendar (new Date(y, m, d + 1)), never +24h. */
export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return Math.max(0, next.getTime() - now.getTime())
}

export function useLocalToday(): LocalToday {
  const [value, setValue] = useState<LocalToday>(() => readLocalToday())

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined

    const sync = () => {
      const next = readLocalToday()
      setValue((prev) => (prev.today === next.today && prev.utcOffset === next.utcOffset ? prev : next))
    }

    const arm = () => {
      const delay = Math.min(msUntilNextLocalMidnight() + 50, LOCAL_TODAY_GUARD_MS, MAX_DELAY_MS)
      timer = setTimeout(() => {
        sync()
        arm()
      }, delay)
    }

    const onWake = () => {
      if (document.visibilityState === 'hidden') return
      sync()
      if (timer !== undefined) clearTimeout(timer)
      arm()
    }

    // The clock may have moved between render and effect.
    sync()
    arm()
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('focus', onWake)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('focus', onWake)
    }
  }, [])

  return value
}
