import { useEffect, useRef } from 'react'
import { useAuth } from '@/contexts/auth.context'
import { isElectron } from '@/lib/desktop'

// The web push sync at each signed-in app open (ALY-275 D-08). Thin on purpose: the logic lives in `lib/pwa/push-client`,
// loaded by a dynamic import so it stays out of the initial chunk. Imported by path from the shell, never from the
// hooks barrel. Electron has no web push (BR-05); a failure is the client's to log, so nothing is ever unhandled here.

/** Runs the sync once per mount, as soon as a user is known. */
export function usePushSync(): void {
  const userId = useAuth().user?.id
  const started = useRef(false)
  useEffect(() => {
    if (started.current || !userId || isElectron()) return
    started.current = true
    import('@/lib/pwa/push-client')
      .then((client) => client.syncPush(userId))
      .catch(() => {})
  }, [userId])
}
