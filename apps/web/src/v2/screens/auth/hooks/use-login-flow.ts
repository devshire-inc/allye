import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast, toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { prepareWebSocialLogin, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'
import api from '@/services/api'

import { holdJoinPass, inviteLinkTokenFor } from '../lib/pending-invite-store'
import { safeReturnPath } from '../lib/safe-return-path'
import { useDesktopOAuth } from './use-desktop-oauth'

// v2 login flow (ALY-77.2, BR-02): same requests, storage and messages as v1 Login, with every
// navigation sink going through safeReturnPath. Social sign-in is the API-owned PKCE flow (ALY-228.3).

const RESEND_COOLDOWN_SECONDS = 30

export interface LoginFlow {
  submit: (email: string, password: string) => Promise<void>
  signInWithProvider: (provider: 'google' | 'github') => Promise<void>
  pending: boolean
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

export function useLoginFlow({ redirect }: { redirect: string | null }): LoginFlow {
  const navigate = useNavigate()
  const { login } = useAuth()
  const [pending, setPending] = useState(false)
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

  const submit = useCallback(
    async (email: string, password: string) => {
      setPending(true)
      setError(null)
      setUnverifiedEmail(null)
      try {
        const target = safeReturnPath(redirect)
        const inviteLinkToken = inviteLinkTokenFor(target)
        const result = await login(inviteLinkToken ? { email, password, inviteLinkToken } : { email, password })
        if (inviteLinkToken && result.joinPass) {
          // No session (ALY-332 AC-18): the accept page joins with the pass
          holdJoinPass(inviteLinkToken, result.joinPass)
          navigate(target, { replace: true })
          return
        }
        if (result.mfaRequired) {
          const mfaPath = result.mfaEnrolled ? '/mfa/verify' : '/mfa/setup'
          navigate(target === '/' ? mfaPath : `${mfaPath}?redirect=${encodeURIComponent(target)}`, { replace: true })
          return
        }
        toast.success('You have been signed in successfully.')
        navigate(target, { replace: true })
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
    [login, navigate, redirect],
  )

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

  return { submit, signInWithProvider, pending, error, unverifiedEmail, resend, resendCooldown }
}
