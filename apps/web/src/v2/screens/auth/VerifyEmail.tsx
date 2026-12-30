import { Link } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState } from '@v2/ui'

import { useNoReferrer } from '@/lib/link-token'
import { GENERIC_ERROR_TITLE } from '@/lib/projects/error-messages'

import { useVerifyEmail } from './hooks/use-verify-email'
import { AuthScreen, useFrameGuard } from './AuthScreen'
import { StateIcon } from './ResetPassword'

// v2 verify email (ALY-77.6, ALY-228, AC-05, AC-13). The token is stripped on load and redeemed only
// when the user clicks Confirm; no session is created, success goes to /login.
// Deviation (recorded): a failure shows the SERVER message when the API returns one; the fixed v1 text
// stays for unexpected errors and for a missing token (P-VERIFY-09).

const ICON = 24 as const
const SMALL = 12 as const
const VERIFY_FALLBACK = 'Invalid or expired verification token. Please try again or request a new verification email.'

function VerifyEmailFlow() {
  useNoReferrer()
  const { status, error, confirm } = useVerifyEmail()

  if (status === 'loading') return <AuthScreen title="Confirm your email" />

  if (status === 'confirm') {
    return (
      <AuthScreen title="Confirm your email" subtitle="Confirm your email address to finish setting up your account.">
        <div className="flex flex-col gap-ay-12">
          <StateIcon tone="ok" name="mail" />
          {error ? <ErrorState variant="inline" error={error} /> : null}
          <Button onClick={() => void confirm()}>Confirm email</Button>
        </div>
      </AuthScreen>
    )
  }

  if (status === 'verifying') {
    return (
      <AuthScreen title="Verifying your email" subtitle="Please wait while we verify your email address...">
        <div role="status" className="flex items-center gap-ay-8 text-ay-sm text-ay-m">
          <PixelIcon name="loader" size={ICON} className="motion-safe:animate-spin" />
        </div>
      </AuthScreen>
    )
  }

  if (status === 'success') {
    return (
      <AuthScreen
        title="Email verified!"
        subtitle="Your email has been verified successfully. Redirecting you to login..."
      >
        <div className="flex flex-col gap-ay-12">
          <StateIcon tone="ok" name="check" />
          <div className="flex items-center gap-ay-8 text-ay-sm text-ay-m">
            <PixelIcon name="loader" size={SMALL} className="motion-safe:animate-spin" />
            Redirecting...
          </div>
        </div>
      </AuthScreen>
    )
  }

  const specific = error && !error.isUnexpected && error.title !== GENERIC_ERROR_TITLE ? error : null
  return (
    <AuthScreen title="Verification failed" subtitle={specific ? undefined : VERIFY_FALLBACK}>
      <div className="flex flex-col gap-ay-12">
        <StateIcon tone="err" name="alert" />
        {specific ? <ErrorState variant="inline" error={specific} /> : null}
        <Button asChild variant="secondary">
          <Link to="/login">Back to Login</Link>
        </Button>
      </div>
    </AuthScreen>
  )
}

export default function VerifyEmail() {
  // No token read and no fetch while framed (P-VERIFY-11).
  const framed = useFrameGuard()
  if (framed) return <AuthScreen title="Verifying your email" />
  return <VerifyEmailFlow />
}
