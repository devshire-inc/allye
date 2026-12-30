// Gated-access errors (ALY-248, D-21). Codes are read from error.message.code (flat data.code as fallback);
// the server message is never rendered, only the fixed English copy below (BR-04).

export type AccessErrorCode =
  | 'LINK_EXPIRED'
  | 'LINK_USED'
  | 'LINK_INVALID_TYPE'
  | 'ACCESS_REVOKED'
  | 'ACCESS_ALREADY_REDEEMED'
  | 'TERMS_NOT_ACCEPTED'
  | 'TERMS_VERSION_STALE'
  | 'ACCESS_EMAIL_MISMATCH'
  | 'INTENT_EXPIRED'
  | 'INVITE_CODE_INVALID'
  | 'EMAIL_INVALID'
  | 'INVITE_IP_THROTTLED'

export const QUEUED_MESSAGE = "You're on the list — we'll email you when your access is ready."
export const WAITLIST_MESSAGE = "Check your email — we'll send your access link there."

const SIGN_IN_AFTER_SUBMIT = 'Your account was created. Sign in instead.'

const MESSAGES: Record<AccessErrorCode, string> = {
  LINK_EXPIRED: 'This link has expired. Request a new access link from the waitlist.',
  LINK_USED: 'This link was already used. Sign in instead.',
  LINK_INVALID_TYPE: 'This link is not valid. Open the link from your access email.',
  ACCESS_REVOKED: 'This access link is no longer valid.',
  ACCESS_ALREADY_REDEEMED: 'An account already exists for this email. Sign in instead.',
  TERMS_NOT_ACCEPTED: 'Accept the Terms of Use and Privacy Policy to continue.',
  // Same wording as TERMS_STALE_MESSAGE in v2/screens/auth/lib/terms-error.ts (lib never imports v2).
  TERMS_VERSION_STALE: 'The Terms were updated. Review and accept the new version.',
  ACCESS_EMAIL_MISMATCH: 'Use the email this access was issued for, or sign in with email and password.',
  INTENT_EXPIRED: 'This sign-in step expired. Start again from the sign-in page.',
  INVITE_CODE_INVALID: 'This invite code is not valid or was already used. Check the code or join the waitlist.',
  EMAIL_INVALID: 'Enter a valid email address.',
  INVITE_IP_THROTTLED: 'Too many attempts. Try again in a few minutes.',
}

export interface AccessError {
  code: AccessErrorCode
  status: number
  termsVersion?: string
  privacyVersion?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** The access error of a failed request, or null for anything else (unknown code, not an HTTP error). */
export function readAccessError(err: unknown): AccessError | null {
  const response = asRecord(asRecord(err)?.response)
  const data = asRecord(response?.data)
  if (!response || !data || typeof response.status !== 'number') return null
  const detail = asRecord(asRecord(data.error)?.message)
  const code = detail?.code ?? data.code
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(MESSAGES, code)) return null
  const result: AccessError = { code: code as AccessErrorCode, status: response.status }
  const termsVersion = text(detail?.termsVersion ?? data.termsVersion)
  const privacyVersion = text(detail?.privacyVersion ?? data.privacyVersion)
  if (termsVersion) result.termsVersion = termsVersion
  if (privacyVersion) result.privacyVersion = privacyVersion
  return result
}

/** Fixed inline copy. `afterSubmit` turns a repeated redeem into the sign-in message of BR-10. */
export function accessErrorMessage(code: AccessErrorCode, opts?: { afterSubmit?: boolean }): string {
  if (opts?.afterSubmit && (code === 'LINK_USED' || code === 'ACCESS_ALREADY_REDEEMED')) return SIGN_IN_AFTER_SUBMIT
  return MESSAGES[code]
}

export function isStaleOrNotAccepted(code: AccessErrorCode): boolean {
  return code === 'TERMS_VERSION_STALE' || code === 'TERMS_NOT_ACCEPTED'
}
