import { AUTH_PREFIX, SW_SCOPE } from '../lib/pwa/sw-protocol'

// The pure request classifier (ALY-273 AC-08, D-06). It decides what the worker does with a request and nothing
// else: `pass` means the worker does not call respondWith, so the browser handles the request as if no worker existed.

/** What the request carries that the classifier reads: a plain description, so tests need no FetchEvent. */
export interface ClassifyInput {
  method: string
  url: string
  /** `Request.mode`: only `navigate` matters here. */
  mode: string
  /** The `Accept` header, or null. */
  accept: string | null
}

export type RequestClass = 'precache' | 'navigate' | 'pass'

/** Query parameters that sign a URL (S3, Google Cloud Storage, Azure style): such a URL is never touched. */
const SIGNING_PARAMS = /^(?:x-amz-signature|x-amz-credential|x-goog-signature|x-goog-credential|signature|sig)$/i
/** `/api` and `/hq/api`: the API, whatever the method or type. */
const API_PATH = /^\/(?:hq\/)?api(?:\/|$)/

function isSigned(url: URL): boolean {
  for (const name of url.searchParams.keys()) {
    if (SIGNING_PARAMS.test(name)) return true
  }
  return false
}

/**
 * - non-GET, cross-origin, `text/event-stream`, any `/api` path, a signed URL and everything under `/hq/auth/` -> pass
 * - a navigation inside `/hq/` -> navigate (a query is allowed)
 * - a sub-resource with no query whose URL is exactly a precache URL -> precache
 * - anything else -> pass (nothing is cached at run time, D-06)
 *
 * `isPrecached` receives the absolute URL without its fragment.
 */
export function classifyRequest(input: ClassifyInput, origin: string, isPrecached: (href: string) => boolean): RequestClass {
  if (input.method !== 'GET') return 'pass'
  if ((input.accept ?? '').toLowerCase().includes('text/event-stream')) return 'pass'
  let url: URL
  try {
    url = new URL(input.url)
  } catch {
    return 'pass'
  }
  if (url.origin !== origin) return 'pass'
  if (API_PATH.test(url.pathname)) return 'pass'
  if (url.pathname.startsWith(AUTH_PREFIX) || url.pathname === AUTH_PREFIX.slice(0, -1)) return 'pass'
  if (isSigned(url)) return 'pass'
  if (input.mode === 'navigate') return url.pathname.startsWith(SW_SCOPE) ? 'navigate' : 'pass'
  if (url.search !== '') return 'pass'
  url.hash = ''
  return isPrecached(url.href) ? 'precache' : 'pass'
}
