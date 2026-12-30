import { CanceledError, type InternalAxiosRequestConfig } from 'axios'
import { isElectron } from '@/lib/desktop'

// Another person signs in over an open session, with no sign-out in between (ALY-316). The code of the earlier person
// can still hold text, timers and retries, and every request reads the stored tokens as it leaves. So the page is
// loaded again, and from the moment the new tokens are stored until it is gone, this document sends nothing.
// The same holds when the same person opens another organization (ALY-331): a token names one, and serves only that one.

let session = 0
let stopped = false
let person: string | undefined
let organization: string | undefined
let onTaken = (): void => {}
const writes = new Set<object>()
const lastWords = new Set<() => void>()

/** Changes with every accepted sign-in: an answer asked for under another number belongs to an earlier one. */
export const sessionNumber = (): number => session
export function nextSession(): void {
  session += 1
}

export const requestsStopped = (): boolean => stopped
export function stopRequests(): void {
  if (stopped) return
  stopped = true
  for (const run of [...lastWords]) run()
  // A browser can bring this document back (Back button). It can do nothing any more, so it loads again.
  window.addEventListener('pageshow', loadAgainWhenShown)
}
function loadAgainWhenShown(event: PageTransitionEvent): void {
  if (event.persisted) window.location.reload()
}

/** Runs `keep` at the stop (at once when it already happened), to keep text that can no longer be sent. */
export function atTheStop(keep: () => void): () => void {
  if (stopped) keep()
  else lastWords.add(keep)
  return () => void lastWords.delete(keep)
}

/** This document works for the person and the organization of `accessToken`, the one it opened with or accepted. */
export function workFor(accessToken: string | null): void {
  person = personOf(accessToken ?? '')
  organization = organizationOf(accessToken ?? '')
}

/** What to do when another tab turns out to have stored a session of somebody else or of another organization. */
export function whenTaken(run: () => void): () => void {
  onTaken = run
  return () => {
    if (onTaken === run) onTaken = () => {}
  }
}

/** Whether `token` is of somebody else than the person this document works for. */
export const isOthers = (token: string | null): boolean => token !== null && person !== undefined && personOf(token) !== person

/** Whether `token` is of another person, or of another organization, than this document works for (ALY-331 D-10). */
export const isElsewhere = (token: string | null): boolean =>
  isOthers(token) || (token !== null && organization !== undefined && organizationOf(token) !== organization)

/**
 * Whether this document may send `token`, or replace it: `token` was just read from the storage every tab shares. The event
 * that tells of another tab's sign-in or switch comes a little later, and never to a page kept for the Back button, so whoever
 * sends or replaces it asks (ALY-317).
 */
export function maySend(token: string | null): boolean {
  if (stopped) return false
  if (!isElsewhere(token)) return true
  onTaken()
  return false
}

/** Request interceptor step: refuses what this document may not send, and remembers a write until its answer. */
export function requestLeaves(config: InternalAxiosRequestConfig, token: string | null): void {
  if (!maySend(token)) throw new CanceledError('The session was replaced')
  if (config.method && config.method.toLowerCase() !== 'get') writes.add(config)
}

/**
 * Response interceptor step, once a request is really over: a failure first gets its token refresh and its repeat, so
 * that time counts too. After the stop no caller hears of it.
 */
export function requestSettled(config: object | undefined): void {
  if (config) writes.delete(config)
  if (stopped) throw new CanceledError('The session was replaced')
}

const QUIET_MS = 50

/** Resolves once no write is on its way (two quiet looks in a row: a save can be followed by the last text). */
export async function writesSettled(timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs
  for (let quiet = 0; quiet < 2 && Date.now() < end; quiet = writes.size === 0 ? quiet + 1 : 0) {
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS))
  }
}

function claimOf(accessToken: string, name: 'sub' | 'tenantId'): string | undefined {
  try {
    const claims = JSON.parse(atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>
    const value = claims[name]
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

/** The person a token was issued to; undefined when it cannot be read. */
export const personOf = (accessToken: string): string | undefined => claimOf(accessToken, 'sub')

/** The organization a token serves; undefined when it cannot be read. */
export const organizationOf = (accessToken: string): string | undefined => claimOf(accessToken, 'tenantId')

/**
 * Loads the page again: at `path` (an in-app path already made safe), else where it is. The desktop app is one local
 * file with the path in the hash, and refuses any other address, so every exit to the sign-in page comes here (ALY-318).
 */
export function loadPageAgain(path?: string): void {
  if (path && !isElectron()) {
    window.location.href = `/hq${path}`
    return
  }
  if (path) window.location.hash = path
  window.location.reload()
}

/** Already on the sign-in page: an ended session sends nobody there again, which would load it over and over. */
export const onSignInPage = (): boolean =>
  isElectron() ? /^#\/login(\?|$)/.test(window.location.hash) : window.location.pathname.includes('/hq/login')

/** Test seam. */
export function resetSessionTakeoverForTests(): void {
  stopped = false
  person = undefined
  organization = undefined
  window.removeEventListener('pageshow', loadAgainWhenShown)
  writes.clear()
  lastWords.clear()
}
