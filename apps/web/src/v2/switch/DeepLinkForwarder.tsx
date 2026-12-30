import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { isElectron } from '@/lib/desktop'
import { Logger } from '@/services/logger.service'
// By path, never the `@v2/patterns` barrel: the forwarder is eager.
import { runGuarded } from '@v2/patterns/document/leave-registry'
import { isAllowedDeepLink } from './deep-link-policy'

/**
 * The single `allye://` deep-link forwarder (BR-10), mounted once inside the router above Routes.
 * Navigation only: allow-listed in-app paths are navigated to (through the shared leave guard, ALY-292.1: over a
 * Document with unsaved text it asks first); anything else is dropped with one
 * warning (reason only, never the URL or any token value).
 *
 * `allye://auth/callback?code=` never reaches this component: the main process handles it (queue until
 * the auth screens are ready, dedupe by code, exchange only with a pending attempt, ALY-228.3b) and
 * delivers it through `electronAPI.auth`, handled by `useDesktopOAuth`. The policy still rejects auth
 * routes and code parameters as a second line of defense.
 *
 * Cold-start limitation (other links): preload's `onDeepLink` is a plain `ipcRenderer.on` with no
 * buffer, so a non-auth link delivered before this effect registers (before React mounts) is lost;
 * warm-start links (`open-url`, second instance) are unaffected.
 */
export function DeepLinkForwarder(): null {
  const navigate = useNavigate()
  // Latest navigate without re-registering the IPC listener on every location change.
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate

  useEffect(() => {
    if (!isElectron()) return undefined
    let mounted = true
    const unlisten = window.electronAPI!.onDeepLink((url: string) => {
      const allowed = isAllowedDeepLink(url)
      if (allowed) {
        const { path } = allowed
        void runGuarded(() => {
          if (mounted) navigateRef.current(path) // a late answer after unmount never navigates
        })
        return
      }
      Logger.warn('Deep link ignored by the forwarder', { reason: 'not-allow-listed-or-auth-material' })
    })
    return () => {
      mounted = false
      unlisten()
    }
  }, [])

  return null
}
