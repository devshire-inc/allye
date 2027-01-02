import { Link, useSearchParams } from 'react-router-dom'
import { QRCodeSVG } from 'qrcode.react'
import { PixelIcon } from '@v2/assets'
import { CodeInput } from '@v2/patterns/code-input'
import { Button, ErrorState } from '@v2/ui'

import { AuthScreen, useFrameGuard } from './AuthScreen'
import { useMfaSetup } from './hooks/use-mfa-setup'

// v2 MFA setup (ALY-77.7, AC-06, AC-13). Copy, steps and requests as v1 MfaSetup; the hook owns
// enroll, the secret and the QR uri (component state only, dropped on unmount). `redirect` goes only to
// the hook, which routes it through safeReturnPath. Deviations (record): the prototype's pseudo QR grid
// (13x13 cells of 8) is replaced by the real QR, 160 wide (SIZES scale has no 104-120 step for a scannable
// code), drawn in `currentColor` on the prototype's `ay-t` plate; the prototype's "JBSW Y3DP EHPK 3PXP"
// demo code is the real secret; the demo footer line is not rendered; the prototype shows QR and code boxes
// on one page, v1's two steps ("I've scanned the QR code" / "Back to QR code") are kept (v1 parity).

const QR_SIZE = 160 as const
const SPINNER = 12 as const
const CODE_LENGTH = 6

function Spinner() {
  return <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" />
}

function SetupBody() {
  const [searchParams] = useSearchParams()
  const flow = useMfaSetup({ redirect: searchParams.get('redirect') })
  const safeBack = flow.backTarget
  const consent = safeBack.startsWith('/oauth/consent')

  const back = (
    <Button asChild variant="ghost" className="self-center">
      <Link to={safeBack}>{consent ? 'Back to authorization' : 'Back to login'}</Link>
    </Button>
  )

  if (flow.status === 'loading') {
    return (
      <AuthScreen title="Set up two-factor authentication">
        <div role="status" className="flex items-center gap-ay-12 text-ay-base text-ay-m">
          <span className="text-ay-a">
            <Spinner />
          </span>
          Setting up two-factor authentication...
        </div>
      </AuthScreen>
    )
  }

  if (flow.status === 'error') {
    return (
      <AuthScreen title="Set up two-factor authentication">
        <div className="flex flex-col gap-ay-16">
          {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
          {back}
        </div>
      </AuthScreen>
    )
  }

  if (flow.status === 'scan') {
    return (
      <AuthScreen
        title="Set up two-factor authentication"
        subtitle="Scan this QR code with your authenticator app (Google Authenticator, Authy, etc.)"
      >
        <div className="flex flex-col gap-ay-16">
          <div className="flex flex-col items-center gap-ay-16 rounded-ay-14 border border-ay-b bg-ay-p p-ay-14 md:flex-row">
            {flow.qrUri ? (
              <span role="img" aria-label="QR code" className="rounded-ay-8 bg-ay-t p-ay-8 text-ay-bg">
                <QRCodeSVG value={flow.qrUri} size={QR_SIZE} bgColor="transparent" fgColor="currentColor" />
              </span>
            ) : null}
            <div className="flex min-w-0 flex-col gap-ay-6 text-ay-sm text-ay-m">
              <span>Can't scan? Enter this code manually:</span>
              <code className="select-all break-all rounded-ay-8 border border-ay-b bg-ay-bg px-ay-8 py-ay-6 font-mono text-ay-md text-ay-t">
                {flow.secret}
              </code>
            </div>
          </div>
          <Button onClick={flow.showVerify}>I've scanned the QR code</Button>
          {back}
        </div>
      </AuthScreen>
    )
  }

  return (
    <AuthScreen
      title="Set up two-factor authentication"
      subtitle="Enter the 6-digit code from your authenticator app"
    >
      <div className="flex flex-col gap-ay-16">
        <CodeInput
          id="mfa-setup-code"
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
          leadingIcon={flow.pending ? <Spinner /> : undefined}
          onClick={() => void flow.verify()}
        >
          {flow.pending ? 'Verifying...' : 'Verify & Continue'}
        </Button>
        <Button variant="ghost" className="self-center" onClick={flow.backToScan}>
          Back to QR code
        </Button>
      </div>
    </AuthScreen>
  )
}

export default function MfaSetup() {
  const framed = useFrameGuard()
  // Framed: only the neutral notice; the hook (enroll, storage reads) never mounts.
  if (framed) return <AuthScreen title="Set up two-factor authentication" />
  return <SetupBody />
}
