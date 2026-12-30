// Public landing site links (ALY-244, AC-11). VITE_LANDING_URL overrides the default; an invalid or
// non-http(s) value falls back to the default so a bad env can never produce a script or relative link.
const DEFAULT_LANDING_URL = 'https://allye.app'

function readBase(): string {
  const raw = import.meta.env.VITE_LANDING_URL?.trim()
  if (!raw) return DEFAULT_LANDING_URL
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_LANDING_URL
    return raw.replace(/\/+$/, '')
  } catch {
    return DEFAULT_LANDING_URL
  }
}

/** Pages of the docs section (the connect-agent guide links to them, ALY-254). */
export type LandingDocsPath = `/docs/${string}`

export function landingUrl(path: '/' | '/terms' | '/privacy' | LandingDocsPath): string {
  return `${readBase()}${path}`
}
