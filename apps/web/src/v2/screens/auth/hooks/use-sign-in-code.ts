import { useCallback, useEffect, useRef, useState } from 'react'
import { toast, toUserError, type UserError } from '@v2/ui'

import { ASK_AGAIN_MS, askSignInCode, codeStepEmail, openSignInRequests, setCodeStep } from '@/lib/api/sign-in-code'

// Asking for a code by e-mail. A request within a minute of the last one would mail nothing and the API does not say so:
// the step then goes on with the open request.

export interface SignInCode {
  /** The address of the code step that was open when the page was reloaded. */
  reloadedEmail: string | null
  /** Opens the code step; asks for a code unless the last request is younger than a minute. False: no step to open. */
  open: (email: string) => Promise<boolean>
  /** True when a new code was asked for. */
  sendAgain: (email: string) => Promise<boolean>
  /** Leaves the code step. The requests stay with their address. */
  leave: () => void
  asking: boolean
  /** Seconds until "Send again". */
  wait: number
}

function secondsToWait(email: string | null): number {
  const last = email === null ? undefined : openSignInRequests(email)[0]
  if (!last) return 0
  const left = Math.ceil((last.askedAt + ASK_AGAIN_MS - Date.now()) / 1000)
  return Math.min(Math.max(left, 0), ASK_AGAIN_MS / 1000)
}

export function useSignInCode({ resume, onError }: { resume: boolean; onError: (error: UserError | null) => void }): SignInCode {
  const [reloadedEmail] = useState(() => (resume ? codeStepEmail() : null))
  const [email, setEmail] = useState(reloadedEmail)
  const [wait, setWait] = useState(() => secondsToWait(reloadedEmail))
  const [asking, setAsking] = useState(false)
  const busy = useRef(false)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const waiting = wait > 0
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setInterval(() => setWait(secondsToWait(email)), 1000)
    return () => clearInterval(timer)
  }, [email, waiting])

  const ask = useCallback(
    async (address: string): Promise<boolean> => {
      if (busy.current) return false
      busy.current = true
      setAsking(true)
      try {
        await askSignInCode(address, () => mounted.current)
        return mounted.current
      } catch (caught) {
        onError(toUserError(caught, { operation: 'ask-sign-in-code' }))
        return false
      } finally {
        busy.current = false
        setAsking(false)
      }
    },
    [onError],
  )

  const open = useCallback(
    async (address: string): Promise<boolean> => {
      onError(null)
      if (secondsToWait(address) === 0) await ask(address)
      // Also after a refused request: a code that came earlier still works
      if (!mounted.current || openSignInRequests(address).length === 0) return false
      setCodeStep(address)
      setEmail(address)
      setWait(secondsToWait(address))
      return true
    },
    [ask, onError],
  )

  const sendAgain = useCallback(
    async (address: string): Promise<boolean> => {
      onError(null)
      if (!(await ask(address))) return false
      setCodeStep(address)
      setWait(secondsToWait(address))
      toast.success('We sent another code. Check your inbox.')
      return true
    },
    [ask, onError],
  )

  const leave = useCallback(() => {
    setCodeStep(null)
    setEmail(null)
    setWait(0)
  }, [])

  return { reloadedEmail, open, sendAgain, leave, asking, wait }
}
