import { AxiosError, isAxiosError } from 'axios'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { accessErrorMessage, readAccessError } from '@/lib/api/access-errors'
import { getAuthBridgeCode, oauthExchange, type AuthBridgeErrorCode } from '@/lib/api/auth-bridge'
import { completeOAuthLogin, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'
import { sessionNumber } from '@/lib/session-takeover'

import { holdJoinPass, inviteLinkTokenFor, signInPathFor } from '../lib/pending-invite-store'
import { safeReturnPath } from '../lib/safe-return-path'
import { clearSocialIntent, saveSocialIntent } from '../lib/social-intent-store'

// v2 social-login callback (ALY-228.3, AC-06, BR-03, D-02): the API lands here with `?code=` only. The code is
// read once and removed from the URL before any await, the verifier is taken from sessionStorage (and removed),
// and `{ code, codeVerifier }` is exchanged at the API once. No token ever travels in the URL.

export type AuthCallbackStatus = 'processing' | 'success' | 'error'

export interface AuthCallback {
  status: AuthCallbackStatus
  error: UserError | null
  /** Where "Back to login" leads: the sign-in keeps the invite the person came from (ALY-332 AC-15). */
  backTarget: string
}

type CallbackState = Omit<AuthCallback, 'backTarget'>

const CODE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const API_ERROR_CODES: readonly AuthBridgeErrorCode[] = ['OAUTH_CODE_INVALID', 'OAUTH_REDIRECT_NOT_ALLOWED']

/** The table message of a bridge OAuth code, through the same mapper as an API failure. */
function oauthFailure(code: AuthBridgeErrorCode): UserError | null {
  const error = new AxiosError('OAuth failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: '',
    data: { statusCode: 400, code, message: code },
    headers: {},
    config: { headers: {} } as never,
  })
  return toUserError(error, { operation: 'social-login' })
}

function failure(code: AuthBridgeErrorCode): CallbackState {
  return { status: 'error', error: oauthFailure(code) }
}

/** Where a person goes who must sign in with a passkey: a sign-in that still opens the page they wanted. */
function passkeySignInPath(safeTarget: string): string {
  if (safeTarget.startsWith('/oauth/consent?')) return safeTarget
  return safeTarget === '/' ? signInPathFor(safeTarget) : `/login?redirect=${encodeURIComponent(safeTarget)}`
}

/** Reads `code` and `error` once and removes them (and any hash) from the URL, before any await. */
function readAndStrip(): { code: string | null; error: string | null } {
  const query = new URLSearchParams(window.location.search)
  const code = query.get('code')
  const error = query.get('error')
  for (const name of ['code', 'error', 'error_description', 'state']) query.delete(name)
  const search = query.toString()
  try {
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${search ? `?${search}` : ''}`)
  } catch {
    // history unavailable
  }
  return { code, error }
}

export function useAuthCallback(): AuthCallback {
  const navigate = useNavigate()
  const { loginWithSocialTokens } = useAuth()
  const [state, setState] = useState<CallbackState>({ status: 'processing', error: null })
  const [backTarget, setBackTarget] = useState<string>('/login')
  const handled = useRef(false)

  useEffect(() => {
    // StrictMode runs the effect twice: the code is single use, so only the first run may exchange.
    if (handled.current) return
    handled.current = true

    const { code, error } = readAndStrip()
    const codeVerifier = takeVerifier()
    const safeTarget = safeReturnPath(takeReturnPath())
    const safeBack = signInPathFor(safeTarget)
    setBackTarget(safeBack)

    if (error !== null) {
      const known = API_ERROR_CODES.find((candidate) => candidate === error)
      setState(failure(known ?? 'OAUTH_CODE_INVALID'))
      return
    }
    if (code === null || !CODE_PATTERN.test(code) || !codeVerifier) {
      setState(failure('OAUTH_CODE_INVALID'))
      return
    }

    void (async () => {
      try {
        const session = sessionNumber()
        const inviteLinkToken = inviteLinkTokenFor(safeTarget)
        const payload = await oauthExchange(inviteLinkToken ? { code, codeVerifier, inviteLinkToken } : { code, codeVerifier })
        // Gated access (ALY-248.3, AC-07): decided before any session work; no tokens exist for these outcomes.
        if (payload.outcome === 'queued') {
          clearSocialIntent()
          navigate(safeBack, { replace: true, state: { queued: true } })
          setState({ status: 'success', error: null })
          return
        }
        if (payload.outcome === 'terms_required') {
          const { intent, email, name, termsVersion, privacyVersion } = payload
          const saved =
            typeof intent === 'string' &&
            typeof termsVersion === 'string' &&
            typeof privacyVersion === 'string' &&
            saveSocialIntent({
              intent,
              email: typeof email === 'string' ? email : '',
              name: typeof name === 'string' ? name : '',
              termsVersion,
              privacyVersion,
              codeVerifier,
              returnPath: safeTarget,
            })
          if (!saved) throw new Error('Social sign-in returned no terms step')
          navigate(safeBack, { replace: true, state: { socialTerms: true } })
          setState({ status: 'success', error: null })
          return
        }
        const mfaPath = await completeOAuthLogin(
          payload,
          session,
          safeTarget,
          loginWithSocialTokens,
          inviteLinkToken ? (joinPass) => holdJoinPass(inviteLinkToken, joinPass) : undefined,
        )
        if (mfaPath) {
          navigate(safeTarget === '/' ? mfaPath : `${mfaPath}?redirect=${encodeURIComponent(safeTarget)}`, { replace: true })
        } else {
          navigate(safeTarget, { replace: true })
        }
        setState({ status: 'success', error: null })
      } catch (caught) {
        const access = readAccessError(caught)
        if (access) {
          clearSocialIntent()
          setState({ status: 'error', error: { title: accessErrorMessage(access.code), isUnexpected: false } })
          return
        }
        if (getAuthBridgeCode(caught) === 'PASSKEY_REQUIRED') setBackTarget(passkeySignInPath(safeTarget))
        // Never hand a raw non-API error (its message may carry the code or verifier) to the mapper or the logger.
        const safe = isAxiosError(caught)
          ? caught
          : Object.assign(new Error('Social sign-in failed'), { name: caught instanceof Error ? caught.name : 'Error' })
        setState({ status: 'error', error: toUserError(safe, { operation: 'social-login' }) })
      }
    })()
  }, [loginWithSocialTokens, navigate])

  return { ...state, backTarget }
}
