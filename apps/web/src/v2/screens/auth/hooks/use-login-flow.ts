import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast, toUserError, type UserError } from '@v2/ui'

import { useAuth, type SignInResult } from '@/contexts/auth.context'
import { getAuthBridgeCode } from '@/lib/api/auth-bridge'
import { isCodeUsedUp } from '@/lib/api/sign-in-code'
import { prepareWebSocialLogin, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'
import api from '@/services/api'

import { holdJoinPass, inviteLinkTokenFor } from '../lib/pending-invite-store'
import { safeReturnPath } from '../lib/safe-return-path'
import { useDesktopOAuth } from './use-desktop-oauth'

// v2 login flow (ALY-77.2, BR-02): same requests, storage and messages as v1 Login, with every
// navigation sink going through safeReturnPath. Social sign-in is the API-owned PKCE flow (ALY-228.3).

const RESEND_COOLDOWN_SECONDS = 30

/** `invalid`: not a right code; `failed`: the same code may be sent again; `used`: it was right but is gone, start again. */
export type CodeOutcome = 'accepted' | 'invalid' | 'failed' | 'used'

export interface LoginFlow {
  submit: (email: string, password: string) => Promise<void>
  submitCode: (email: string, code: string) => Promise<CodeOutcome>
  submitPasskey: () => Promise<void>
  /** Shows an error of another part of the sign-in, or clears what is shown. */
  showError: (error: UserError | null) => void
  signInWithProvider: (provider: 'google' | 'github') => Promise<void>
  pending: boolean
  /** The sign-in on its way is the one with a passkey. */
  passkeyPending: boolean
  error: UserError | null
  unverifiedEmail: string | null
  resend: () => Promise<void>
  resendCooldown: number
}

function emailFromBody(error: unknown): string | undefined {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data
  const inner = (data as { error?: { message?: unknown } } | null | undefined)?.error?.message
  const email = (inner as { email?: unknown } | null | undefined)?.email
  return typeof email === 'string' && email.length > 0 ? email : undefined
}

export function useLoginFlow({
  redirect,
  onSignupClosed,
  onSignedIn,
}: {
  redirect: string | null
  /** The code was right, but nobody has an account with this address and sign-ups are closed. */
  onSignupClosed?: () => void
  /** The screen that asked for the sign-in goes on by itself: no message, no navigation. */
  onSignedIn?: () => void
}): LoginFlow {
  const navigate = useNavigate()
  const { login, loginWithCode, loginWithPasskey } = useAuth()
  const [pending, setPending] = useState(false)
  const [passkeyPending, setPasskeyPending] = useState(false)
  const [error, setError] = useState<UserError | null>(null)
  const [unverifiedEmail, setUnverifiedEmail] = useState<string | null>(null)
  const [resendCooldown, setResendCooldown] = useState(0)
  const desktop = useDesktopOAuth({ returnPath: safeReturnPath(redirect), onError: setError })
  const resending = useRef(false)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(
    () => () => {
      if (timer.current) clearInterval(timer.current)
    },
    [],
  )

  const startCooldown = useCallback(() => {
    if (timer.current) clearInterval(timer.current)
    setResendCooldown(RESEND_COOLDOWN_SECONDS)
    timer.current = setInterval(() => {
      setResendCooldown((current) => {
        if (current <= 1) {
          if (timer.current) clearInterval(timer.current)
          timer.current = null
          return 0
        }
        return current - 1
      })
    }, 1000)
  }, [])

  /** Opens what comes after an accepted password, code or passkey. */
  const signInWith = useCallback(
    async (send: (invite: { inviteLinkToken?: string }) => Promise<SignInResult>) => {
      const target = safeReturnPath(redirect)
      const inviteLinkToken = inviteLinkTokenFor(target)
      const result = await send(inviteLinkToken ? { inviteLinkToken } : {})
      if (inviteLinkToken && result.joinPass) {
        // No session (ALY-332 AC-18): the accept page joins with the pass
        holdJoinPass(inviteLinkToken, result.joinPass)
        navigate(target, { replace: true })
        return
      }
      if (result.mfaRequired) {
        const mfaPath = result.mfaEnrolled ? '/mfa/verify' : '/mfa/setup'
        navigate(target === '/' ? mfaPath : `${mfaPath}?redirect=${encodeURIComponent(target)}`, { replace: !onSignedIn })
        return
      }
      if (onSignedIn) return onSignedIn()
      toast.success('You have been signed in successfully.')
      navigate(target, { replace: true })
    },
    [navigate, onSignedIn, redirect],
  )

  const submit = useCallback(
    async (email: string, password: string) => {
      setPending(true)
      setError(null)
      setUnverifiedEmail(null)
      try {
        await signInWith((invite) => login({ email, password, ...invite }))
      } catch (caught) {
        const userError = toUserError(caught, { operation: 'login' })
        if (userError?.code === 'EMAIL_NOT_VERIFIED') {
          setUnverifiedEmail(emailFromBody(caught) ?? email)
        } else {
          setError(userError)
        }
      } finally {
        setPending(false)
      }
    },
    [login, signInWith],
  )

  const showError = useCallback((next: UserError | null) => {
    setError(next)
    setUnverifiedEmail(null)
  }, [])

  const submitCode = useCallback(
    async (email: string, code: string): Promise<CodeOutcome> => {
      setPending(true)
      showError(null)
      try {
        await signInWith((invite) => loginWithCode({ email, code, ...invite }))
        return 'accepted'
      } catch (caught) {
        const bridgeCode = getAuthBridgeCode(caught)
        if (bridgeCode === 'SIGNUP_CLOSED' && onSignupClosed) onSignupClosed()
        else showError(toUserError(caught, { operation: 'enter-sign-in-code' }))
        if (bridgeCode === 'CODE_INVALID') return 'invalid'
        return isCodeUsedUp(caught) ? 'used' : 'failed'
      } finally {
        setPending(false)
      }
    },
    [loginWithCode, onSignupClosed, showError, signInWith],
  )

  const submitPasskey = useCallback(async () => {
    setPending(true)
    setPasskeyPending(true)
    showError(null)
    try {
      await signInWith((invite) => loginWithPasskey(invite))
    } catch (caught) {
      showError(toUserError(caught, { operation: 'passkey-sign-in' }))
    } finally {
      setPending(false)
      setPasskeyPending(false)
    }
  }, [loginWithPasskey, showError, signInWith])

  const signInWithProvider = useCallback(
    async (provider: 'google' | 'github') => {
      setError(null)
      if (desktop.isDesktop) {
        await desktop.start(provider)
        return
      }
      try {
        const safeStartUrl = await prepareWebSocialLogin(provider, safeReturnPath(redirect))
        window.location.assign(safeStartUrl)
      } catch (caught) {
        takeVerifier()
        takeReturnPath()
        setError(toUserError(caught, { operation: 'oauth-sign-in' }))
      }
    },
    [desktop, redirect],
  )

  const resend = useCallback(async () => {
    if (resending.current || resendCooldown > 0 || !unverifiedEmail) return
    resending.current = true
    try {
      await api.post('/api/auth/resend-verification', { email: unverifiedEmail })
      toast.success('Verification email sent! Check your inbox.')
      startCooldown()
    } catch (caught) {
      setError(toUserError(caught, { operation: 'resend-verification' }))
    } finally {
      resending.current = false
    }
  }, [resendCooldown, startCooldown, unverifiedEmail])

  return { submit, submitCode, submitPasskey, showError, signInWithProvider, pending, passkeyPending, error, unverifiedEmail, resend, resendCooldown }
}
