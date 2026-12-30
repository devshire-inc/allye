import { z } from 'zod'
import { maySend } from '@/lib/session-takeover'
import api from './api'

const interactionSchema = z.object({
  interaction_uid: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  client: z.object({ id: z.string().min(1), display_name: z.string() }),
  resource: z.string().url(),
  scopes: z.array(z.string()),
  eligible_tenants: z.array(z.object({ id: z.string().min(1), name: z.string(), mfa_required: z.boolean() })),
  expires_at: z.string().datetime(),
  csrf_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  redirect_host: z.string().default(''),
})

export type ConsentInteractionView = z.infer<typeof interactionSchema>
export type ConsentDecision = { decision: 'approve'; tenant_id: string; csrf_token: string } | { decision: 'deny'; csrf_token: string }

const grantSchema = z.object({
  id: z.string().min(1).max(256),
  clientId: z.string().min(1),
  clientName: z.string().min(1),
  tenantId: z.string().min(1),
  tenantName: z.string().min(1),
  resource: z.string().url(),
  scopes: z.array(z.string().min(1)),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
})

const grantsPageSchema = z.object({
  items: z.array(grantSchema),
  nextCursor: z.string().min(1).max(1024).nullable(),
})

const grantsEnvelopeSchema = z.object({ data: grantsPageSchema })

export type OAuthGrant = z.infer<typeof grantSchema>
export type OAuthGrantsPage = z.infer<typeof grantsPageSchema>
export type OAuthGrantListOptions = {
  tenantId?: string
  cursor?: string
  limit?: number
}

const messages: Record<string, string> = {
  interaction_invalid: 'This authorization request expired or was already used. Start a new connection in your application.',
  invalid_identity: 'Sign in again to continue this authorization.',
  mfa_required: 'Verify your identity with two-factor authentication before approving this tenant.',
  membership_required: 'You no longer have access to that tenant. Choose another tenant or contact an administrator.',
  durable_client_required: 'This application does not support the refresh tokens required for a durable connection.',
  temporarily_unavailable: 'Authorization is temporarily unavailable. Your existing connections are unchanged. Try again.',
}

export class OAuthInteractionError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(messages[code] ?? 'The authorization request could not be completed. Try again.')
  }
}

export class OAuthGrantsError extends Error {
  constructor(message = 'Connected applications are temporarily unavailable. Try again.') {
    super(message)
  }
}

function issuerUrl(): string {
  const configured = import.meta.env.VITE_OAUTH_ISSUER_URL
  if (!configured) throw new OAuthInteractionError(503, 'temporarily_unavailable')
  const issuer = new URL(configured)
  if (issuer.pathname !== '/oauth/v2' || issuer.username || issuer.password || issuer.search || issuer.hash || (issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(issuer.hostname)))) throw new OAuthInteractionError(503, 'temporarily_unavailable')
  return issuer.href
}

class OAuthService {
  private async interactionRequest(uid: string, action: 'details' | 'decision', decision?: ConsentDecision): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(uid)) throw new OAuthInteractionError(400, 'interaction_invalid')
    const token = localStorage.getItem('access_token')
    if (!token || !maySend(token)) throw new OAuthInteractionError(401, 'invalid_identity')
    let response: Response
    try {
      response = await fetch(`${issuerUrl()}/interactions/${uid}/${action}`, {
        method: decision ? 'POST' : 'GET', credentials: 'include',
        headers: { Authorization: `Bearer ${token}`, ...(decision ? { 'Content-Type': 'application/json' } : {}) },
        ...(decision ? { body: JSON.stringify(decision) } : {}),
      })
    } catch { throw new OAuthInteractionError(503, 'temporarily_unavailable') }
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const code = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : 'temporarily_unavailable'
      throw new OAuthInteractionError(response.status, code)
    }
    return body
  }

  async getConsentInteraction(uid: string): Promise<ConsentInteractionView> {
    const parsed = interactionSchema.safeParse(await this.interactionRequest(uid, 'details'))
    if (!parsed.success || parsed.data.interaction_uid !== uid) throw new OAuthInteractionError(503, 'temporarily_unavailable')
    return parsed.data
  }

  async decideConsent(uid: string, decision: ConsentDecision): Promise<{ redirect_uri: string }> {
    const parsed = z.object({ redirect_uri: z.string().url() }).safeParse(await this.interactionRequest(uid, 'decision', decision))
    if (!parsed.success) throw new OAuthInteractionError(503, 'temporarily_unavailable')
    const redirect = new URL(parsed.data.redirect_uri)
    if (redirect.origin !== new URL(issuerUrl()).origin || redirect.username || redirect.password || !/^\/oauth\/v2\/authorize\/[A-Za-z0-9_-]+$/.test(redirect.pathname)) throw new OAuthInteractionError(503, 'temporarily_unavailable')
    return { redirect_uri: redirect.href }
  }

  async listGrants(options: OAuthGrantListOptions = {}): Promise<OAuthGrantsPage> {
    const parsedOptions = z.object({
      tenantId: z.string().min(1).max(256).optional(),
      cursor: z.string().min(1).max(1024).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).safeParse(options)
    if (!parsedOptions.success) throw new OAuthGrantsError('The connected applications request is invalid.')

    const response = await api.get<unknown>('/api/oauth/grants', { params: parsedOptions.data })
    const parsed = grantsEnvelopeSchema.safeParse(response.data)
    if (!parsed.success) throw new OAuthGrantsError()
    return parsed.data.data
  }

  async revokeGrant(grantId: string): Promise<void> {
    const parsedId = z.string().min(1).max(256).safeParse(grantId)
    if (!parsedId.success) throw new OAuthGrantsError('The selected connection is invalid.')
    const response = await api.delete(`/api/oauth/grants/${encodeURIComponent(parsedId.data)}`)
    if (response.status !== 204) throw new OAuthGrantsError('Revocation could not be confirmed. Refresh the connections or try again.')
  }
}

export const oauthService = new OAuthService()
