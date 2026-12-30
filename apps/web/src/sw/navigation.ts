import { SKIP_WAITING_MESSAGE, SW_SCOPE } from '../lib/pwa/sw-protocol'

// Navigation, the offline fallback and the precache guards (ALY-273 AC-09, AC-10, AC-11, BR-02, D-07, D-15). Pure
// functions over injected `fetch`, `matchPrecache` and `sha256`, so they run in unit tests without a worker.

/** The shell page: the one navigation fallback, and the key of its embedded revision. */
export const INDEX_URL = 'index.html'

export interface NavigationDeps {
  fetch: (request: Request) => Promise<Response>
  /** The precached response of a URL (workbox `matchPrecache`), with no network fallback. */
  matchPrecache: (url: string) => Promise<Response | undefined>
  /** Lowercase hex sha256 of the bytes. */
  sha256: (bytes: ArrayBuffer) => Promise<string>
  /** Build-time sha256 hex of `index.html` and `theme-boot.js`, keyed by precache URL, embedded in sw.js. */
  revisions: Readonly<Record<string, string>>
}

/** Lowercase hex sha256 of `bytes` (Web Crypto). */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Network first. The plain `fetch(request)` answers whatever its status, so an old worker with an old precache still
 * serves the current page (AC-09, BR-02). Only when the fetch REJECTS does the precached `entry` answer, and only if
 * the sha256 of its bytes equals the revision embedded at build time (AC-10); a missing copy, a missing revision or a
 * mismatch rethrows the network error, so the browser shows its own offline page.
 */
async function networkFirst(request: Request, entry: string, deps: NavigationDeps): Promise<Response> {
  try {
    return await deps.fetch(request)
  } catch (failure) {
    const expected = deps.revisions[entry]
    const cached = expected === undefined ? undefined : await deps.matchPrecache(entry)
    if (cached === undefined || expected === undefined) throw failure
    // Hash a clone: the body of the response we return stays unread.
    const actual = await deps.sha256(await cached.clone().arrayBuffer())
    if (actual !== expected) throw failure
    return cached
  }
}

/** A navigation inside the scope (AC-09, AC-10): network first, `index.html` as the hash-checked offline fallback. */
export function handleNavigation(request: Request, deps: NavigationDeps): Promise<Response> {
  return networkFirst(request, INDEX_URL, deps)
}

/**
 * A precached sub-resource. `index.html` and `theme-boot.js` (the files with an embedded revision) are network first
 * with the hash-checked fallback, because their URLs never change (AC-10). Hashed files are cache first and leave at
 * the next deploy; one missing from the cache is a plain fetch.
 */
export async function handlePrecache(request: Request, deps: NavigationDeps): Promise<Response> {
  const path = new URL(request.url).pathname
  const entry = path.startsWith(SW_SCOPE) ? path.slice(SW_SCOPE.length) : ''
  if (Object.hasOwn(deps.revisions, entry)) return networkFirst(request, entry, deps)
  const cached = await deps.matchPrecache(request.url)
  return cached ?? deps.fetch(request)
}

/** Content types of the install guard: only an HTML URL may hold HTML. */
const HTML_TYPE = /^\s*text\/html\b/i
const HTML_URL = /\.html?$/i

/**
 * The install guard (AC-11): false for a missing response, a response that is not ok, and `text/html` at a URL that
 * is not an HTML file (the SPA fallback answers an unknown asset URL with 200 and the page, so the status alone is not
 * enough). The precache `cacheWillUpdate` hook returns null for false, which fails the install and keeps the active worker.
 */
export function precacheResponseAllowed(url: string, response: Response | undefined): boolean {
  if (response === undefined || !response.ok) return false
  const pathname = new URL(url).pathname
  return !(HTML_TYPE.test(response.headers.get('content-type') ?? '') && !HTML_URL.test(pathname))
}

/** True only for the one message the page may send: `{ type: 'SKIP_WAITING' }`. */
export function isSkipWaiting(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === SKIP_WAITING_MESSAGE.type
}
