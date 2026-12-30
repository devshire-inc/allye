import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toUserError, type UserError } from '@v2/ui'

import { getAuthBridgeCode, redeemLink } from '@/lib/api/auth-bridge'
import { LOGIN_NOTICES, useLinkCredential, type LoginNotice } from '@/lib/link-token'

// v2 email verification (ALY-77.2, ALY-228): the token is read and stripped from the URL on load and
// redeemed only when the user clicks Confirm (BR-07, mail scanners cannot consume the link). The response
// carries no session: success sends the user to /login with a notice (BR-02).

export type VerifyEmailStatus = 'loading' | 'confirm' | 'verifying' | 'success' | 'error' | 'expired'

export interface VerifyEmail {
  status: VerifyEmailStatus
  error: UserError | null
  confirm: () => Promise<void>
}


export function useVerifyEmail(): VerifyEmail {
  const navigate = useNavigate()
  const { ready, credential } = useLinkCredential()
  const [phase, setPhase] = useState<'idle' | 'verifying' | 'success' | 'error'>('idle')
  const [error, setError] = useState<UserError | null>(null)
  const inFlight = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  const confirm = useCallback(async () => {
    if (!credential || inFlight.current) return
    inFlight.current = true
    setPhase('verifying')
    setError(null)
    try {
      await redeemLink('verify-email', { linkToken: credential })
      setPhase('success')
      const state: LoginNotice = { notice: LOGIN_NOTICES.emailConfirmed }
      timer.current = setTimeout(() => navigate('/login', { state }), 2000)
    } catch (caught) {
      const userError = toUserError(caught, { operation: 'verify-email' })
      setError(userError)
      // A spent or invalid link is final; any other failure (network, 429, 5xx, mail) can be retried.
      const terminal = getAuthBridgeCode(caught)?.startsWith('LINK_')
      if (terminal) setPhase('error')
      else {
        setPhase('idle')
        inFlight.current = false
      }
    }
  }, [credential, navigate])

  const status: VerifyEmailStatus = !ready
    ? 'loading'
    : !credential
      ? 'expired'
      : phase === 'idle'
        ? 'confirm'
        : phase
  return { status, error, confirm }
}
