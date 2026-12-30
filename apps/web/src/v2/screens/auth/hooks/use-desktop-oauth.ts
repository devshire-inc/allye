import { isAxiosError } from 'axios'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast, toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { isElectron } from '@/lib/desktop'
import { oauthExchange, type OAuthProvider } from '@/lib/api/auth-bridge'
import { completeOAuthLogin } from '@/lib/oauth-pkce'
import { sessionNumber } from '@/lib/session-takeover'

// Desktop social login (ALY-228.3b, AC-07, BR-03, D-02). The system browser runs the API flow and returns through
// allye://auth/callback; the main process keeps the PKCE verifier and hands `{ code, codeVerifier }` over once, only
// when this app started the attempt. Listeners are registered here (login and consent screens) and then the main
// process is told to flush links it queued; on cleanup it queues again. Outside Electron every part is a no-op.

export interface DesktopOAuth {
  isDesktop: boolean
  start: (provider: OAuthProvider) => Promise<void>
}

export function useDesktopOAuth({
  returnPath,
  onError,
}: {
  /** Already-safe in-app path to open after a successful sign in. */
  returnPath: string
  onError: (error: UserError | null) => void
}): DesktopOAuth {
  const navigate = useNavigate()
  const { loginWithSocialTokens } = useAuth()
  const latest = useRef({ navigate, loginWithSocialTokens, returnPath, onError })
  latest.current = { navigate, loginWithSocialTokens, returnPath, onError }
  const desktop = isElectron()

  useEffect(() => {
    if (!isElectron()) return undefined
    const auth = window.electronAPI!.auth
    const stopCode = auth.onOAuthCode(({ code, codeVerifier }) => {
      void (async () => {
        const current = latest.current
        current.onError(null)
        try {
          const session = sessionNumber()
          const payload = await oauthExchange({ code, codeVerifier })
          const target = current.returnPath
          const mfaPath = await completeOAuthLogin(payload, session, target, (access, refresh, returnTo) => {
            // Told before: over another person's session the page loads again and nothing after this line runs
            auth.oauthResult(true)
            return current.loginWithSocialTokens(access, refresh, returnTo)
          })
          if (mfaPath) auth.oauthResult(true)
          if (mfaPath) {
            current.navigate(target === '/' ? mfaPath : `${mfaPath}?redirect=${encodeURIComponent(target)}`, { replace: true })
          } else {
            current.navigate(target, { replace: true })
          }
        } catch (caught) {
          // Never hand a raw non-API error (its message may carry the code or verifier) to the mapper.
          auth.oauthResult(false)
          const safe = isAxiosError(caught) ? caught : new Error('Social sign-in failed')
          current.onError(toUserError(safe, { operation: 'social-login' }))
        }
      })()
    })
    const stopIgnored = auth.onOAuthIgnored(() => {
      toast.info('That sign-in link is not valid or no sign-in is waiting. Start again from the sign-in screen.')
    })
    auth.rendererReady()
    return () => {
      stopCode()
      stopIgnored()
      auth.rendererNotReady()
    }
  }, [])

  const start = useCallback(async (provider: OAuthProvider) => {
    latest.current.onError(null)
    try {
      await window.electronAPI!.auth.startOAuth(provider, import.meta.env.VITE_API_URL || '')
    } catch (caught) {
      latest.current.onError(toUserError(caught, { operation: 'oauth-sign-in' }))
    }
  }, [])

  return useMemo(() => ({ isDesktop: desktop, start }), [desktop, start])
}
