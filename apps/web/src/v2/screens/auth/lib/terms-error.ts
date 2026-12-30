import type { LegalVersions } from '@/lib/api/legal'

// Reader for the terms errors of the auth endpoints (ALY-244, AC-03): 409 TERMS_VERSION_STALE and 422
// TERMS_NOT_ACCEPTED. Fixed copy lives here, in the screen area; the server message is never rendered.

export const TERMS_STALE_MESSAGE = 'The Terms were updated. Review and accept the new version.'
export const TERMS_NOT_ACCEPTED_MESSAGE = 'Accept the Terms of Use and Privacy Policy to continue.'
export const TERMS_SAVE_FAILED_MESSAGE = 'We could not save your acceptance. Check your connection and try again.'

export const TERMS_LOAD_FAILED_MESSAGE = 'We could not load the current Terms. Try again.'

export interface TermsError {
  kind: 'stale' | 'not-accepted'
  versions?: LegalVersions
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** The terms error of a failed request, or null for anything else (wrong status, other code, not an HTTP error). */
export function readTermsError(err: unknown): TermsError | null {
  const response = asRecord(asRecord(err)?.response)
  const data = asRecord(response?.data)
  if (!response || !data) return null
  const detail = asRecord(asRecord(data.error)?.message)
  const code = detail?.code ?? data.code
  if (response.status === 409 && code === 'TERMS_VERSION_STALE') {
    const terms = text(detail?.termsVersion)
    const privacy = text(detail?.privacyVersion)
    return terms && privacy ? { kind: 'stale', versions: { terms, privacy } } : { kind: 'stale' }
  }
  if (response.status === 422 && code === 'TERMS_NOT_ACCEPTED') return { kind: 'not-accepted' }
  return null
}
