import { ROUTE_IDS, routeIdForPathname, type RouteId } from './route-ids'

/**
 * Deep-link policy (BR-10, AC-12, D-06). Pure: decides whether an `allye://` link may be navigated
 * to inside the app. Anything else returns null and is ignored by the forwarder.
 *
 * Link shape: `allye://<path>[?query][#fragment]`, i.e. the first path segment sits where a URL host
 * would be (`allye://projects/ALY-1` -> `/projects/ALY-1`), the same shape v1 uses for
 * `allye://auth/callback`.
 *
 * Token links and the auth flow routes are never handled here: they return null. The desktop social
 * login link `allye://auth/callback?code=` is consumed by the main process (ALY-228.3b) and is never
 * forwarded to this policy; if one arrives anyway it is dropped.
 */

/** Auth-flow route ids: never forwarded, owned by the auth screens. */
const AUTH_FLOW_IDS: ReadonlySet<RouteId> = new Set<RouteId>([
  ROUTE_IDS.login,
  ROUTE_IDS.authCallback,
  ROUTE_IDS.forgotPassword,
  ROUTE_IDS.resetPassword,
  ROUTE_IDS.acceptInvite,
  ROUTE_IDS.verifyEmail,
  ROUTE_IDS.mfaSetup,
  ROUTE_IDS.mfaVerify,
  ROUTE_IDS.oauthConsent,
  ROUTE_IDS.createAccount,
  ROUTE_IDS.redeemInvite,
])

/** Parameter names that carry credential material, in the query or the fragment. */
const TOKEN_PARAMS: ReadonlySet<string> = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'code',
  'token_hash',
  'provider_token',
  'provider_refresh_token',
])

const SCHEME = /^allye:\/\//i
// eslint-disable-next-line no-control-regex -- the point is to detect control characters
const CONTROL_OR_BACKSLASH = /[\u0000-\u001f\u007f-\u009f\\]/
const SAFE_SEGMENT_CHARS = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/

function carriesToken(params: string): boolean {
  for (const key of new URLSearchParams(params).keys()) {
    if (TOKEN_PARAMS.has(key.toLowerCase())) return true
  }
  return false
}

function decodesSafely(segment: string): boolean {
  let decoded = segment
  // Up to two layers: `%252e%252e` must not slip through as `..` after a later decode.
  for (let i = 0; i < 2; i++) {
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      return false
    }
    if (decoded === '.' || decoded === '..') return false
    if (/[\\/]/.test(decoded) || CONTROL_OR_BACKSLASH.test(decoded)) return false
  }
  return true
}

/** The in-app path (pathname plus allowed query) of an allowed deep link, or null. */
export function isAllowedDeepLink(url: string): { path: string } | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return null
  if (CONTROL_OR_BACKSLASH.test(url) || /\s/.test(url)) return null
  if (!SCHEME.test(url)) return null

  const rest = url.replace(SCHEME, '')
  if (rest.startsWith('/')) return null // `allye:///x`, `allye:////host`: no empty host or segment

  const hashAt = rest.indexOf('#')
  const fragment = hashAt === -1 ? '' : rest.slice(hashAt + 1)
  const beforeHash = hashAt === -1 ? rest : rest.slice(0, hashAt)
  const queryAt = beforeHash.indexOf('?')
  const rawPath = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt)
  const query = queryAt === -1 ? '' : beforeHash.slice(queryAt + 1)

  if (carriesToken(query) || carriesToken(fragment)) return null
  if (/(^|[?&#])\s*(access_token|refresh_token)=/i.test(fragment)) return null

  const trimmed = rawPath.replace(/\/+$/, '')
  const segments = trimmed === '' ? [] : trimmed.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
    if (!SAFE_SEGMENT_CHARS.test(segment) || !decodesSafely(segment)) return null
  }

  const pathname = `/${segments.join('/')}`
  const id = routeIdForPathname(pathname)
  if (id === ROUTE_IDS.notFound || AUTH_FLOW_IDS.has(id)) return null

  return { path: query ? `${pathname}?${query}` : pathname }
}
