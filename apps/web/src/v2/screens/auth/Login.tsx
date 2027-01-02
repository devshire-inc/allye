import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { Button } from '@v2/ui'

import { landingUrl } from '@/lib/landing-url'
import { QUEUED_MESSAGE } from '@/lib/api/access-errors'
import { readLoginNotice } from '@/lib/link-token'
import { takeReturnPath } from '@/lib/oauth-pkce'

import { AuthScreen } from './AuthScreen'
import { useLoginFlow } from './hooks/use-login-flow'
import { INVITE_SIGN_IN_PATH, signInPathFor } from './lib/pending-invite-store'
import { safeReturnPath } from './lib/safe-return-path'
import { readSocialIntent } from './lib/social-intent-store'
import { SignInSteps } from './SignInSteps'
import { SocialTerms } from './SocialTerms'

// v2 login (ALY-77.4, AC-02, AC-13, BR-04, D-06): the notices around the shared sign-in steps. The `redirect` query goes
// only to useLoginFlow, which routes it through safeReturnPath.

// `reason` comes from the API callback redirect (ALY-251) or from a password change in the settings (ALY-311): only
// these codes are accepted and only fixed copy is shown.
type LoginReason = 'signup_closed' | 'sign_in_failed' | 'password_changed' | 'password_updated'
const PASSWORD_MESSAGES: Partial<Record<LoginReason, string>> = {
  password_changed: 'Your password was changed. Every device and AI tool connection was signed out. Sign in with your new password.',
  password_updated: 'Your password was changed. Sign in with your new password.',
}
const SIGN_IN_FAILED_MESSAGE = "We couldn't complete your sign-in. Please try again."

function readReason(search: string): LoginReason | null {
  const value = new URLSearchParams(search).get('reason')
  return value === 'signup_closed' || value === 'sign_in_failed' || value === 'password_changed' || value === 'password_updated' ? value : null
}

function withoutReason(search: string): string {
  const params = new URLSearchParams(search)
  params.delete('reason')
  const rest = params.toString()
  return rest ? `?${rest}` : ''
}

function LoginForm({ onSignupClosed }: { onSignupClosed: () => void }) {
  const [searchParams] = useSearchParams()
  const flow = useLoginFlow({ redirect: searchParams.get('redirect'), onSignupClosed })
  const location = useLocation()
  const navigate = useNavigate()
  // Success notice from a redeemed email link: only the fixed texts, shown once, then the router state is cleared.
  const [notice] = useState(() => readLoginNotice(location.state))
  // Email carried with the account-created notice (ALY-248.2): prefilled once, only when it is a plain string.
  const [prefillEmail] = useState(() => {
    const value = (location.state as { email?: unknown } | null)?.email
    return notice && typeof value === 'string' ? value.slice(0, 254) : ''
  })
  useEffect(() => {
    const safeSearch = location.search
    if (notice) navigate(`/login${safeSearch}`, { replace: true, state: null })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once for the state read on mount
  }, [])

  return (
    <div className="flex flex-col gap-ay-16">
      {notice ? (
        <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
          {notice}
        </p>
      ) : null}
      <SignInSteps flow={flow} prefillEmail={prefillEmail} />
    </div>
  )
}

export default function Login() {
  const location = useLocation()
  const navigate = useNavigate()
  // Router-state flags from the social continuation (ALY-248.3): fixed outcomes only, never data from the server.
  const [queued, setQueued] = useState(false)
  const [terms, setTerms] = useState(false)
  // Read once on mount, then removed from the URL (replace) keeping the other params such as `redirect`.
  const [reason, setReason] = useState<LoginReason | null>(() => readReason(location.search))
  const closeSignUps = useCallback(() => setReason('signup_closed'), [])
  // A social sign-in that failed at the API comes back here and not to /auth/callback: its return path still waits in the
  // tab, and only an invite is taken up again (ALY-332 AC-15). Read once, also when StrictMode runs the effect twice.
  const fromInvite = useRef<boolean | null>(null)
  useEffect(() => {
    if (fromInvite.current === null) {
      const socialFailed = reason === 'sign_in_failed' || reason === 'signup_closed'
      fromInvite.current = socialFailed && signInPathFor(safeReturnPath(takeReturnPath())) === INVITE_SIGN_IN_PATH
    }
    if (fromInvite.current) {
      navigate('/login?redirect=/accept-invite', { replace: true })
    } else if (new URLSearchParams(location.search).has('reason')) {
      const safeSearch = withoutReason(location.search)
      navigate(`/login${safeSearch}`, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once for the query read on mount
  }, [])
  useEffect(() => {
    const state = location.state as { queued?: unknown; socialTerms?: unknown } | null
    if (state?.queued === true) {
      setTerms(false)
      setQueued(true)
      const safeSearch = location.search
      navigate(`/login${safeSearch}`, { replace: true, state: null })
    } else if (state?.socialTerms === true && readSocialIntent() !== null) {
      setQueued(false)
      setTerms(true)
    }
  }, [location.search, location.state, navigate])

  if (terms) {
    return (
      <AuthScreen title="Almost there" subtitle="Confirm your name and accept the terms to finish signing in.">
        <SocialTerms onExit={() => setTerms(false)} />
      </AuthScreen>
    )
  }

  if (reason === 'signup_closed') {
    return (
      <AuthScreen title="Sign-ups are closed" subtitle="Allye is in a gated alpha, so new accounts need an invitation">
        <div className="flex flex-col gap-ay-16">
          <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
            If you're already on the waitlist, hang tight — we'll email you when it's your turn. Not on the list yet?
          </p>
          <Button asChild>
            <a href={landingUrl('/')} target="_blank" rel="noopener noreferrer">
              Join the waitlist
            </a>
          </Button>
          <button
            type="button"
            className="self-center text-ay-sm text-ay-a hover:underline"
            onClick={() => setReason(null)}
          >
            Back to sign in
          </button>
        </div>
      </AuthScreen>
    )
  }

  return (
    <AuthScreen
      title="Sign in to your account"
      subtitle="Enter your credentials to access your workspace"
      footer={
        <p className="m-ay-0">
          Don't have an account?{' '}
          <a href={landingUrl('/')} target="_blank" rel="noopener noreferrer" className="text-ay-a hover:underline">
            Join the waitlist
          </a>
        </p>
      }
    >
      {queued ? (
        <p role="status" className="m-ay-0 mb-ay-16 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
          {QUEUED_MESSAGE}
        </p>
      ) : null}
      {reason && PASSWORD_MESSAGES[reason] ? (
        <p role="status" className="m-ay-0 mb-ay-16 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
          {PASSWORD_MESSAGES[reason]}
        </p>
      ) : null}
      {reason === 'sign_in_failed' ? (
        <div
          role="alert"
          className="mb-ay-16 rounded-ay-12 border border-ay-warn bg-ay-ws px-ay-14 py-ay-12 text-ay-md"
        >
          {SIGN_IN_FAILED_MESSAGE}
        </div>
      ) : null}
      <LoginForm onSignupClosed={closeSignUps} />
    </AuthScreen>
  )
}
