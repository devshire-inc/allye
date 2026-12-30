import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast, toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import { LOGIN_NOTICES } from '@/lib/link-token'
import { endReplacedSession } from '@/lib/replaced-session'
import { getAuthBridgeCode, mfaComplete, mfaEnroll, mfaVerifyEnrollment } from '@/lib/api/auth-bridge'
import { clearMfaTicket, getMfaTicket, holdsMfaTicket } from '@/lib/mfa-ticket-store'

import { ACCEPT_INVITE_PATH, signInPathFor } from '../lib/pending-invite-store'
import { safeReturnPath } from '../lib/safe-return-path'

// v2 MFA setup (ALY-77.3, ALY-228.2, BR-02, D-02). The whole flow runs through the API with ONE in-memory
// ticket (lib/mfa-ticket-store): enroll -> verify-enrollment -> complete. A wrong code keeps the ticket; the
// API invalidates it after 5 wrong codes (MFA_TICKET_INVALID -> back to login). The TOTP secret and QR uri live
// only in this hook's state: never in a query key, the URL, storage or a log, dropped on unmount. When the
// session cannot start after `complete`, the ticket is used up: only the way back to a new sign-in is left (ALY-331).
// A person who comes from an invite reads here that the ticket expired, and goes back to a sign-in that keeps it (ALY-332).

const CODE_LENGTH = 6
const GENERIC_TITLE = 'Something went wrong.'
const INVALID_CODE = 'Invalid code. Please try again.'
export const SIGN_IN_AGAIN = 'We could not finish signing you in. Sign in again.'

/**
 * Maps a thrown value to what the page shows: the coded API message when there is one, the v1 fallback
 * otherwise (v1 showed `error.message || fallback`).
 */
export function mfaUserError(cause: unknown, fallback: string): UserError | null {
  const mapped = toUserError(cause, { operation: 'mfa' })
  if (!mapped) return null
  if (mapped.isUnexpected || mapped.title === GENERIC_TITLE) {
    return { title: fallback, code: mapped.code, status: mapped.status, isUnexpected: mapped.isUnexpected }
  }
  return mapped
}

export type MfaSetupStatus = 'loading' | 'scan' | 'verify' | 'error'

export interface MfaSetup {
  status: MfaSetupStatus
  qrUri: string | null
  secret: string | null
  code: string
  setCode: (code: string) => void
  /** From scan to the code step (v1 "I've scanned the QR code"). */
  showVerify: () => void
  /** From the code step back to the QR (clears the code and the error, v1 "Back to QR code"). */
  backToScan: () => void
  verify: (value?: string) => Promise<void>
  pending: boolean
  error: UserError | null
  /** Where "Back" goes: the consent path when the redirect is one, else /login. */
  backTarget: string
}

export function useMfaSetup({ redirect }: { redirect: string | null }): MfaSetup {
  const navigate = useNavigate()
  const { loginWithSocialTokens } = useAuth()
  const target = safeReturnPath(redirect)
  const fromInvite = target === ACCEPT_INVITE_PATH
  const safeBack = target.startsWith('/oauth/consent?') ? target : signInPathFor(target)

  const [status, setStatus] = useState<MfaSetupStatus>('loading')
  const [qrUri, setQrUri] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<UserError | null>(null)

  const ticket = useRef<string | null>(null)
  const factorId = useRef<string | null>(null)
  const enrollmentVerified = useRef(false)
  const started = useRef(false)
  const mounted = useRef(false)
  const verifying = useRef(false)

  /** The ticket is dead (expired, locked out by attempts, other purpose): drop it and sign in again. */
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
    mounted.current = true
    if (!started.current) {
      started.current = true
      const held = getMfaTicket()
      if (!held || held.purpose !== 'setup') {
        navigate(safeBack)
      } else {
        ticket.current = held.ticket
        void (async () => {
          try {
            const enrolled = await mfaEnroll(held.ticket)
            if (!mounted.current) return
            factorId.current = enrolled.factorId
            setQrUri(enrolled.uri)
            setSecret(enrolled.secret)
            setStatus('scan')
          } catch (cause) {
            if (getAuthBridgeCode(cause) === 'MFA_TICKET_INVALID') return sessionExpired()
            if (!mounted.current) return
            setError(mfaUserError(cause, 'Failed to set up MFA'))
            setStatus('error')
          }
        })()
      }
    }
    return () => {
      mounted.current = false
      setQrUri(null)
      setSecret(null)
      factorId.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once; redirect is fixed per mount
  }, [])

  const verify = useCallback(
    async (value?: string) => {
      const submitted = value ?? code
      const current = ticket.current
      if (submitted.length !== CODE_LENGTH || verifying.current || !factorId.current || !current) return
      verifying.current = true
      setPending(true)
      setError(null)
      try {
        // A completed enrollment whose complete call failed is not verified again (the factor is verified now).
        if (!enrollmentVerified.current) {
          await mfaVerifyEnrollment(current, factorId.current, submitted)
          enrollmentVerified.current = true
        }
        const result = await mfaComplete(current)
        // A newer sign-in was accepted while this answer was on its way: it must not replace that session (ALY-316)
        if (!holdsMfaTicket(current)) return
        clearMfaTicket()
        ticket.current = null
        // turned on from the settings, this replaces a signed-in session: end that one (ALY-311)
        const previous = localStorage.getItem('refresh_token')
        await loginWithSocialTokens(result.accessToken, result.refreshToken, target)
        endReplacedSession(previous, result.refreshToken)
        toast.success('Two-factor authentication enabled!')
        navigate(target)
      } catch (cause) {
        if (getAuthBridgeCode(cause) === 'MFA_TICKET_INVALID') {
          sessionExpired()
        } else if (mounted.current) {
          const usedUp = ticket.current === null
          setError(mfaUserError(cause, usedUp ? SIGN_IN_AGAIN : INVALID_CODE))
          if (usedUp) setStatus('error')
          setCode('')
        }
      } finally {
        verifying.current = false
        if (mounted.current) setPending(false)
      }
    },
    [code, loginWithSocialTokens, navigate, sessionExpired, target],
  )

  const showVerify = useCallback(() => setStatus((current) => (current === 'scan' ? 'verify' : current)), [])
  const backToScan = useCallback(() => {
    setCode('')
    setError(null)
    setStatus((current) => (current === 'verify' ? 'scan' : current))
  }, [])

  return { status, qrUri, secret, code, setCode, showVerify, backToScan, verify, pending, error, backTarget: safeBack }
}
