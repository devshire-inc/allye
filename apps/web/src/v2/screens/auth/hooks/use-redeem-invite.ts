import { useCallback, useRef, useState } from 'react'

import { redeemInviteCode } from '@/lib/api/access'
import { accessErrorMessage, readAccessError } from '@/lib/api/access-errors'

// Redeem-invite flow (ALY-248.5, AC-09, D-67). Failures are inline messages from the fixed copy, the
// server text is never rendered, and the double-submit lock is a ref so two clicks in one tick send one request.

export type RedeemFailure =
  | { field: 'code'; message: string }
  | { field: 'email'; message: string }
  | { field: 'form'; message: string }

export const REDEEM_FAILED_MESSAGE = 'We could not send your request. Try again.'

const CODE_PATTERN = /^[A-Za-z0-9-]{1,32}$/

/** The prefill for the code field: an untrusted `?code=` value accepted only in the strict shape. */
export function sanitizeInviteCode(raw: string | null): string {
  const value = (raw ?? '').trim()
  return CODE_PATTERN.test(value) ? value.toUpperCase() : ''
}

export interface RedeemInvite {
  pending: boolean
  done: boolean
  failure: RedeemFailure | null
  submit: (code: string, email: string) => Promise<void>
}

export function useRedeemInvite(): RedeemInvite {
  const [pending, setPending] = useState(false)
  const [done, setDone] = useState(false)
  const [failure, setFailure] = useState<RedeemFailure | null>(null)
  const lock = useRef(false)

  const submit = useCallback(async (code: string, email: string) => {
    if (lock.current) return
    lock.current = true
    setPending(true)
    setFailure(null)
    try {
      await redeemInviteCode({ code: code.trim().toUpperCase(), email: email.trim() })
      setDone(true)
    } catch (err) {
      const known = readAccessError(err)
      if (known?.code === 'INVITE_CODE_INVALID') setFailure({ field: 'code', message: accessErrorMessage(known.code) })
      else if (known?.code === 'EMAIL_INVALID') setFailure({ field: 'email', message: accessErrorMessage(known.code) })
      else if (known?.code === 'INVITE_IP_THROTTLED') setFailure({ field: 'form', message: accessErrorMessage(known.code) })
      else setFailure({ field: 'form', message: REDEEM_FAILED_MESSAGE })
    } finally {
      lock.current = false
      setPending(false)
    }
  }, [])

  return { pending, done, failure, submit }
}
