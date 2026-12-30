import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'

import { inspectAccessLink, redeemAccess, startOAuthWithLink, type AccessLinkInfo } from '@/lib/api/access'
import { accessErrorMessage, readAccessError, type AccessErrorCode } from '@/lib/api/access-errors'
import type { OAuthProvider } from '@/lib/api/auth-bridge'
import { LOGIN_NOTICES } from '@/lib/link-token'
import { createPkcePair, storeVerifier, takeReturnPath, takeVerifier, WEB_CALLBACK_PATH } from '@/lib/oauth-pkce'

// Create-account flow (ALY-248.2, BR-09, D-107): the access token is read once from the URL fragment
// (#token=...), removed from the address bar before any request is sent, kept in memory only, never logged.

export type CreateAccountStatus = 'inspecting' | 'ready' | 'link-error' | 'done'

/** `expired` offers a new link, `signin` a Login link, `retry` a second attempt, `invalid` nothing. */
export type LinkErrorKind = 'expired' | 'signin' | 'retry' | 'invalid'

export interface LinkError {
  kind: LinkErrorKind
  message: string
}

export type SubmitOutcome = 'done' | 'terms' | 'error' | 'skipped'

export interface CreateAccount {
  status: CreateAccountStatus
  info: AccessLinkInfo | null
  linkError: LinkError | null
  pending: boolean
  /** Inline message of a failed submit that keeps the form (generic or non-terms codes). */
  submitError: string | null
  /** Inline message under the checkbox (stale or not accepted). */
  termsError: string | null
  submit: (name: string, password: string) => Promise<SubmitOutcome>
  retry: () => void
  /** Social continuation (ALY-248.3, AC-06): starts the provider flow bound to this access link. */
  startSocial: (provider: OAuthProvider) => Promise<void>
  socialPending: boolean
  socialError: string | null
}

export const INVALID_LINK_MESSAGE = 'This link is not valid. Open the link from your access email.'
export const INSPECT_FAILED_MESSAGE = 'We could not check this link. Try again.'
export const SUBMIT_FAILED_MESSAGE = 'We could not create your account. Try again.'
export const SOCIAL_FAILED_MESSAGE = 'We could not start that sign-in. Try again.'

/** The provider URL to open: https only (plain http only for a loopback host in a DEV build), else null. */
function providerUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    const loopback = import.meta.env.DEV && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback) ? url.toString() : null
  } catch {
    return null
  }
}

const TOKEN_KEY = 'token'

function readFragmentToken(): string | null {
  const value = new URLSearchParams(window.location.hash.replace(/^#/, '')).get(TOKEN_KEY)
  return value && value.length > 0 ? value : null
}

function dropFragment(): void {
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
}

function linkErrorFor(code: AccessErrorCode, afterSubmit: boolean): LinkError {
  const message = accessErrorMessage(code, { afterSubmit })
  if (code === 'LINK_EXPIRED') return { kind: 'expired', message }
  if (code === 'LINK_USED' || code === 'ACCESS_ALREADY_REDEEMED') return { kind: 'signin', message }
  return { kind: 'invalid', message }
}

export function useCreateAccount(): CreateAccount {
  const navigate = useNavigate()
  const token = useRef<string | null>(null)
  const started = useRef(false)
  const inFlight = useRef(false)
  const [status, setStatus] = useState<CreateAccountStatus>('inspecting')
  const [info, setInfo] = useState<AccessLinkInfo | null>(null)
  const [linkError, setLinkError] = useState<LinkError | null>(null)
  const [pending, setPending] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [termsError, setTermsError] = useState<string | null>(null)
  const [socialPending, setSocialPending] = useState(false)
  const [socialError, setSocialError] = useState<string | null>(null)
  const socialInFlight = useRef(false)

  const inspect = useCallback(async (linkToken: string) => {
    setStatus('inspecting')
    setLinkError(null)
    try {
      const result = await inspectAccessLink(linkToken)
      setInfo(result)
      setStatus('ready')
    } catch (caught) {
      const failure = readAccessError(caught)
      setLinkError(failure ? linkErrorFor(failure.code, false) : { kind: 'retry', message: INSPECT_FAILED_MESSAGE })
      setStatus('link-error')
    }
  }, [])

  useEffect(() => {
    if (started.current) return
    started.current = true
    token.current = readFragmentToken()
    dropFragment()
    if (!token.current) {
      setLinkError({ kind: 'invalid', message: INVALID_LINK_MESSAGE })
      setStatus('link-error')
      return
    }
    void inspect(token.current)
  }, [inspect])

  const retry = useCallback(() => {
    if (token.current) void inspect(token.current)
  }, [inspect])

  const submit = useCallback(
    async (name: string, password: string): Promise<SubmitOutcome> => {
      if (!token.current || !info || inFlight.current) return 'skipped'
      inFlight.current = true
      setPending(true)
      setSubmitError(null)
      setTermsError(null)
      try {
        const created = await redeemAccess({
          linkToken: token.current,
          name,
          password,
          acceptedTerms: true,
          termsVersion: info.termsVersion,
          privacyVersion: info.privacyVersion,
        })
        setStatus('done')
        navigate('/login', { state: { email: created?.email ?? info.email, notice: LOGIN_NOTICES.accountCreated } })
        return 'done'
      } catch (caught) {
        inFlight.current = false
        const failure = readAccessError(caught)
        if (!failure) {
          setSubmitError(SUBMIT_FAILED_MESSAGE)
          return 'error'
        }
        if (failure.code === 'TERMS_VERSION_STALE') {
          setTermsError(accessErrorMessage(failure.code))
          if (failure.termsVersion && failure.privacyVersion) {
            setInfo({ ...info, termsVersion: failure.termsVersion, privacyVersion: failure.privacyVersion })
          }
          return 'terms'
        }
        if (failure.code === 'TERMS_NOT_ACCEPTED') {
          setTermsError(accessErrorMessage(failure.code))
          return 'terms'
        }
        if (failure.code === 'LINK_EXPIRED' || failure.code === 'LINK_USED' || failure.code === 'ACCESS_ALREADY_REDEEMED') {
          setLinkError(linkErrorFor(failure.code, true))
          setStatus('link-error')
          return 'error'
        }
        setSubmitError(accessErrorMessage(failure.code))
        return 'error'
      } finally {
        setPending(false)
      }
    },
    [info, navigate],
  )

  const startSocial = useCallback(async (provider: OAuthProvider): Promise<void> => {
    if (!token.current || socialInFlight.current) return
    socialInFlight.current = true
    setSocialPending(true)
    setSocialError(null)
    try {
      // Same verifier and return-path storage as prepareWebSocialLogin; only the start request differs.
      const { codeVerifier, codeChallenge } = await createPkcePair()
      storeVerifier(codeVerifier, '/')
      const started = await startOAuthWithLink(provider, token.current, {
        code_challenge: codeChallenge,
        target: 'web',
        redirect: WEB_CALLBACK_PATH,
      })
      const safeAuthorizationUrl = providerUrl(started?.authorizationUrl)
      if (!safeAuthorizationUrl) throw new Error('Invalid provider URL')
      window.location.assign(safeAuthorizationUrl)
    } catch (caught) {
      takeVerifier()
      takeReturnPath()
      const failure = readAccessError(caught)
      setSocialError(failure ? accessErrorMessage(failure.code) : SOCIAL_FAILED_MESSAGE)
      socialInFlight.current = false
      setSocialPending(false)
    }
  }, [])

  return { status, info, linkError, pending, submitError, termsError, submit, retry, startSocial, socialPending, socialError }
}
