import { useMemo } from 'react'
import { EmptyState, ErrorState, isNotFoundError, Skeleton, toUserError } from '@v2/ui'
import { FOCUS_RING } from '@v2/ui/focus'

// Timeline states not drawn on the boards (ALY-259 AC-14, D-47): loading, empty, the first-page error (a 404
// is a fixed "ended or removed" notice with a "Back to sessions" action, ALY-260 D-06), and the older-page row (load, loading, inline retry). None of
// them is a live region except the ErrorState alert of a failure; timeline rows are never announced (AC-16).

const SKELETON_ROWS = [0, 1, 2, 3]

export function TimelineLoading() {
  return (
    <div data-testid="timeline-loading" aria-busy="true" className="flex flex-col gap-ay-12 px-ay-16 py-ay-12">
      <span className="sr-only">Loading timeline</span>
      {SKELETON_ROWS.map((k) => (
        <Skeleton key={k} shape="block" />
      ))}
    </div>
  )
}

export function TimelineEmpty() {
  return (
    <p data-testid="timeline-empty" className="m-ay-0 px-ay-16 py-ay-16 font-mono text-ay-sm text-ay-m">
      waiting for the first step
    </p>
  )
}

export interface TimelineErrorProps {
  error: unknown
  onRetry: () => void
  /** Clears the selected session; the 404 notice shows "Back to sessions" only when this is given. */
  onBackToSessions?: () => void
}

/** First-page failure: 404 is "ended or removed" (nothing to retry); anything else through toUserError, with Retry. */
export function TimelineError({ error, onRetry, onBackToSessions }: TimelineErrorProps) {
  const gone = isNotFoundError(error)
  const user = useMemo(() => (gone ? null : toUserError(error, { operation: 'live.events' })), [error, gone])
  return (
    <div className="px-ay-16 py-ay-12">
      {user ? (
        <ErrorState variant="section" error={user} onRetry={onRetry} />
      ) : (
        <EmptyState
          data-testid="timeline-gone"
          title="This session has ended or was removed"
          description="Sessions are kept for 30 days. Pick another session in the strip or start a new run."
          action={
            onBackToSessions ? (
              <button type="button" className={GHOST} onClick={onBackToSessions}>
                Back to sessions
              </button>
            ) : undefined
          }
        />
      )}
    </div>
  )
}

const GHOST = `inline-flex h-ay-28 items-center rounded-ay-8 border border-ay-b2 bg-ay-p px-ay-10 font-mono text-ay-xs text-ay-t2 disabled:opacity-60 ${FOCUS_RING}`

export interface OlderRowProps {
  fetching: boolean
  error: unknown
  onLoad: () => void
  onRetry: () => void
}

/** Above the tree when the server has older pages: "load earlier steps", or the inline retry. */
export function OlderRow({ fetching, error, onLoad, onRetry }: OlderRowProps) {
  const user = useMemo(() => (error ? toUserError(error, { operation: 'live.events' }) : null), [error])
  if (user) {
    return (
      <div data-testid="timeline-older-error" className="px-ay-16 py-ay-8">
        <ErrorState variant="inline" error={user} onRetry={onRetry} />
      </div>
    )
  }
  return (
    <div data-testid="timeline-older" className="flex justify-center px-ay-16 py-ay-8">
      <button type="button" className={GHOST} onClick={onLoad} disabled={fetching} aria-busy={fetching || undefined}>
        {fetching ? 'loading earlier steps…' : 'load earlier steps'}
      </button>
    </div>
  )
}
