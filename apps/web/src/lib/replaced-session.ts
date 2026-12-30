import { signOutOnServer } from './server-sign-out'

/** When the sign-in of a token began, as the API reads it: `session_start`, else `auth_time`. */
function startOf(token: string): number | undefined {
  try {
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { session_start?: unknown; auth_time?: unknown }
    const start = claims.session_start ?? claims.auth_time
    return typeof start === 'number' ? start : undefined
  } catch {
    return undefined
  }
}

/**
 * Ends a sign-in that another one replaced (two-step set-up, password re-check; ALY-311). Only when the two began at different times: the API ends a sign-in by its start, so with the same
 * start the new one would end too. Not for a step-up, whose tokens continue the same sign-in.
 */
export function endReplacedSession(previous: string | null, next: string): void {
  if (!previous) return
  const before = startOf(previous)
  const after = startOf(next)
  if (before !== undefined && after !== undefined && before !== after) signOutOnServer(previous)
}
