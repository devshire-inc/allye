import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'

import { useAuth } from '@/contexts/auth.context'
import { acceptTerms } from '@/lib/api/legal'

import {
  readTermsError,
  TERMS_NOT_ACCEPTED_MESSAGE,
  TERMS_SAVE_FAILED_MESSAGE,
  TERMS_STALE_MESSAGE,
} from '../lib/terms-error'
import { postTermsReturnPath } from '../lib/safe-return-path'
import type { UseLegalVersions } from './use-legal-versions'

// Accept-terms submit logic (ALY-244.3, AC-05, AC-07, BR-03). Local state only. The consent is tied to the
// versions shown (the GET result); the accept response is never used to decide anything: the profile is
// refreshed from the network and the route guard decides from it.

// The refresher is `useAuth().refreshProfile`: it resolves only once the profile was really re-read from the
// network (awaiting a fetch already in flight) and REJECTS when that fails; this hook navigates only after it
// resolved, and a rejection shows the save-failed message.

export interface UseAcceptTerms {
  checked: boolean
  setChecked: (checked: boolean) => void
  error: string | null
  submitting: boolean
  canSubmit: boolean
  submit: () => Promise<void>
  signOut: () => void
}

export function useAcceptTerms({ versions, status, refetch }: UseLegalVersions): UseAcceptTerms {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const auth = useAuth()
  const [ackedFor, setAckedFor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  const signedOut = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const versionsKey = versions ? `${versions.terms}|${versions.privacy}` : null
  const checked = versionsKey !== null && ackedFor === versionsKey
  const canSubmit = checked && status === 'ready' && versions !== null && !submitting

  const setChecked = useCallback(
    (next: boolean) => {
      setError(null)
      setAckedFor(next ? versionsKey : null)
    },
    [versionsKey],
  )

  const submit = useCallback(async () => {
    if (inFlight.current || !checked || status !== 'ready' || !versions) return
    inFlight.current = true
    setSubmitting(true)
    setError(null)
    try {
      await acceptTerms(versions)
      // Unmounted or signed out while the accept was pending: no refresh, no navigation after each await.
      if (!mounted.current || signedOut.current) return
      await auth.refreshProfile()
      if (!mounted.current || signedOut.current) return
      const returnPath = postTermsReturnPath(params.get('redirect'))
      navigate(returnPath, { replace: true })
    } catch (err) {
      if (!mounted.current || signedOut.current) return
      const terms = readTermsError(err)
      if (terms) {
        setAckedFor(null)
        setError(terms.kind === 'stale' ? TERMS_STALE_MESSAGE : TERMS_NOT_ACCEPTED_MESSAGE)
        if (terms.kind === 'stale') void refetch()
      } else {
        setError(TERMS_SAVE_FAILED_MESSAGE)
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setSubmitting(false)
    }
  }, [auth, checked, navigate, params, refetch, status, versions])

  const signOut = useCallback(() => {
    signedOut.current = true
    auth.logout('/login')
  }, [auth])

  return { checked, setChecked, error, submitting, canSubmit, submit, signOut }
}
