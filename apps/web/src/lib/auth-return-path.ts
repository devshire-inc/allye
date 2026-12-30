const SESSION_ID = /^[0-9a-f]{4,8}$/

/**
 * The return path for a signed-out visit to a Live session, `/live?session=<id>`, or null for anything else.
 * `pathname` is the router's (`/live`) or the window's (`/hq/live`). Allowlist of one parameter: the result is
 * rebuilt from one valid `session` value (a repeated or invalid `session` gives null), every other parameter
 * (`?code=` included) is dropped, the hash is not an input, and the result is never under `/auth`. Writers use
 * this with `scrubKbPath` and never `safeReturnPath` (ALY-275 D-13).
 */
export function sessionReturnPath(pathname: string, search: string): string | null {
  if (pathname !== '/live' && pathname !== '/hq/live') return null
  if (search !== '' && !search.startsWith('?')) return null
  const ids = new URLSearchParams(search).getAll('session')
  return ids.length === 1 && SESSION_ID.test(ids[0]) ? `/live?session=${ids[0]}` : null
}

export function authReturnPath(value: string | null | undefined): string {
  // Control chars are matched on purpose: reject return paths containing them (open-redirect hardening).
  // eslint-disable-next-line no-control-regex
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f]/.test(value)) return '/'
  const url = new URL(value, window.location.origin)
  if (url.origin !== window.location.origin) return '/'
  const path = url.pathname.startsWith('/hq/') ? url.pathname.slice(3) : url.pathname
  if (path === '/oauth/consent') {
    const uid = url.searchParams.get('interaction_uid')
    return uid && /^[A-Za-z0-9_-]{1,256}$/.test(uid) ? `/oauth/consent?interaction_uid=${encodeURIComponent(uid)}` : '/'
  }
  return path + url.search + url.hash
}
