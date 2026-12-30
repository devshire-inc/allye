// @vitest-environment node
import { describe, expect, it } from 'vitest'

import {
  accessErrorMessage,
  isStaleOrNotAccepted,
  QUEUED_MESSAGE,
  readAccessError,
  WAITLIST_MESSAGE,
  type AccessErrorCode,
} from '../access-errors'

function failure(status: number, data: unknown) {
  return { response: { status, data } }
}
function nested(status: number, code: string, extra: Record<string, unknown> = {}) {
  return failure(status, { error: { message: { code, ...extra } } })
}

const CASES: Array<[AccessErrorCode, number, string]> = [
  ['LINK_EXPIRED', 410, 'This link has expired. Request a new access link from the waitlist.'],
  ['LINK_USED', 409, 'This link was already used. Sign in instead.'],
  ['LINK_INVALID_TYPE', 400, 'This link is not valid. Open the link from your access email.'],
  ['ACCESS_REVOKED', 403, 'This access link is no longer valid.'],
  ['ACCESS_ALREADY_REDEEMED', 409, 'An account already exists for this email. Sign in instead.'],
  ['TERMS_NOT_ACCEPTED', 422, 'Accept the Terms of Use and Privacy Policy to continue.'],
  ['TERMS_VERSION_STALE', 409, 'The Terms were updated. Review and accept the new version.'],
  ['ACCESS_EMAIL_MISMATCH', 403, 'Use the email this access was issued for, or sign in with email and password.'],
  ['INTENT_EXPIRED', 400, 'This sign-in step expired. Start again from the sign-in page.'],
  ['INVITE_CODE_INVALID', 422, 'This invite code is not valid or was already used. Check the code or join the waitlist.'],
  ['EMAIL_INVALID', 422, 'Enter a valid email address.'],
  ['INVITE_IP_THROTTLED', 429, 'Too many attempts. Try again in a few minutes.'],
]

describe('readAccessError', () => {
  it.each(CASES)('reads %s from error.message.code', (code, status) => {
    expect(readAccessError(nested(status, code))).toEqual({ code, status })
  })

  it('reads the flat data.code fallback', () => {
    expect(readAccessError(failure(410, { code: 'LINK_EXPIRED' }))).toEqual({ code: 'LINK_EXPIRED', status: 410 })
  })

  it('carries the versions of a stale or not-accepted error', () => {
    expect(readAccessError(nested(409, 'TERMS_VERSION_STALE', { termsVersion: 't2', privacyVersion: 'p2' }))).toEqual({
      code: 'TERMS_VERSION_STALE',
      status: 409,
      termsVersion: 't2',
      privacyVersion: 'p2',
    })
  })

  it('returns null for unknown codes, missing bodies and non-HTTP errors', () => {
    expect(readAccessError(nested(400, 'SOMETHING_ELSE'))).toBeNull()
    expect(readAccessError(failure(500, null))).toBeNull()
    expect(readAccessError(new Error('boom'))).toBeNull()
    expect(readAccessError(undefined)).toBeNull()
  })
})

describe('accessErrorMessage', () => {
  it.each(CASES)('maps %s to its fixed copy', (code, _status, message) => {
    expect(accessErrorMessage(code)).toBe(message)
  })

  it('shows the sign-in message after a submit for LINK_USED and ACCESS_ALREADY_REDEEMED (BR-10)', () => {
    for (const code of ['LINK_USED', 'ACCESS_ALREADY_REDEEMED'] as const) {
      expect(accessErrorMessage(code, { afterSubmit: true })).toBe('Your account was created. Sign in instead.')
    }
  })

  it('afterSubmit leaves the other codes unchanged', () => {
    expect(accessErrorMessage('LINK_EXPIRED', { afterSubmit: true })).toBe(accessErrorMessage('LINK_EXPIRED'))
  })
})

describe('constants and helpers', () => {
  it('exports the neutral messages', () => {
    expect(QUEUED_MESSAGE).toBe("You're on the list — we'll email you when your access is ready.")
    expect(WAITLIST_MESSAGE).toBe("Check your email — we'll send your access link there.")
  })

  it('isStaleOrNotAccepted', () => {
    expect(isStaleOrNotAccepted('TERMS_VERSION_STALE')).toBe(true)
    expect(isStaleOrNotAccepted('TERMS_NOT_ACCEPTED')).toBe(true)
    expect(isStaleOrNotAccepted('LINK_USED')).toBe(false)
  })
})
