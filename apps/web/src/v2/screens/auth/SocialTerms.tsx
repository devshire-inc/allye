import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState, toUserError, type UserError } from '@v2/ui'
import { isAxiosError } from 'axios'

import { useAuth } from '@/contexts/auth.context'
import { completeSocial } from '@/lib/api/access'
import { accessErrorMessage, readAccessError } from '@/lib/api/access-errors'
import { oauthExchange } from '@/lib/api/auth-bridge'
import { completeOAuthLogin } from '@/lib/oauth-pkce'
import { sessionNumber } from '@/lib/session-takeover'

import { AuthField } from './AuthField'
import { safeReturnPath } from './lib/safe-return-path'
import { clearSocialIntent, readSocialIntent, updateSocialVersions, type SocialIntent } from './lib/social-intent-store'
import { TermsCheckbox } from './TermsCheckbox'

// Terms step of a gated social sign-in (ALY-248.3, AC-07, BR-05, D-66). The intent, versions and verifier come
// from the tab-only social-intent store (never a URL). The checkbox starts unticked; a stale-version answer
// refreshes the versions, unticks it and keeps the intent. Failures are inline, never a transient notification.

const SMALL = 12 as const
const NAME_MAX = 100
const TERMS_ID = 'social-terms'
const GENERIC_FAILURE = 'We could not finish signing you in. Try again.'

function inline(message: string): UserError {
  return { title: message, isUnexpected: false }
}

export function SocialTerms({ onExit }: { onExit: () => void }) {
  const navigate = useNavigate()
  const { loginWithSocialTokens } = useAuth()
  const [stored] = useState<SocialIntent | null>(() => readSocialIntent())
  const current = useRef<SocialIntent | null>(stored)
  const inFlight = useRef(false)
  const [name, setName] = useState(stored?.name ?? '')
  const [accepted, setAccepted] = useState(false)
  const [pending, setPending] = useState(false)
  const [termsError, setTermsError] = useState<string | null>(null)
  const [failure, setFailure] = useState<UserError | null>(null)
  const [dead, setDead] = useState(stored === null)
  const errorRef = useRef<HTMLDivElement>(null)
  // AC-13: after a failed submit focus moves to the first error (the box, or the inline error container).
  const [focusRequest, setFocusRequest] = useState<{ target: 'terms' | 'error'; n: number } | null>(null)
  const requestFocus = (target: 'terms' | 'error') => setFocusRequest((previous) => ({ target, n: (previous?.n ?? 0) + 1 }))

  useEffect(() => {
    if (!focusRequest) return
    if (focusRequest.target === 'terms') document.getElementById(TERMS_ID)?.focus()
    else errorRef.current?.focus()
  }, [focusRequest])

  const trimmed = name.trim()
  const nameValid = trimmed.length >= 1 && trimmed.length <= NAME_MAX
  const canSubmit = accepted && nameValid && !pending && !dead

  const exit = () => {
    clearSocialIntent()
    onExit()
  }

  const submit = async () => {
    const intent = current.current
    if (!intent || !canSubmit || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setFailure(null)
    setTermsError(null)
    try {
      const result = await completeSocial({
        intent: intent.intent,
        acceptedTerms: true,
        termsVersion: intent.termsVersion,
        privacyVersion: intent.privacyVersion,
        name: trimmed,
      })
      if ('outcome' in result) {
        clearSocialIntent()
        onExit()
        navigate('/login', { replace: true, state: { queued: true } })
        return
      }
      // The intent is spent: from here the entry only serves this exchange, so it is removed first.
      clearSocialIntent()
      try {
        const session = sessionNumber()
        const payload = await oauthExchange({ code: result.code, codeVerifier: intent.codeVerifier })
        const safeTarget = safeReturnPath(intent.returnPath)
        const mfaPath = await completeOAuthLogin(payload, session, safeTarget, loginWithSocialTokens)
        if (mfaPath) {
          navigate(safeTarget === '/' ? mfaPath : `${mfaPath}?redirect=${encodeURIComponent(safeTarget)}`, { replace: true })
        } else {
          navigate(safeTarget, { replace: true })
        }
      } catch (caught) {
        const safe = isAxiosError(caught) ? caught : new Error('Social sign-in failed')
        setFailure(toUserError(safe, { operation: 'social-login' }))
        setDead(true)
        requestFocus('error')
      }
    } catch (caught) {
      inFlight.current = false
      const access = readAccessError(caught)
      if (access?.code === 'TERMS_VERSION_STALE') {
        const termsVersion = access.termsVersion ?? intent.termsVersion
        const privacyVersion = access.privacyVersion ?? intent.privacyVersion
        const next = { ...intent, termsVersion, privacyVersion }
        current.current = next
        updateSocialVersions(termsVersion, privacyVersion)
        setAccepted(false)
        setTermsError(accessErrorMessage(access.code))
        requestFocus('terms')
      } else if (access?.code === 'TERMS_NOT_ACCEPTED') {
        setAccepted(false)
        setTermsError(accessErrorMessage(access.code))
        requestFocus('terms')
      } else if (access?.code === 'INTENT_EXPIRED' || access?.code === 'ACCESS_EMAIL_MISMATCH') {
        clearSocialIntent()
        setFailure(inline(accessErrorMessage(access.code)))
        setDead(true)
        requestFocus('error')
      } else {
        setFailure(inline(access ? accessErrorMessage(access.code) : GENERIC_FAILURE))
        requestFocus('error')
      }
    } finally {
      setPending(false)
    }
  }

  if (dead) {
    return (
      <div className="flex flex-col gap-ay-16">
        <div ref={errorRef} tabIndex={-1} className="outline-none">
          <ErrorState variant="inline" error={failure ?? inline(accessErrorMessage('INTENT_EXPIRED'))} />
        </div>
        <Button onClick={exit}>Back to sign in</Button>
      </div>
    )
  }

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      className="flex flex-col gap-ay-16"
    >
      {failure ? (
        <div ref={errorRef} tabIndex={-1} className="outline-none">
          <ErrorState variant="inline" error={failure} />
        </div>
      ) : null}
      <AuthField id="email" type="email" label="Email" autoComplete="email" readOnly value={stored?.email ?? ''} />
      <AuthField
        id="name"
        label="Name"
        placeholder="Your name"
        autoComplete="name"
        maxLength={NAME_MAX}
        value={name}
        disabled={pending}
        error={name.length > 0 && !nameValid ? 'Enter your name' : undefined}
        onChange={(event) => setName(event.target.value)}
      />
      <TermsCheckbox id={TERMS_ID} checked={accepted} onCheckedChange={setAccepted} disabled={pending} error={termsError} />
      <Button
        type="submit"
        disabled={!canSubmit}
        loading={pending}
        leadingIcon={pending ? <PixelIcon name="loader" size={SMALL} className="motion-safe:animate-spin" /> : undefined}
      >
        {pending ? 'Continuing...' : 'Continue'}
      </Button>
      <Button variant="secondary" type="button" disabled={pending} onClick={exit}>
        Cancel
      </Button>
    </form>
  )
}
