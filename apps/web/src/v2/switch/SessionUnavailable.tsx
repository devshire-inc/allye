import { useEffect, useRef } from 'react'
import { GENERIC_ERROR_DESCRIPTION, GENERIC_ERROR_TITLE } from '@/lib/projects/error-messages'
import { Logger } from '@/services/logger.service'
import { useV2Root } from '@v2/switch/v2-root'
import { Button } from '@v2/ui/Button'
import { classifyFailure, FAILURE_COPY, logOnce } from '@v2/ui/errors/failure-copy'

interface SessionUnavailableProps {
  failure: unknown
  onRetry: () => void
  onSignOut: () => void
}

/**
 * Shown by `ProtectedRoute` in place of the screen when a reload could not load the profile of a stored session and
 * nothing says the session ended (ALY-280, AC-13, D-38). It is static, as a lazy chunk cannot load in the outage it
 * reports, and plain markup on the failure-copy leaf, to stay small in the initial JS. It renders outside
 * `VersionedLayout`, so it holds the v2 root itself. It retries on a press and on the `online` event, once per event
 * (ALY-273 AC-20, which amends D-39 for `online` only); there is no timer and no focus retry.
 */
export function SessionUnavailable({ failure, onRetry, onSignOut }: SessionUnavailableProps) {
  useV2Root(true)
  const kind = classifyFailure(failure)
  const { title, message } = kind
    ? FAILURE_COPY[kind]
    : { title: GENERIC_ERROR_TITLE, message: GENERIC_ERROR_DESCRIPTION }

  // A press on Retry replaces this state with the spinner, so a repeated failure starts here again with no focus
  const retryRef = useRef<HTMLButtonElement>(null)
  useEffect(() => retryRef.current?.focus(), [])

  // The latest handler is read at the event, so the listener is added once and an inline `onRetry` costs nothing
  const onRetryRef = useRef(onRetry)
  useEffect(() => {
    onRetryRef.current = onRetry
  })
  useEffect(() => {
    const onOnline = () => onRetryRef.current()
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  useEffect(() => {
    const status = (failure as { response?: { status?: unknown } } | null | undefined)?.response?.status
    // Kind and status only: an axios error carries the request, its bearer token included
    logOnce(failure, () =>
      Logger.warn('[v2] session unavailable', {
        kind: kind ?? 'unexpected',
        status: typeof status === 'number' ? status : undefined,
      }),
    )
  }, [failure, kind])

  return (
    <div
      role="alert"
      className="flex h-dvh w-full flex-col items-center justify-center gap-ay-12 bg-ay-bg p-ay-24 text-center text-ay-t"
    >
      <h1 className="text-ay-sm font-semibold">{title}</h1>
      <p className="max-w-md text-ay-xs text-ay-m">{message}</p>
      <div className="flex items-center gap-ay-8">
        <Button ref={retryRef} size="sm" onClick={() => onRetry()}>
          Retry
        </Button>
        <Button variant="secondary" size="sm" onClick={() => onSignOut()}>
          Sign out
        </Button>
      </div>
    </div>
  )
}
