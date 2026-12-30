import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { SessionUnavailable } from '@v2/switch'
import { useAuth } from '@/contexts/auth.context'
import { scrubKbPath } from '@/lib/kb-url'
import { authReturnPath, sessionReturnPath } from '@/lib/auth-return-path'

// A literal on purpose: the route id is ROUTE_IDS.acceptTerms in v2, and this is a path, not an id.
const ACCEPT_TERMS_PATH = '/accept-terms'

function isAcceptTermsScreen(pathname: string): boolean {
  const lower = pathname.toLowerCase()
  return lower === ACCEPT_TERMS_PATH || lower === `${ACCEPT_TERMS_PATH}/`
}

/** The screen or anything under it: never a valid return target. */
function isAcceptTermsPath(path: string): boolean {
  const pathname = path.split(/[?#]/)[0].toLowerCase()
  return pathname === ACCEPT_TERMS_PATH || pathname.startsWith(`${ACCEPT_TERMS_PATH}/`)
}

/** A same-origin return path, with the accept-terms screen itself (and anything unsafe) mapped to the root. */
function safeTermsReturn(value: string | null | undefined): string {
  const path = authReturnPath(value)
  return isAcceptTermsPath(path) ? '/' : path
}

function Spinner() {
  return (
    <div className="flex h-screen items-center justify-center">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
    </div>
  )
}

export function GuestRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth()

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    )
  }

  if (isAuthenticated) return <Navigate to="/" replace />

  return <>{children}</>
}

export function ProtectedRoute() {
  const { isAuthenticated, isLoading, termsAcceptance, sessionFailure, retrySession, logout } = useAuth()
  const location = useLocation()

  if (isLoading) return <Spinner />

  if (!isAuthenticated) {
    // Suites that mock useAuth without the field read undefined: no failure
    if (sessionFailure != null) {
      return <SessionUnavailable failure={sessionFailure} onRetry={() => void retrySession()} onSignOut={() => logout()} />
    }
    // A Live session link keeps its one allowlisted parameter (ALY-275 D-13); every other page keeps the pathname only.
    const back = sessionReturnPath(location.pathname, location.search) ?? scrubKbPath(location.pathname)
    return <Navigate to={`/login?redirect=${encodeURIComponent(back)}`} replace />
  }

  // Suites that mock useAuth without the field read undefined: satisfied (AC-09)
  if (termsAcceptance === 'unknown') return <Spinner />

  const onAcceptScreen = isAcceptTermsScreen(location.pathname)
  if (termsAcceptance === 'required') {
    if (onAcceptScreen) return <Outlet />
    const back = safeTermsReturn(scrubKbPath(location.pathname + location.search + location.hash))
    return <Navigate to={`${ACCEPT_TERMS_PATH}?redirect=${encodeURIComponent(back)}`} replace />
  }

  if (onAcceptScreen) {
    return <Navigate to={safeTermsReturn(new URLSearchParams(location.search).get('redirect'))} replace />
  }

  return <Outlet />
}
