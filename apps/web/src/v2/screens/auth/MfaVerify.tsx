import { Link, useSearchParams } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { CodeInput } from '@v2/patterns/code-input'
import { Button, ErrorState } from '@v2/ui'

import { AuthScreen, useFrameGuard } from './AuthScreen'
import { useMfaVerify } from './hooks/use-mfa-verify'

// v2 MFA verify (ALY-77.7, AC-06, AC-13). Copy and requests as v1 MfaVerify plus the prototype subtitle
// and lost-device line. `redirect` goes only to the hook (safeReturnPath). Deviations (record): the
// prototype's shake-on-error (`shake` keyframes, .38s steps(5)) has no motion token (motion.css) and is
// dropped; the demo footer line is not rendered.

const SPINNER = 12 as const
const CODE_LENGTH = 6

function VerifyBody() {
  const [searchParams] = useSearchParams()
  const flow = useMfaVerify({ redirect: searchParams.get('redirect') })
  const safeBack = flow.backTarget
  const consent = safeBack.startsWith('/oauth/consent')

  if (flow.status === 'loading') {
    return (
      <AuthScreen title="Two-factor authentication">
        <div role="status" className="flex items-center gap-ay-12 text-ay-base text-ay-m">
          <span className="text-ay-a">
            <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" />
          </span>
          Loading...
        </div>
      </AuthScreen>
    )
  }

  if (flow.status === 'error') {
    return (
      <AuthScreen title="Two-factor authentication">
        <div className="flex flex-col gap-ay-16">
          {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
          <Button asChild variant="ghost" className="self-center">
            <Link to={safeBack}>{consent ? 'Back to authorization' : 'Back to login'}</Link>
          </Button>
        </div>
      </AuthScreen>
    )
  }

  return (
    <AuthScreen title="Two-factor authentication" subtitle="Enter the code from your authenticator app">
      <div className="flex flex-col gap-ay-16">
        <CodeInput
          id="mfa-verify-code"
          value={flow.code}
          onChange={flow.setCode}
          onComplete={(value) => void flow.verify(value)}
          disabled={flow.pending}
          label="6-digit code"
        />
        {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
        <Button
          loading={flow.pending}
          disabled={flow.code.length !== CODE_LENGTH || flow.pending}
          leadingIcon={flow.pending ? <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" /> : undefined}
          onClick={() => void flow.verify()}
        >
          {flow.pending ? 'Verifying...' : 'Verify'}
        </Button>
        <p className="m-ay-0 text-center text-ay-md text-ay-m">
          Lost your device? Contact your administrator to reset MFA.
        </p>
      </div>
    </AuthScreen>
  )
}

export default function MfaVerify() {
  const framed = useFrameGuard()
  // Framed: only the neutral notice; the hook (factor lookup, storage reads) never mounts.
  if (framed) return <AuthScreen title="Two-factor authentication" />
  return <VerifyBody />
}
