import { api } from '@/services/api'

// Auth bridge client (ALY-228, contract ALY-225). Link redemption and the error-code reader for the API's
// own auth endpoints. MFA calls (ALY-228.2) and the OAuth start URL and code exchange (ALY-228.3) live here too.

export type AuthBridgeErrorCode =
  | 'LINK_EXPIRED'
  | 'LINK_USED'
  | 'LINK_INVALID_TYPE'
  | 'MFA_TICKET_INVALID'
  | 'MFA_CODE_INVALID'
  | 'MFA_LOCKED'
  | 'SUDO_SESSION_UNAVAILABLE'
  | 'OAUTH_CODE_INVALID'
  | 'OAUTH_REDIRECT_NOT_ALLOWED'
  | 'MAIL_UNAVAILABLE'
  | 'MAIL_RATE_LIMITED'
  | 'INVITE_OTHER_PERSON'
  | 'INVITE_STEP_CHANGED'
  | 'INVITE_TENANT_GONE'
  | 'JOIN_PASS_INVALID'
  | 'CODE_INVALID'
  | 'SIGNUP_CLOSED'
  | 'INVITE_PENDING'
  | 'SECOND_FACTOR_REQUIRED'
  | 'PASSKEY_INVALID'
  | 'PASSKEY_REQUIRED'
  | 'PASSKEY_LIMIT'
  | 'PASSKEY_LAST_FACTOR'
  | 'PASSKEY_ALREADY_REGISTERED'

const AUTH_BRIDGE_CODES: ReadonlySet<string> = new Set<AuthBridgeErrorCode>([
  'LINK_EXPIRED',
  'LINK_USED',
  'LINK_INVALID_TYPE',
  'MFA_TICKET_INVALID',
  'MFA_CODE_INVALID',
  'MFA_LOCKED',
  'SUDO_SESSION_UNAVAILABLE',
  'OAUTH_CODE_INVALID',
  'OAUTH_REDIRECT_NOT_ALLOWED',
  'MAIL_UNAVAILABLE',
  'MAIL_RATE_LIMITED',
  'INVITE_OTHER_PERSON',
  'INVITE_STEP_CHANGED',
  'INVITE_TENANT_GONE',
  'JOIN_PASS_INVALID',
  'CODE_INVALID',
  'SIGNUP_CLOSED',
  'INVITE_PENDING',
  'SECOND_FACTOR_REQUIRED',
  'PASSKEY_INVALID',
  'PASSKEY_REQUIRED',
  'PASSKEY_LIMIT',
  'PASSKEY_LAST_FACTOR',
  'PASSKEY_ALREADY_REGISTERED',
])

/** The email-link endpoints; the path segment doubles as the link type. */
export type LinkType = 'accept-invite' | 'verify-email' | 'reset-password'

export interface RedeemLinkInput {
  linkToken: string
  password?: string
  /** Terms consent (ALY-244): sent as-is with the versions the user saw. */
  acceptedTerms?: boolean
  termsVersion?: string
  privacyVersion?: string
}

export interface RedeemLinkResult {
  message: string
}

function pathOf(type: LinkType): string {
  return `/api/auth/${type}`
}

function messageOf(data: unknown): string {
  const body = (data as { data?: unknown } | null | undefined)?.data ?? data
  const message = (body as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' ? message : ''
}

/** reset-password takes the password as `newPassword` and refuses `password`; the other link endpoints take `password`. */
function bodyFor<T extends { password?: string }>(type: LinkType, input: T) {
  if (type !== 'reset-password') return input
  const { password, ...rest } = input
  return { ...rest, newPassword: password }
}

/** Redeems a link token. Never returns a session: the user signs in through the normal login. */
export async function redeemLink(type: LinkType, input: RedeemLinkInput): Promise<RedeemLinkResult> {
  const body = input.password === undefined ? { linkToken: input.linkToken } : bodyFor(type, input)
  const response = await api.post(pathOf(type), body)
  return { message: messageOf(response.data) }
}

/** How the person of an invite accepts: a new account sets a password, a working one signs in (ALY-332 D-02). */
export type InviteStep = 'password' | 'sign_in'

export interface InvitePreview {
  organizationName: string
  step: InviteStep
}

/** The organization and the step of an invite link. Changes nothing. */
export async function previewInvite(linkToken: string): Promise<InvitePreview> {
  const answer = payloadOf<Partial<InvitePreview> | null>(await api.post('/api/auth/accept-invite/preview', { linkToken }))
  const { organizationName, step } = answer ?? {}
  if (typeof organizationName !== 'string' || (step !== 'password' && step !== 'sign_in')) {
    throw new Error('Malformed invite preview')
  }
  return { organizationName, step }
}

/** Joins as the signed-in person, who must be the one of the link. */
export async function joinInvite(linkToken: string): Promise<void> {
  await api.post('/api/auth/accept-invite/join', { linkToken })
}

/**
 * Joins with the one-time pass of a sign-in that found no open organization. A 401 speaks of the pass, never of a
 * session: it must not refresh or end one that is open in this browser.
 */
export async function acceptInviteWithPass(linkToken: string, joinPass: string): Promise<void> {
  await api.post('/api/auth/accept-invite', { linkToken, joinPass }, { skipAuthRecovery: true })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** The bridge code of a failed request: top-level `response.data.code` or `response.data.error.message.code`. */
export function getAuthBridgeCode(error: unknown): AuthBridgeErrorCode | undefined {
  const data = asRecord(asRecord(asRecord(error)?.response)?.data)
  if (!data) return undefined
  const nested = asRecord(asRecord(data.error)?.message)?.code
  for (const candidate of [data.code, nested]) {
    if (typeof candidate === 'string' && AUTH_BRIDGE_CODES.has(candidate)) return candidate as AuthBridgeErrorCode
  }
  return undefined
}

// ---------------------------------------------------------------------------
// MFA (opaque ticket, ALY-225 D-01(b)). The ticket is never logged or persisted by these functions.
// ---------------------------------------------------------------------------

export interface MfaEnrollResult {
  factorId: string
  secret: string
  uri: string
  qrCode?: string
}

export interface MfaFactor {
  id: string
  type: string
  status: string
  friendlyName?: string
}

export interface MfaTokens {
  accessToken: string
  refreshToken: string
  /** Instead of the tokens: a one-time pass to join with the invite link that was sent along (ALY-332 AC-18). */
  joinPass?: string
  [key: string]: unknown
}

const TICKET_HEADER = 'x-mfa-ticket'

function payloadOf<T>(response: { data?: unknown }): T {
  const body = response.data as { data?: unknown } | null | undefined
  return (body?.data ?? body) as T
}

/** Enrolls a TOTP factor (setup ticket; reusable). */
export async function mfaEnroll(ticket: string): Promise<MfaEnrollResult> {
  return payloadOf(await api.post('/api/auth/mfa/enroll', { mfaTicket: ticket }))
}

/** Verifies the first code of the new factor (setup ticket; reusable, marks the ticket aal2). */
export async function mfaVerifyEnrollment(ticket: string, factorId: string, code: string): Promise<void> {
  await api.post('/api/auth/mfa/verify-enrollment', { mfaTicket: ticket, factorId, code })
}

/** Verifies a code with a login_mfa or sudo ticket; `factorId` defaults server-side to the verified TOTP factor. */
export async function mfaVerify(ticket: string, code: string, factorId?: string): Promise<void> {
  const body = factorId === undefined ? { mfaTicket: ticket, code } : { mfaTicket: ticket, code, factorId }
  await api.post('/api/auth/mfa/verify', body)
}

/** Lists the user's factors (setup or sudo ticket), through the header so the ticket never reaches a URL. */
export async function mfaFactors(ticket: string): Promise<MfaFactor[]> {
  const result = payloadOf<{ factors?: MfaFactor[] }>(await api.get('/api/auth/mfa/factors', { headers: { [TICKET_HEADER]: ticket } }))
  return result?.factors ?? []
}

/** Removes a factor (a verified one needs a prior successful verify on the same ticket). */
export async function mfaUnenroll(ticket: string, factorId: string): Promise<void> {
  await api.delete(`/api/auth/mfa/factors/${encodeURIComponent(factorId)}`, { headers: { [TICKET_HEADER]: ticket } })
}

/**
 * Consumes an aal2 login_mfa or setup ticket and returns the login payload (API session tokens, or only a `joinPass`
 * for a person who came with an invite link and has no open organization). Sent with credentials: the browser keeps the
 * mark of a known device that comes with a complete sign-in.
 */
export async function mfaComplete(ticket: string, inviteLinkToken?: string): Promise<MfaTokens> {
  const body = inviteLinkToken === undefined ? { mfaTicket: ticket } : { mfaTicket: ticket, inviteLinkToken }
  return payloadOf(await api.post('/api/auth/mfa/complete', body, { withCredentials: true }))
}

/** Step-up start for the signed-in user (bearer): returns a `sudo` ticket. */
export async function mfaSudoStart(): Promise<string> {
  return payloadOf<{ mfaTicket: string }>(await api.post('/api/auth/mfa/sudo-start')).mfaTicket
}

/** Consumes an aal2 sudo ticket and returns new API tokens carrying a fresh mfaVerifiedAt. */
export async function mfaSudoVerify(ticket: string): Promise<MfaTokens> {
  return payloadOf(await api.post('/api/auth/mfa/sudo-verify', { mfaTicket: ticket }))
}

/**
 * Setup session (bearer): returns a `setup` ticket. Without a password the API wants a fresh confirmation instead and
 * answers REAUTH_REQUIRED when there is none. Any legacy Supabase fields are dropped.
 */
export async function mfaSetupSession(password?: string): Promise<string> {
  return payloadOf<{ mfaTicket: string }>(await api.post('/api/auth/mfa/setup-session', { password })).mfaTicket
}

// ---------------------------------------------------------------------------
// OAuth (API-owned PKCE flow, ALY-225 contract). The browser only ever sees a one-time `code`.
// ---------------------------------------------------------------------------

export type OAuthProvider = 'google' | 'github'
export type OAuthTarget = 'web' | 'desktop'

export interface OAuthStartInput {
  provider: OAuthProvider
  target: OAuthTarget
  /** S256 challenge, 43 base64url characters. */
  codeChallenge: string
  /** App path the API lands on with `?code=` (web only; the API drops any query of it). */
  redirect?: string
}

/** Login payload of `POST /auth/login`, also returned by the OAuth exchange (incl. the mfaTicket branch). */
export interface OAuthLoginPayload {
  mfaRequired?: boolean
  mfaEnrolled?: boolean
  mfaTicket?: string
  accessToken?: string
  refreshToken?: string
  /** Instead of the tokens: a one-time pass to join with the invite link that was sent along (ALY-332 AC-18). */
  joinPass?: string
  /** Gated access (ALY-248): `queued`, or `terms_required` with the intent for the terms step. */
  outcome?: 'queued' | 'terms_required'
  message?: string
  intent?: string
  email?: string
  name?: string
  termsVersion?: string
  privacyVersion?: string
  [key: string]: unknown
}

/** The API start URL (same base as `api`: VITE_API_URL or the page origin through the dev proxy). */
export function oauthStartUrl(input: OAuthStartInput): string {
  const query = new URLSearchParams({ target: input.target, code_challenge: input.codeChallenge })
  if (input.redirect !== undefined) query.set('redirect', input.redirect)
  const base = import.meta.env.VITE_API_URL || ''
  return `${base}/api/auth/oauth/${input.provider}/start?${query.toString()}`
}

/** Redeems the one-time code with the PKCE verifier (single use; a wrong verifier burns the code). */
export async function oauthExchange(input: {
  code: string
  codeVerifier: string
  /** The invite link the person came with (ALY-332). */
  inviteLinkToken?: string
}): Promise<OAuthLoginPayload> {
  const { code, codeVerifier, inviteLinkToken } = input
  const body = inviteLinkToken === undefined ? { code, codeVerifier } : { code, codeVerifier, inviteLinkToken }
  return payloadOf(await api.post('/api/auth/oauth/exchange', body))
}
