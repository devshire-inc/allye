// The checks of the push payload (ALY-275 D-01, D-05, BR-03). Import-free on purpose: the worker build has no `@/` alias,
// so src/sw imports this file by relative path, and the page side imports it as `@/lib/pwa/push-url`. Both sides treat
// `url` and `tag` as untrusted; a failure falls back to a constant, never to a partial value.

/** Exact regex of D-01: plain Live, or Live with one `session` parameter of a lowercase hex short id. */
export const PUSH_URL_RE = /^\/hq\/live(\?session=[0-9a-f]{4,8})?$/
/** Exact regex of D-01 for the notification tag. */
export const PUSH_TAG_RE = /^[A-Za-z0-9_-]{1,32}$/
/** The url used when the payload url does not pass. */
export const DEFAULT_PUSH_URL = '/hq/live'
/** The tag used when the payload tag does not pass. */
export const DEFAULT_PUSH_TAG = 'allye-live'

/** `v` when it is a string that passes `PUSH_URL_RE`, else `DEFAULT_PUSH_URL`. */
export function checkPushUrl(v: unknown): string {
  return typeof v === 'string' && PUSH_URL_RE.test(v) ? v : DEFAULT_PUSH_URL
}

/** `v` when it is a string that passes `PUSH_TAG_RE`, else `DEFAULT_PUSH_TAG`. */
export function checkPushTag(v: unknown): string {
  return typeof v === 'string' && PUSH_TAG_RE.test(v) ? v : DEFAULT_PUSH_TAG
}

/** The short id of a url that passes `PUSH_URL_RE`, else null (plain Live, or anything that does not pass). */
export function pushSessionId(url: string): string | null {
  if (typeof url !== 'string') return null
  const match = PUSH_URL_RE.exec(url)
  const query = match?.[1]
  return query === undefined ? null : query.slice('?session='.length)
}
