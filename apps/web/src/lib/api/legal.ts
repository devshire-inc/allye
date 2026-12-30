import { api } from '@/services/api'

// Legal versions and terms acceptance (ALY-244, BR-01..BR-03).

export interface LegalVersions {
  terms: string
  privacy: string
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export async function getLegalVersions(): Promise<LegalVersions> {
  const response = await api.get('/api/legal/versions')
  const body: unknown = response.data
  const payload = (body as { data?: unknown } | null)?.data ?? body
  const { terms, privacy } = (payload ?? {}) as Partial<Record<keyof LegalVersions, unknown>>
  if (!isNonEmptyString(terms) || !isNonEmptyString(privacy)) {
    throw new Error('Invalid legal versions response')
  }
  return { terms, privacy }
}

export async function acceptTerms(v: LegalVersions): Promise<{ termsAcceptanceRequired: boolean }> {
  const response = await api.post('/api/auth/terms/accept', { termsVersion: v.terms, privacyVersion: v.privacy })
  const body = response.data as { data?: { termsAcceptanceRequired?: boolean } } | null
  return { termsAcceptanceRequired: body?.data?.termsAcceptanceRequired ?? false }
}
