/**
 * One token refresh at a time for the whole app: the axios interceptor and the SSE reconnect both go through here,
 * so neither starts a second request (and overwrites the stored tokens) while the other is in flight. Each caller
 * keeps its own transport and stores the tokens inside `start`.
 *
 * A leaf module on purpose: `services/api` imports it.
 */

/** What the refresh endpoint answers for a session that is really over; anything else is worth retrying. */
export const SESSION_REJECTED_STATUSES: readonly number[] = [400, 401, 403]

/** A flight that gets no answer in this long ends, so nothing waiting on it hangs with it. */
export const REFRESH_DEADLINE_MS = 15_000

export class SessionRejectedError extends Error {}

export class RefreshTimeoutError extends Error {}

/** What a flight that retries may take: the deadline its owner passes to `shareTokenRefresh`. */
export const REFRESH_BUDGET_MS = 30_000

const ATTEMPT_TIMEOUT_MS = 15_000
const MIN_ATTEMPT_MS = 1000
/** Attempts land at about 0, 1 and 3 s when each one fails fast. */
const RETRY_SLEEPS_MS = [1000, 2000]
const RETRY_JITTER = 0.2

/** A result nobody may use, as the session changed under it: it ends the flight, and never the session. */
export class RefreshDroppedError extends Error {}

/** The API answers its errors as a JSON object; HTML from a proxy, gateway or captive portal arrives as a string. */
function isApiEnvelope(data: unknown): boolean {
  return typeof data === 'object' && data !== null && !Array.isArray(data)
}

/**
 * The one reading of a failure for the profile, axios and SSE (ALY-273 AC-27, BR-07). The status is read structurally
 * to keep this a leaf. A 400 or 401 ends the session; a 403 only with the API's JSON envelope, as a 403 with an HTML or
 * empty body comes from something between the app and the API and says nothing about the session.
 */
export function isSessionRejected(error: unknown): boolean {
  if (error instanceof SessionRejectedError) return true
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null | undefined)?.response
  const status = response?.status
  if (typeof status !== 'number' || !SESSION_REJECTED_STATUSES.includes(status)) return false
  return status !== 403 || isApiEnvelope(response?.data)
}

let inFlight: Promise<unknown> | null = null

/**
 * Joins the refresh in flight, or runs `start`. A failure of the refresh it joined may be local to that caller (its
 * timeout, its abort), so a joiner never inherits it: the next in line runs its own `start`.
 *
 * Every flight ends by the deadline its owner set: `start`'s signal aborts and the flight rejects with a
 * `RefreshTimeoutError`. Whatever an abandoned `start` does afterwards reaches nobody.
 */
export async function shareTokenRefresh<T>(
  start: (signal: AbortSignal) => Promise<T>,
  deadlineMs = REFRESH_DEADLINE_MS,
): Promise<T> {
  while (inFlight) {
    try {
      // Both callers read the same endpoint, so the joined payload has the same shape
      return (await inFlight) as T
    } catch {
      // not this caller's failure: try again
    }
  }
  const controller = new AbortController()
  const run = start(controller.signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // In this order: a `start` that rejects on the abort must not win, as an AbortError reads as a cancellation
      reject(new RefreshTimeoutError(`no answer in ${deadlineMs} ms`))
      controller.abort()
    }, deadlineMs)
  })
  // The race, not `run`, is what joiners wait on: a `run` that hangs would hold them past the deadline. It also
  // handles a late rejection of the abandoned `run`.
  const flight = Promise.race([run, deadline])
  inFlight = flight
  try {
    return await flight
  } finally {
    clearTimeout(timer)
    if (inFlight === flight) inFlight = null
  }
}

/** Waits, or stops waiting at the abort: it never rejects, so the caller's own check reads the signal. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}

/**
 * Runs `attempt` up to 3 times inside one flight, so joiners wait on one outcome. Must be called as the flight starts:
 * the budget is counted from this call, the same origin as the flight's deadline. A rejected session or a dropped
 * result stops at once; any other failure is worth another attempt, and the last one is what the flight throws.
 */
export async function retryRefresh<T>(attempt: (timeoutMs: number) => Promise<T>, signal: AbortSignal): Promise<T> {
  const startedAt = Date.now()
  let lastError: unknown
  for (const sleepMs of [0, ...RETRY_SLEEPS_MS]) {
    if (sleepMs > 0) await sleep(sleepMs * (1 + Math.random() * RETRY_JITTER), signal)
    if (signal.aborted) throw new RefreshDroppedError('refresh abandoned')
    const budgetLeft = REFRESH_BUDGET_MS - (Date.now() - startedAt)
    if (budgetLeft < MIN_ATTEMPT_MS) break
    try {
      return await attempt(Math.min(ATTEMPT_TIMEOUT_MS, budgetLeft))
    } catch (error) {
      if (isSessionRejected(error) || error instanceof RefreshDroppedError) throw error
      lastError = error
    }
  }
  throw lastError
}
