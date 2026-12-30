import { useForm } from 'react-hook-form'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState } from '@v2/ui'

import { landingUrl } from '@/lib/landing-url'
import { QUEUED_MESSAGE } from '@/lib/api/access-errors'
import { readLoginNotice } from '@/lib/link-token'
import { takeReturnPath } from '@/lib/oauth-pkce'
import { SOCIAL_BLOCKED_STANDALONE_TEXT, useSocialSignInBlocked } from '@/lib/pwa/social-standalone'
import { EmailSchema } from '@/lib/schemas'

import { AuthField } from './AuthField'
import { AuthScreen } from './AuthScreen'
import { useLoginFlow } from './hooks/use-login-flow'
import { INVITE_SIGN_IN_PATH, signInPathFor } from './lib/pending-invite-store'
import { safeReturnPath } from './lib/safe-return-path'
import { readSocialIntent } from './lib/social-intent-store'
import { SocialTerms } from './SocialTerms'

// v2 login (ALY-77.4, AC-02, AC-13, BR-04, D-06). Same schema, copy and requests as v1 Login; the
// `redirect` query goes only to useLoginFlow, which routes it through safeReturnPath.

const loginSchema = z.object({
  email: z.string().email('Please enter a valid email address').pipe(EmailSchema),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[a-zA-Z]/, 'Password must contain at least one letter')
    .regex(/\d/, 'Password must contain at least one number'),
})

const SPINNER = 12 as const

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

type LoginFormData = z.infer<typeof loginSchema>

function GithubMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="size-ay-16 shrink-0">
      <path d="M12 0a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 0z" />
    </svg>
  )
}

function LoginForm() {
  const [searchParams] = useSearchParams()
  const flow = useLoginFlow({ redirect: searchParams.get('redirect') })
  const location = useLocation()
  const navigate = useNavigate()
  // Fixed constant list, empty at release (ALY-272 AC-22, D-12): hides only the social block, never the form.
  const socialBlocked = useSocialSignInBlocked()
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
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<LoginFormData>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: prefillEmail },
  })

  return (
    <div className="flex flex-col gap-ay-16">
      <form
        noValidate
        onSubmit={handleSubmit((data) => flow.submit(data.email, data.password))}
        className="flex flex-col gap-ay-16"
      >
        {notice ? (
          <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
            {notice}
          </p>
        ) : null}
        {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
        <AuthField
          id="email"
          type="email"
          label="Email"
          placeholder="you@example.com"
          autoComplete="email"
          autoFocus
          error={errors.email?.message}
          {...register('email')}
        />
        <AuthField
          id="password"
          type="password"
          label="Password"
          placeholder="••••••••"
          autoComplete="current-password"
          error={errors.password?.message}
          labelAction={
            <Link to="/forgot-password" className="text-ay-sm text-ay-a hover:underline">
              Forgot password?
            </Link>
          }
          {...register('password')}
        />
        {flow.unverifiedEmail ? (
          <div
            role="alert"
            className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-warn bg-ay-ws px-ay-14 py-ay-12 text-ay-md"
          >
            <strong>Email not verified</strong>
            <span className="text-ay-t2">Please verify your email before logging in.</span>
            <Button
              variant="secondary"
              size="sm"
              className="self-start"
              disabled={flow.resendCooldown > 0}
              onClick={() => void flow.resend()}
            >
              {flow.resendCooldown > 0 ? 'Email sent — check your inbox' : 'Resend verification email'}
            </Button>
          </div>
        ) : null}
        <Button
          type="submit"
          loading={flow.pending}
          leadingIcon={flow.pending ? <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" /> : undefined}
        >
          {flow.pending ? 'Signing in...' : 'Sign in'}
        </Button>
      </form>
      {socialBlocked ? (
        <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
          {SOCIAL_BLOCKED_STANDALONE_TEXT}
        </p>
      ) : (
        <>
          <div className="flex items-center gap-ay-12 font-mono text-ay-xs text-ay-m">
            <span aria-hidden="true" className="h-px flex-1 bg-ay-b" />
            or continue with
            <span aria-hidden="true" className="h-px flex-1 bg-ay-b" />
          </div>
          <div className="grid grid-cols-1 gap-ay-10 md:grid-cols-2">
            <Button
              variant="secondary"
              disabled={flow.pending}
              onClick={() => void flow.signInWithProvider('google')}
              leadingIcon={<span className="font-mono font-bold">G</span>}
            >
              Google
            </Button>
            <Button
              variant="secondary"
              disabled={flow.pending}
              onClick={() => void flow.signInWithProvider('github')}
              leadingIcon={<GithubMark />}
            >
              GitHub
            </Button>
          </div>
        </>
      )}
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
      <LoginForm />
    </AuthScreen>
  )
}
