import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { runWithReauthRetry, toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { useSudo } from '@/contexts/sudo.context'
import { useReauth, type ReauthPromptData } from '@/hooks/use-reauth'
import { mfaSetupSession, mfaSudoStart } from '@/lib/api/auth-bridge'
import { setMfaTicket } from '@/lib/mfa-ticket-store'
import { canUsePasskeys } from '@/lib/passkeys'
import { mfaService } from '@/services/mfa.service'
import { oauthService, OAuthInteractionError } from '@/services/oauth.service'
import type { ConsentInteractionView } from '@/services/oauth.service'

import { safeReturnPath } from '../lib/safe-return-path'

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
  canApprove: boolean
  /** Loads the request again: also after a sign-in. */
  retry: () => void
  /** The path of this request, for the sign-in that comes back to it. */
  consentPath: string
  /** The confirmation that the set-up of a second factor asks for. */
  promptProps: ReauthPromptData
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
  const { isAuthenticated, isLoading: authLoading, user, logout } = useAuth()

  const uids = rawUid === null ? [] : typeof rawUid === 'string' ? [rawUid] : [...rawUid]
  const uid = uids.length === 1 ? uids[0] : ''
  const validUid = uids.length === 1 && UID_PATTERN.test(uid)
  const consentPath = validUid ? safeReturnPath(`/oauth/consent?interaction_uid=${encodeURIComponent(uid)}`) : '/'

  const [step, setStep] = useState<ConsentStep>('loading')
  const [view, setView] = useState<ConsentInteractionView | null>(null)
  const [tenantId, setTenantId] = useState('')
  const [error, setError] = useState<UserError | null>(null)
  const [reload, setReload] = useState(0)
  // As before, this screen has no buttons of Google or GitHub in the confirmation
  const { requestReauth, promptProps } = useReauth(undefined, { providerRedirect: false })
  const { requestSudo } = useSudo()
  const settled = useRef(false)
  const deciding = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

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
        setTenantId(data.eligible_tenants.length === 1 ? data.eligible_tenants[0].id : '')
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

  // MFA through the auth bridge (ALY-228.2): with a second factor a signed-in user starts a step-up (sudo-start,
  // bearer) and continues on /mfa/verify with that sudo ticket. Without one the set-up continues on /mfa/setup, and
  // never through sudo-start, which the API refuses after a sign-in without a second factor; the API asks for a fresh
  // confirmation first when the sign-in is not recent. No Supabase session or token is involved. A person with a passkey
  // confirms in the step-up dialog, which also takes the code, and the request loads again for the approval.
  const beginMfa = useCallback(async () => {
    try {
      const { enrolled, passkeys = 0, passkeyOnly } = await mfaService.getStatus()
      if (typeof enrolled !== 'boolean') throw new Error('Malformed second-factor status')
      if (passkeyOnly || (passkeys > 0 && canUsePasskeys())) {
        const confirmed = await requestSudo()
        if (!mounted.current) return
        if (confirmed) retry()
        else setStep('consent')
        return
      }
      const ticket = enrolled ? await mfaSudoStart() : await runWithReauthRetry(() => mfaSetupSession(), requestReauth)
      if (!mounted.current) return
      setMfaTicket(ticket, enrolled ? 'sudo' : 'setup')
      const mfaPath = enrolled ? '/mfa/verify' : '/mfa/setup'
      navigate(`${mfaPath}?redirect=${encodeURIComponent(consentPath)}`)
    } catch (cause) {
      if (!mounted.current) return
      setError(consentError(cause, 'Two-factor authentication could not start. Try again.'))
      setStep('consent')
    }
  }, [consentPath, navigate, requestReauth, requestSudo, retry])

  const decide = useCallback(
    async (decision: 'approve' | 'deny') => {
      if (!view || pending || settled.current || deciding.current || (decision === 'approve' && !tenantId)) return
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
    [beginMfa, pending, tenantId, uid, view],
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
    canApprove: view !== null && tenantId !== '' && !pending,
    retry,
    consentPath,
    promptProps,
    decide,
    switchAccount,
  }
}
