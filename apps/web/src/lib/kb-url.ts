/**
 * Knowledge base URL helpers (ALY-44 D-62, AC-21, AC-22, AC-25, AC-38).
 *
 * Page URLs are `/kb/<space-key>/<slug>-<short_id>` (slug optional, `~me` for the personal space).
 * The client resolves by short id only and always navigates with the API's `url_path`, never with
 * a URL built from the UUID. Pure functions: no React, no router.
 */

/** First path segments under `/kb` that are not space keys. */
export const KB_RESERVED_SEGMENTS = ['search', 'trash'] as const

const SHORT_ID = /^[A-Za-z0-9]{10}$/

/**
 * The short id of a `:slugAndShortId` segment: the text after the last hyphen, or the whole segment.
 * `null` when the result is not a well-formed short id (10 characters, case sensitive).
 */
export function extractShortId(segment: string | null | undefined): string | null {
  if (!segment) return null
  const candidate = segment.slice(segment.lastIndexOf('-') + 1)
  return SHORT_ID.test(candidate) ? candidate : null
}

/**
 * One answer for unknown, unreadable and malformed pages (no hint whether a page exists). Server
 * failures (5xx) and network errors are not "not found".
 */
export function isNotFoundShape(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { status, code } = error as { status?: unknown; code?: unknown }
  if (code === 'KB_NOT_FOUND' || code === 'KB_FORBIDDEN') return true
  return typeof status === 'number' && [400, 403, 404, 422].includes(status)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Reduces any `/kb/...` path to `/kb/:space/:shortId` (query and fragment dropped) for error reports
 * and the login redirect. The `/kb` prefix is matched case-insensitively and emitted in lowercase.
 * Paths that do not start with `/kb` are returned unchanged.
 */
export function scrubKbPath(path: string): string {
  const pathname = path.split(/[?#]/)[0]
  if (!/^\/kb(\/|$)/i.test(pathname)) return path
  const [space, second] = pathname.slice('/kb/'.length).split('/')
  if (!space) return '/kb'
  if (space.toLowerCase() === 'search') return '/kb/search'
  if (space.toLowerCase() === 'trash') return second ? `/kb/trash/${second}` : '/kb/trash'
  const shortId = extractShortId(second ? safeDecode(second) : undefined)
  return shortId ? `/kb/${space}/${shortId}` : `/kb/${space}`
}

// `/api/kb/...` carries ids only and is kept; the optional group lets the regex consume it first.
const KB_PATH = /(\/api)?\/kb(?:\/[^\s"'`<>)\]]*)?/gi
const KB_PATH_ENCODED = /(%2Fapi)?%2Fkb(?:%2F[^\s"'`<>)\]]*)?/gi

/**
 * Applies `scrubKbPath` to every `/kb/...` path inside free text (log messages, stacks, full URLs),
 * including percent-encoded `%2Fkb%2F...` forms (redirect parameters). `/api/kb/...` is left alone.
 */
export function scrubKbText(text: string): string {
  return text
    .replace(KB_PATH, (match, api) => (api ? match : scrubKbPath(match)))
    .replace(KB_PATH_ENCODED, (match, api) => {
      if (api) return match
      let decoded: string
      try {
        decoded = decodeURIComponent(match)
      } catch {
        return '%2Fkb'
      }
      return encodeURIComponent(scrubKbPath(decoded))
    })
}

/**
 * The location to navigate to (history replace) for a canonical page: the API's `url_path` plus the
 * current `#fragment`. `null` unless `urlPath` is an in-app `/kb/...` path.
 */
export function toCanonicalSuffix(urlPath: string | null | undefined, hash = ''): string | null {
  if (!urlPath || !urlPath.startsWith('/kb/') || urlPath.startsWith('//')) return null
  if (/[\s\\]/.test(urlPath)) return null
  return `${urlPath}${hash}`
}

/** Canonical absolute URL for "Copy link". `VITE_KB_WEB_ORIGIN` is origin plus app base (e.g. `https://app/hq`). */
export function kbAbsoluteUrl(urlPath: string): string {
  const base = (import.meta.env.VITE_KB_WEB_ORIGIN || `${window.location.origin}/hq`).replace(/\/+$/, '')
  return `${base}${urlPath}`
}

/**
 * Redirect parameter guard for the login flow: only a same-origin path with a single leading slash
 * survives (no `//`, backslash, control characters or absolute URLs); anything else becomes `/`.
 * Everything that passes is returned unchanged except `/kb` page paths (see `scrubKbPath`).
 */
export function safeRedirectPath(value: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value)) return '/'
  return scrubKbPath(value)
}
