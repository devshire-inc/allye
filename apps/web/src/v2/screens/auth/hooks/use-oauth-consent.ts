import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { mfaFactors, mfaSetupSession, mfaSudoStart } from '@/lib/api/auth-bridge'
import { setMfaTicket } from '@/lib/mfa-ticket-store'
import { prepareWebSocialLogin, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'
import { oauthService, OAuthInteractionError } from '@/services/oauth.service'
import type { ConsentInteractionView } from '@/services/oauth.service'

import { safeReturnPath } from '../lib/safe-return-path'
import { useDesktopOAuth } from './use-desktop-oauth'

// v2 OAuth consent (ALY-77.3, BR-02): the same requests as v1 OAuthConsent over the
// existing oauthService. The csrf_token only lives in the interaction view held in this hook's
// memory (never a URL, storage, log or query key); the consent view comes only from the server.

const UID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/
const GENERIC_TITLE = 'Something went wrong.'

export type ConsentStep = 'loading' | 'login' | 'consent' | 'submitting' | 'redirecting' | 'error'

export interface OAuthConsent {
  step: ConsentStep
  validUid: boolean
  view: ConsentInteractionView | null
  tenantId: string
  setTenantId: (tenantId: string) => void
  error: UserError | null
  pending: boolean
  loginPending: boolean
  needsMfaPassword: boolean
  mfaPassword: string
  setMfaPassword: (password: string) => void
  canApprove: boolean
  retry: () => void
  login: (email: string, password: string) => Promise<void>
  socialLogin: (provider: 'google' | 'github') => Promise<void>
  submitMfaPassword: () => Promise<void>
  decide: (decision: 'approve' | 'deny') => Promise<void>
  switchAccount: () => void
}

function fail(title: string): UserError {
  return { title, isUnexpected: false }
}

/** Coded API message / interaction error message when there is one, the v1 fallback otherwise. */
function consentError(cause: unknown, fallback: string): UserError | null {
  if (cause instanceof OAuthInteractionError) return { title: cause.message, code: cause.code, status: cause.status, isUnexpected: false }
  const mapped = toUserError(cause, { operation: 'oauth-consent' })
  if (!mapped) return null
  if (mapped.isUnexpected || mapped.title === GENERIC_TITLE) return fail(fallback)
  return mapped
}

export function useOAuthConsent({
  uid: rawUid,
}: {
  uid: string | readonly string[] | null
}): OAuthConsent {
  const navigate = useNavigate()
  const { isAuthenticated, isLoading: authLoading, user, login: authLogin, logout } = useAuth()

  const uids = rawUid === null ? [] : typeof rawUid === 'string' ? [rawUid] : [...rawUid]
  const uid = uids.length === 1 ? uids[0] : ''
  const validUid = uids.length === 1 && UID_PATTERN.test(uid)
  const consentPath = validUid ? safeReturnPath(`/oauth/consent?interaction_uid=${encodeURIComponent(uid)}`) : '/'

  const [step, setStep] = useState<ConsentStep>('loading')
  const [view, setView] = useState<ConsentInteractionView | null>(null)
  const [tenantId, setTenantIdState] = useState('')
  const [error, setError] = useState<UserError | null>(null)
  const [reload, setReload] = useState(0)
  const [loginPending, setLoginPending] = useState(false)
  const [needsMfaPassword, setNeedsMfaPassword] = useState(false)
  const [mfaPassword, setMfaPassword] = useState('')
  const desktop = useDesktopOAuth({ returnPath: consentPath, onError: setError })
  const settled = useRef(false)
  const deciding = useRef(false)

  const pending = step === 'submitting' || step === 'redirecting'

  useEffect(() => {
    if (authLoading) {
      setStep('loading')
      return
    }
    if (!validUid) {
      setView(null)
      setError(fail('Invalid authorization request. Start a new connection in your application.'))
      setStep('error')
      return
    }
    if (!isAuthenticated) {
      setView(null)
      setStep('login')
      return
    }
    let active = true
    setStep('loading')
    setView(null)
    oauthService
      .getConsentInteraction(uid)
      .then((data) => {
        if (!active) return
        settled.current = false
        setView(data)
        setTenantIdState(data.eligible_tenants.length === 1 ? data.eligible_tenants[0].id : '')
        setNeedsMfaPassword(false)
        setStep('consent')
      })
      .catch((cause: unknown) => {
        if (!active) return
        setError(consentError(cause, 'Authorization is temporarily unavailable. Try again.'))
        setStep(cause instanceof OAuthInteractionError && cause.status === 401 ? 'login' : 'error')
      })
    return () => {
      active = false
    }
  }, [authLoading, isAuthenticated, user?.id, uid, validUid, reload])

  const retry = useCallback(() => {
    setError(null)
    setReload((value) => value + 1)
  }, [])

  const setTenantId = useCallback((next: string) => {
    setTenantIdState(next)
    setNeedsMfaPassword(false)
    setMfaPassword('')
  }, [])

  const login = useCallback(
    async (email: string, password: string) => {
      setLoginPending(true)
      setError(null)
      try {
        const result = await authLogin({ email, password })
        if (result.mfaRequired) {
          const mfaPath = result.mfaEnrolled ? '/mfa/verify' : '/mfa/setup'
          navigate(`${mfaPath}?redirect=${encodeURIComponent(consentPath)}`)
        } else {
          setReload((value) => value + 1)
        }
      } catch (cause) {
        setError(consentError(cause, 'Sign in failed. Try again.'))
      } finally {
        setLoginPending(false)
      }
    },
    [authLogin, consentPath, navigate],
  )

  const socialLogin = useCallback(
    async (provider: 'google' | 'github') => {
      setLoginPending(true)
      setError(null)
      if (desktop.isDesktop) {
        await desktop.start(provider)
        setLoginPending(false)
        return
      }
      try {
        const safeStartUrl = await prepareWebSocialLogin(provider, consentPath)
        window.location.assign(safeStartUrl)
      } catch {
        takeVerifier()
        takeReturnPath()
        setError(fail('Social sign in could not start. Try again.'))
        setLoginPending(false)
      }
    },
    [consentPath, desktop],
  )

  // MFA through the auth bridge (ALY-228.2): a signed-in user starts a step-up (sudo-start, bearer) and, with a
  // verified factor, continues on /mfa/verify with that sudo ticket. Without a factor, enrollment needs the
  // password (setup-session) and continues on /mfa/setup. No Supabase session or token is involved.
  const beginMfa = useCallback(
    async (password?: string) => {
      setStep('submitting')
      setError(null)
      try {
        if (password !== undefined) {
          setMfaTicket(await mfaSetupSession(password), 'setup')
          setMfaPassword('')
          navigate(`/mfa/setup?redirect=${encodeURIComponent(consentPath)}`)
          return
        }
        const sudoTicket = await mfaSudoStart()
        const factors = await mfaFactors(sudoTicket)
        if (!factors.some((factor) => factor.type === 'totp' && factor.status === 'verified')) {
          setNeedsMfaPassword(true)
          setStep('consent')
          return
        }
        setMfaTicket(sudoTicket, 'sudo')
        navigate(`/mfa/verify?redirect=${encodeURIComponent(consentPath)}`)
      } catch (cause) {
        setError(consentError(cause, 'Two-factor authentication could not start. Try again.'))
        setStep('consent')
      }
    },
    [consentPath, navigate],
  )

  const submitMfaPassword = useCallback(() => beginMfa(mfaPassword), [beginMfa, mfaPassword])

  const decide = useCallback(
    async (decision: 'approve' | 'deny') => {
      if (!view || pending || settled.current || deciding.current || needsMfaPassword || (decision === 'approve' && !tenantId)) return
      deciding.current = true
      setStep('submitting')
      setError(null)
      try {
        const body =
          decision === 'approve'
            ? { decision, tenant_id: tenantId, csrf_token: view.csrf_token }
            : { decision, csrf_token: view.csrf_token }
        const result = await oauthService.decideConsent(uid, body)
        settled.current = true
        setStep('redirecting')
        const safeHref = result.redirect_uri
        window.location.assign(safeHref)
      } catch (cause) {
        if (cause instanceof OAuthInteractionError && cause.code === 'mfa_required') {
          await beginMfa()
          return
        }
        setError(consentError(cause, 'Authorization could not be completed. Try again.'))
        if (cause instanceof OAuthInteractionError && cause.status === 401) {
          setView(null)
          setStep('login')
        } else {
          // The csrf_token is single use: drop the view and fetch a fresh interaction.
          setView(null)
          setReload((value) => value + 1)
        }
      } finally {
        deciding.current = false
      }
    },
    [beginMfa, needsMfaPassword, pending, tenantId, uid, view],
  )

  const switchAccount = useCallback(() => logout(consentPath), [consentPath, logout])

  return {
    step,
    validUid,
    view,
    tenantId,
    setTenantId,
    error,
    pending,
    loginPending,
    needsMfaPassword,
    mfaPassword,
    setMfaPassword,
    canApprove: view !== null && tenantId !== '' && !pending && !needsMfaPassword,
    retry,
    login,
    socialLogin,
    submitMfaPassword,
    decide,
    switchAccount,
  }
}
