// Display rules for the redirect host shown on the OAuth consent screen (ALY-227).
// The host is untrusted data from the API: shown as returned (never decoded, never parsed as a URL),
// only shortened on label boundaries when very long, and flagged as on-device only on an exact loopback match.

export interface RedirectHostView {
  text: string
  hint: string | null
}

export const MAX_HOST_LENGTH = 120
const HEAD_MAX = 60
const TAIL_MAX = 40
const NO_HOST_TEXT = 'a native app link (no website host)'
const LOOPBACK_HINT = 'an app on this device'
const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function isLoopback(host: string): boolean {
  const bare = (host.endsWith('.') ? host.slice(0, -1) : host).toLowerCase()
  if (bare === 'localhost' || bare === '[::1]') return true
  const match = IPV4_LOOPBACK.exec(bare)
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255)
}

export function shortenHost(host: string): string {
  if (host.length <= MAX_HOST_LENGTH) return host
  // One trailing dot (absolute name) is not a label: shorten the rest and append it back.
  const trailingDot = host.endsWith('.') ? '.' : ''
  const labels = (trailingDot ? host.slice(0, -1) : host).split('.')
  // The tail always keeps the last two labels, then grows while it stays within TAIL_MAX.
  let tailStart = Math.max(labels.length - 2, 0)
  while (tailStart > 0 && labels.slice(tailStart - 1).join('.').length <= TAIL_MAX) tailStart -= 1
  // The head is the longest run of whole leading labels within HEAD_MAX, never reaching into the tail.
  let headEnd = 0
  while (headEnd < tailStart && labels.slice(0, headEnd + 1).join('.').length <= HEAD_MAX) headEnd += 1
  if (headEnd >= tailStart) return host
  const head = labels.slice(0, headEnd).join('.')
  const tail = labels.slice(tailStart).join('.')
  return (head ? `${head}.…${tail}` : `…${tail}`) + trailingDot
}

export function formatRedirectHost(host: string): RedirectHostView {
  if (host === '') return { text: NO_HOST_TEXT, hint: null }
  return { text: shortenHost(host), hint: isLoopback(host) ? LOOPBACK_HINT : null }
}
