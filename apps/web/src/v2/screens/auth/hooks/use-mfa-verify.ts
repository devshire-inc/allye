import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { getAuthBridgeCode, mfaComplete, mfaSudoVerify, mfaVerify } from '@/lib/api/auth-bridge'
import { LOGIN_NOTICES } from '@/lib/link-token'
import { clearMfaTicket, getMfaTicket, holdsMfaTicket } from '@/lib/mfa-ticket-store'

import { ACCEPT_INVITE_PATH, holdJoinPass, inviteLinkTokenFor, signInPathFor } from '../lib/pending-invite-store'
import { safeReturnPath } from '../lib/safe-return-path'
import { mfaUserError, SIGN_IN_AGAIN } from './use-mfa-setup'

// v2 MFA verify (ALY-77.3, ALY-228.2, BR-02, D-02): verify -> complete with ONE in-memory ticket; every
// navigation goes through safeReturnPath. A login that needs enrollment holds a `setup` ticket and is
// handed to /mfa/setup with the same ticket (kept in the store). A `sudo` ticket (consent step-up) finishes with
// sudo-verify instead of complete. A wrong code keeps the ticket; MFA_TICKET_INVALID goes back to login. When the
// session cannot start after that, the ticket is used up: the page offers only the way back to a new sign-in (ALY-331).
// A person who comes from an invite goes back to a sign-in that still returns to it, and one without an open
// organization gets a pass for the accept page instead of a session (ALY-332).

const CODE_LENGTH = 6

export type MfaVerifyStatus = 'loading' | 'ready' | 'error'

export interface MfaVerify {
  status: MfaVerifyStatus
  code: string
  setCode: (code: string) => void
  verify: (value?: string) => Promise<void>
  pending: boolean
  error: UserError | null
  backTarget: string
}

export function useMfaVerify({ redirect }: { redirect: string | null }): MfaVerify {
  const navigate = useNavigate()
  const { loginWithSocialTokens } = useAuth()
  const target = safeReturnPath(redirect)
  const fromInvite = target === ACCEPT_INVITE_PATH
  const safeBack = target.startsWith('/oauth/consent?') ? target : signInPathFor(target)

  const [status, setStatus] = useState<MfaVerifyStatus>('loading')
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<UserError | null>(null)

  const ticket = useRef<{ value: string; purpose: 'login_mfa' | 'sudo' } | null>(null)
  const codeAccepted = useRef(false)
  const started = useRef(false)
  const verifying = useRef(false)

  const sessionExpired = useCallback(() => {
    clearMfaTicket()
    ticket.current = null
    if (fromInvite) {
      setError({ title: LOGIN_NOTICES.mfaSessionExpired, isUnexpected: false })
      setStatus('error')
      return
    }
    navigate(safeBack, { replace: true, state: { notice: LOGIN_NOTICES.mfaSessionExpired } })
  }, [fromInvite, navigate, safeBack])

  useEffect(() => {
    if (started.current) return
    started.current = true
    const held = getMfaTicket()
    if (!held) {
      navigate(safeBack)
    } else if (held.purpose === 'setup') {
      // No verified factor yet: the same ticket continues on the setup page.
      navigate(target !== '/' ? `/mfa/setup?redirect=${encodeURIComponent(target)}` : '/mfa/setup')
    } else {
      ticket.current = { value: held.ticket, purpose: held.purpose }
      setStatus('ready')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once; redirect is fixed per mount
  }, [])

  const verify = useCallback(
    async (value?: string) => {
      const submitted = value ?? code
      const current = ticket.current
      if (submitted.length !== CODE_LENGTH || verifying.current || !current) return
      verifying.current = true
      setPending(true)
      setError(null)
      try {
        // A code the API accepted is not sent again when only the final step failed (a retry would burn an attempt).
        if (!codeAccepted.current) {
          await mfaVerify(current.value, submitted)
          codeAccepted.current = true
        }
        const inviteLinkToken = current.purpose === 'sudo' ? null : inviteLinkTokenFor(target)
        const result =
          current.purpose === 'sudo'
            ? await mfaSudoVerify(current.value)
            : await (inviteLinkToken ? mfaComplete(current.value, inviteLinkToken) : mfaComplete(current.value))
        // A newer sign-in was accepted while this answer was on its way: it must not replace that session (ALY-316)
        if (!holdsMfaTicket(current.value)) return
        clearMfaTicket()
        ticket.current = null
        if (inviteLinkToken && result.joinPass) {
          holdJoinPass(inviteLinkToken, result.joinPass)
          navigate(target)
          return
        }
        await loginWithSocialTokens(result.accessToken, result.refreshToken, target)
        toast.success('Signed in successfully')
        navigate(target)
      } catch (cause) {
        if (getAuthBridgeCode(cause) === 'MFA_TICKET_INVALID') {
          sessionExpired()
        } else {
          const usedUp = ticket.current === null
          setError(mfaUserError(cause, usedUp ? SIGN_IN_AGAIN : 'Invalid code. Please try again.'))
          if (usedUp) setStatus('error')
          setCode('')
        }
      } finally {
        verifying.current = false
        setPending(false)
      }
    },
    [code, loginWithSocialTokens, navigate, sessionExpired, target],
  )

  return { status, code, setCode, verify, pending, error, backTarget: safeBack }
}
