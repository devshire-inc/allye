import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { registerAppNavigateGuard } from '@/lib/app-navigation'
import { isElectron } from '@/lib/desktop'
import { checkPushUrl, pushSessionId } from '@/lib/pwa/push-url'
import { SW_SCOPE } from '@/lib/pwa/sw-protocol'
// By path, never the `@v2/patterns` barrel: this file is eager (initial chunk budget).
import { confirmProgrammaticLeave, runGuarded } from '@v2/patterns/document/leave-registry'

/** The one message the worker sends to a window after a notification tap (ALY-275 contract C5). */
const NAVIGATE_TYPE = 'ALLYE_NAVIGATE'

function navigateUrl(data: unknown): { url: unknown } | null {
  if (typeof data !== 'object' || data === null || !('type' in data) || data.type !== NAVIGATE_TYPE) return null
  return { url: 'url' in data ? data.url : undefined }
}

/**
 * The worker's navigate message (ALY-275.4, AC-10, AC-11, D-07), mounted once inside the router above Routes, so it sits
 * above `ProtectedRoute` and works signed out. Eager and tiny: renders nothing, imports no auth, service or dynamic chunk.
 *
 * It acts only when `event.source` (captured synchronously) is the active worker of the scope's registration, which
 * also holds on an uncontrolled window where `controller` is null, and only when the message `url` is a string that
 * passes `checkPushUrl` unchanged: an invalid or non-string url is ignored (no registration lookup, no navigation). The target is rebuilt from the captured short id and
 * never from the message string, so the router base (`/hq`, none on desktop) is never part of it. It navigates through
 * the router, through the shared leave guard (ALY-292.1, `runGuarded`): over a Document with unsaved text it asks
 * first and stays on cancel. This component also installs the guard of `appNavigate` (toast actions outside the
 * router) for as long as it is mounted, Electron included.
 * Electron gets no worker listener at all (AC-16, BR-05); this file never registers a worker.
 */
export function SwMessageBridge(): null {
  const navigate = useNavigate()
  // Latest navigate without re-registering the listener on every location change.
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate

  // Toast actions (`appNavigate`) live outside the router and ask through the same registry.
  useEffect(() => {
    registerAppNavigateGuard(confirmProgrammaticLeave)
    return () => registerAppNavigateGuard(null)
  }, [])

  useEffect(() => {
    const container = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker
    if (!container || isElectron()) return undefined
    let mounted = true
    const onMessage = (event: MessageEvent) => {
      const source = event.source
      const message = navigateUrl(event.data)
      if (source === null || message === null) return
      const { url } = message
      // The url must be a string that passes the shared check as it is: anything else is ignored, not mapped to Live.
      if (typeof url !== 'string' || checkPushUrl(url) !== url) return
      const id = pushSessionId(url)
      container.getRegistration(SW_SCOPE).then(
        (registration) => {
          if (!mounted || !registration || !registration.active || registration.active !== source) return
          const target = id === null ? '/live' : `/live?session=${id}`
          // The prompt can outlive the bridge: a late answer never navigates.
          void runGuarded(() => {
            if (mounted) navigateRef.current(target)
          })
        },
        () => undefined,
      )
    }
    container.addEventListener('message', onMessage)
    // Delivers the messages queued before this listener existed (a tap that cold-started the window).
    container.startMessages?.()
    return () => {
      mounted = false
      container.removeEventListener('message', onMessage)
    }
  }, [])

  return null
}
