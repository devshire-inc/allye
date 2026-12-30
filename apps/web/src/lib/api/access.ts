import type { OAuthProvider, OAuthTarget } from '@/lib/api/auth-bridge'
import { api } from '@/services/api'

// Gated-access client (ALY-248, D-21). Success bodies are under {data}; errors are read with
// `readAccessError` (access-errors.ts). Link tokens and intents are never logged or stored here.

function payloadOf<T>(response: { data?: unknown }): T {
  const body = response.data as { data?: unknown } | null | undefined
  return (body?.data ?? body) as T
}

export interface AccessLinkInfo {
  email: string
  termsVersion: string
  privacyVersion: string
}

export interface RedeemAccessInput {
  linkToken: string
  name: string
  password: string
  acceptedTerms: true
  termsVersion: string
  privacyVersion: string
}

export interface CompleteSocialInput {
  intent: string
  acceptedTerms: true
  termsVersion: string
  privacyVersion: string
  name?: string
}

export type CompleteSocialResult = { code: string } | { outcome: 'queued'; message: string }

export interface InviteCodeEntry {
  code: string
  status: 'available' | 'used'
  usedAt: string | null
}

export interface InviteCodes {
  max: number
  codes: InviteCodeEntry[]
}

export async function inspectAccessLink(linkToken: string): Promise<AccessLinkInfo> {
  return payloadOf(await api.post('/api/access/link/inspect', { linkToken }))
}

export async function redeemAccess(input: RedeemAccessInput): Promise<{ created: true; email: string }> {
  return payloadOf(await api.post('/api/access/redeem', input))
}

export interface StartWithLinkQuery {
  code_challenge: string
  target: OAuthTarget
  redirect?: string
}

/**
 * Starts an OAuth flow bound to an access link. Challenge, target and redirect go in the query (as in the GET
 * start), the link token only in the body. `withCredentials` lets the browser keep the `ob_state` cookie the
 * API sets on this response when the API origin differs from the page.
 */
export async function startOAuthWithLink(
  provider: OAuthProvider,
  linkToken: string,
  query: StartWithLinkQuery,
): Promise<{ authorizationUrl: string }> {
  const params: Record<string, string> = { code_challenge: query.code_challenge, target: query.target }
  if (query.redirect !== undefined) params.redirect = query.redirect
  return payloadOf(await api.post(`/api/auth/oauth/${provider}/start-with-link`, { linkToken }, { params, withCredentials: true }))
}

/** Finishes a gated social sign-in on the terms step: a one-time exchange code, or the queued outcome. */
export async function completeSocial(input: CompleteSocialInput): Promise<CompleteSocialResult> {
  return payloadOf(await api.post('/api/access/social/complete', input))
}

export async function getInviteCodes(): Promise<InviteCodes> {
  return payloadOf(await api.get('/api/access/invite-codes'))
}

/** The 202 body is flat ({message}), not in a data envelope. */
export async function redeemInviteCode(input: { code: string; email: string }): Promise<{ message: string }> {
  const response = await api.post('/api/access/invite-code/redeem', input)
  const message = (response.data as { message?: unknown } | null | undefined)?.message
  return { message: typeof message === 'string' ? message : '' }
}
