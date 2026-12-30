import { useEffect } from 'react'
import { isElectron } from '@/lib/desktop'
import { sseService } from '@/lib/sse-service'
import { LIVE_REQUEST_SSE_EVENT } from '@/types/live.types'

// Electron's native notification for a new Live request (ALY-270 AC-11, D-10). This hook only says "a new one arrived":
// main holds the text, checks the focus and takes no argument. It has its own parser so a phrase, a nonce or a hash
// never enters it: a request id is all it keeps, in memory, and only to count each request once.

/** Seen ids kept; past it the oldest goes first. A request stays pending for minutes, so this outlasts any repeat. */
export const LIVE_NOTIFY_SEEN_MAX = 200

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The id of a pending answerable request, else null; anything malformed reads as not one. */
function offeredRequestId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const { id, state, answerable } = payload as { id?: unknown; state?: unknown; answerable?: unknown }
  return typeof id === 'string' && REQUEST_ID.test(id) && state === 'pending' && answerable === true ? id : null
}

/** Subscribes to the `request` stream event for every run of the user. Electron only; mounted once, by the shell. */
export function useLiveRequestNotify(): void {
  useEffect(() => {
    if (!isElectron()) return
    const seen = new Set<string>()
    const onRequest = (payload: unknown) => {
      const id = offeredRequestId(payload)
      if (id === null || seen.has(id)) return
      seen.add(id)
      if (seen.size > LIVE_NOTIFY_SEEN_MAX) seen.delete(seen.values().next().value)
      window.electronAPI!.notifyLiveRequest()
    }
    sseService.on(LIVE_REQUEST_SSE_EVENT, onRequest)
    return () => sseService.off(LIVE_REQUEST_SSE_EVENT, onRequest)
  }, [])
}
