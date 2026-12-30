import { useCallback, useEffect, useRef, useState } from 'react'

import { useAuth } from '@/contexts/auth.context'
import { isElectron } from '@/lib/desktop'
import { computePushState, type PushState } from '@/lib/pwa/push-state'
import type { DisableOutcome, EnableOutcome } from '@/lib/pwa/push-client'

// The thin hook over the push client (ALY-275 D-09). Imported by path, never from `hooks/index.ts`, so the barrel cannot
// pull it into the initial chunk. The client is loaded in an effect, not on click: the click must reach
// `Notification.requestPermission` with nothing awaited (AC-02), so `enable` is a no-op until the module is in hand.
// Nothing here prompts: mounting only reads the held registration (BR-01). Electron has no web push: no import, no read.

type PushClient = typeof import('@/lib/pwa/push-client')

export interface PushSubscriptionControl {
  /** `hidden` until the client has loaded, and always in Electron. */
  state: PushState
  /** A change is running. */
  busy: boolean
  /** Call it from the click handler itself. Null when nothing could start (not ready, no user, busy). Rejects with the failure to show. */
  enable: () => Promise<EnableOutcome | null>
  disable: () => Promise<DisableOutcome | null>
}

export function usePushSubscription(): PushSubscriptionControl {
  const userId = useAuth().user?.id
  const [client, setClient] = useState<PushClient | null>(null)
  const [state, setState] = useState<PushState>('hidden')
  const [busy, setBusy] = useState(false)
  const running = useRef(false)

  useEffect(() => {
    if (isElectron()) return
    let live = true
    void import('@/lib/pwa/push-client')
      .then(async (module) => {
        await module.loadPushRegistration()
        if (!live) return
        setClient(module)
        setState(computePushState(module.readPushEnv()))
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  const run = useCallback(
    <T>(start: (module: PushClient) => Promise<T>): Promise<T | null> => {
      if (!client || running.current) return Promise.resolve(null)
      running.current = true
      setBusy(true)
      // `start` runs now, inside the caller's click: its synchronous part is the user activation.
      return start(client).finally(() => {
        running.current = false
        setBusy(false)
        setState(computePushState(client.readPushEnv()))
      })
    },
    [client],
  )

  const enable = useCallback(
    () => (userId ? run((module) => module.enablePush(userId)) : Promise.resolve(null)),
    [run, userId],
  )
  const disable = useCallback(() => run((module) => module.disablePush()), [run])

  return { state, busy, enable, disable }
}
