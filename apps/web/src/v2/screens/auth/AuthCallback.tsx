import { Link } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState } from '@v2/ui'

import { AuthScreen, useFrameGuard } from './AuthScreen'
import { useAuthCallback } from './hooks/use-auth-callback'

// v2 social-login callback screen (ALY-77.4, AC-03, AC-13). The hook (which reads and strips the code from the URL
// and takes the PKCE verifier on mount) lives in CallbackBody, mounted only when not framed.

const SPINNER = 24 as const

function BackToLogin({ safeBack }: { safeBack: string }) {
  return (
    <Button asChild>
      <Link to={safeBack}>Back to login</Link>
    </Button>
  )
}

function CallbackBody() {
  const callback = useAuthCallback()
  // The action of an error knows only the plain sign-in page
  const error =
    callback.error?.action?.path === '/login'
      ? { ...callback.error, action: { ...callback.error.action, path: callback.backTarget } }
      : callback.error
  const busy = callback.status === 'processing' || callback.status === 'success'

  return (
    <AuthScreen title={busy ? 'Completing sign in...' : 'Authentication Failed'}>
      {busy ? (
        <div role="status" aria-label="Loading" className="text-ay-a">
          <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" />
        </div>
      ) : (
        <>
          {error ? <ErrorState variant="inline" error={error} /> : null}
          <BackToLogin safeBack={callback.backTarget} />
        </>
      )}
    </AuthScreen>
  )
}

export default function AuthCallback() {
  const framed = useFrameGuard()
  // Framed: AuthScreen renders only the neutral notice; nothing below it mounts.
  if (framed) return <AuthScreen title="Authentication" />
  return <CallbackBody />
}
