// @vitest-environment node
import { AxiosError } from 'axios'
import { describe, expect, it } from 'vitest'

import { TERMS_NOT_ACCEPTED_MESSAGE, TERMS_SAVE_FAILED_MESSAGE, TERMS_STALE_MESSAGE, readTermsError } from '../../lib/terms-error'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

const nested = (code: string, extra: Record<string, unknown> = {}) => ({
  error: { message: { code, ...extra } },
})

describe('readTermsError', () => {
  it('reads a stale version from the nested wire shape with the fresh versions', () => {
    const err = axiosError(409, nested('TERMS_VERSION_STALE', { termsVersion: 't2', privacyVersion: 'p2' }))
    expect(readTermsError(err)).toEqual({ kind: 'stale', versions: { terms: 't2', privacy: 'p2' } })
  })

  it('reads not-accepted from a 422 and tolerates a top-level code', () => {
    expect(readTermsError(axiosError(422, nested('TERMS_NOT_ACCEPTED')))).toEqual({ kind: 'not-accepted' })
    expect(readTermsError(axiosError(422, { code: 'TERMS_NOT_ACCEPTED' }))).toEqual({ kind: 'not-accepted' })
  })

  it('omits versions unless both are non-empty strings', () => {
    expect(readTermsError(axiosError(409, nested('TERMS_VERSION_STALE', { termsVersion: 't2' })))).toEqual({ kind: 'stale' })
    expect(
      readTermsError(axiosError(409, nested('TERMS_VERSION_STALE', { termsVersion: '', privacyVersion: 'p2' }))),
    ).toEqual({ kind: 'stale' })
  })

  it('returns null for a wrong status, another code or a non-error', () => {
    expect(readTermsError(axiosError(400, nested('TERMS_VERSION_STALE')))).toBeNull()
    expect(readTermsError(axiosError(409, nested('TERMS_NOT_ACCEPTED')))).toBeNull()
    expect(readTermsError(axiosError(422, nested('TERMS_VERSION_STALE')))).toBeNull()
    expect(readTermsError(axiosError(409, nested('LINK_USED')))).toBeNull()
    expect(readTermsError(new Error('x'))).toBeNull()
    expect(readTermsError(null)).toBeNull()
  })

  it('exports the fixed copy', () => {
    expect(TERMS_STALE_MESSAGE).toBe('The Terms were updated. Review and accept the new version.')
    expect(TERMS_NOT_ACCEPTED_MESSAGE).toBe('Accept the Terms of Use and Privacy Policy to continue.')
    expect(TERMS_SAVE_FAILED_MESSAGE).toBe('We could not save your acceptance. Check your connection and try again.')
  })
})
