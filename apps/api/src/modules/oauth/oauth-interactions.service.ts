import { BadRequestException, ForbiddenException, HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { json } from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import type { Interaction } from 'oidc-provider';
import { IdentityForConsentService } from './identity-for-consent.service.js';
import { OAuthGrantRepository } from './infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from './infrastructure/oauth-transaction.service.js';
import { loadOidcProvider } from './infrastructure/oidc-provider-loader.js';
import { OAuthProviderService } from './oauth-provider.service.js';
import { SupabaseService } from '../../access/supabase/supabase.service.js';
import { hasVerifiedSecondFactor, stepUpRefusal } from '../../access/permissions/step-up.js';
import { OAuthSigningKeysService } from './oauth-signing-keys.service.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import type { LoggedRequest } from '../../common/logging/redact-sensitive.js';

export interface ConsentInteractionView {
  interaction_uid: string;
  client: { id: string; display_name: string };
  redirect_host: string;
  resource: string;
  scopes: string[];
  eligible_tenants: Array<{ id: string; name: string; mfa_required: boolean }>;
  expires_at: string;
  csrf_token: string;
}

// WHATWG hostname of the authorization request's redirect URI, shown on consent so the user can see where the
// code goes. Userinfo is not part of it ("https://good.com@evil.com" is "evil.com"), IPv6 keeps its brackets,
// punycode is as parsed, and a custom scheme without a host gives "" (ALY-98.8, D-06).
export function redirectHostOf(redirectUri: unknown): string {
  if (typeof redirectUri !== 'string') return '';
  try {
    return new URL(redirectUri).hostname;
  } catch {
    return '';
  }
}

export type ConsentDecision = { decision: 'approve'; tenant_id: string; csrf_token: string } | { decision: 'deny'; csrf_token: string };

type InteractionParams = { uid: string };
type InteractionRequest = Request<InteractionParams>;

@Injectable()
export class OAuthInteractionsService {
  constructor(
    private readonly providerService: OAuthProviderService,
    private readonly identity: IdentityForConsentService,
    private readonly grants: OAuthGrantRepository,
    private readonly tx: OAuthTransactionService,
    private readonly keys: OAuthSigningKeysService,
    private readonly supabase: SupabaseService,
  ) {}

  mount(app: Express): void {
    const base = '/oauth/v2/interactions/:uid';
    const cors = (req: Request, res: Response, next: NextFunction) => {
      const request: LoggedRequest = req;
      const requestContext = { method: req.method, url: typeof req.route?.path === 'string' ? req.route.path : base };
      res.once('finish', () => LoggerService.logInfo('OAuth interaction completed', { correlationId: request.correlationId, requestId: request.requestId, request: requestContext, response: { statusCode: res.statusCode } }));
      res.setHeader('Cache-Control', 'no-store');
      res.vary('Origin');
      const origin = req.get('Origin');
      if ((origin && origin !== this.keys.config.frontendOrigin) || (req.method === 'POST' && origin !== this.keys.config.frontendOrigin)) {
        res.status(403).json({ error: 'origin_forbidden' });
        return;
      }
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', this.keys.config.frontendOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      }
      if (req.method === 'OPTIONS') { res.status(204).end(); return; }
      next();
    };
    app.options(`${base}/details`, cors);
    app.options(`${base}/decision`, cors);
    app.get<InteractionParams>(base, cors, async (req, res) => {
      try {
        await this.interaction(req, res);
        res.redirect(303, `${this.keys.config.frontendOrigin}/hq/oauth/consent?interaction_uid=${encodeURIComponent(req.params.uid)}`);
      } catch (error) { await this.respondError(error, res); }
    });
    app.get<InteractionParams>(`${base}/details`, cors, async (req, res) => {
      try { res.json(await this.details(req, res)); }
      catch (error) { await this.respondError(error, res); }
    });
    app.post<InteractionParams>(`${base}/decision`, cors, (req, res, next) => {
      if (!req.is('application/json')) { res.status(400).json({ error: 'invalid_request' }); return; }
      next();
    }, json({ limit: '16kb' }), async (req, res) => {
      try { res.json(await this.decide(req, res)); }
      catch (error) { await this.respondError(error, res); }
    });
    app.use('/oauth/v2/interactions', (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (error instanceof SyntaxError) { res.status(400).json({ error: 'invalid_request' }); return; }
      if (error && typeof error === 'object' && 'type' in error && error.type === 'entity.too.large') { res.status(413).json({ error: 'invalid_request' }); return; }
      void this.respondError(error, res);
    });
  }

  private async interaction(req: InteractionRequest, res: Response): Promise<Interaction> {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(req.params.uid)) throw new BadRequestException('interaction_invalid');
    const provider = await this.providerService.getProvider();
    const interaction = await provider.interactionDetails(req, res);
    if (interaction.uid !== req.params.uid || !interaction.exp || interaction.exp * 1000 <= Date.now()) throw new BadRequestException('interaction_invalid');
    return interaction;
  }

  private requestedAccess(interaction: Interaction) {
    const resource = interaction.params.resource;
    const scope = interaction.params.scope;
    if (typeof resource !== 'string' || !this.keys.config.resources.includes(resource)) throw new BadRequestException('invalid_target');
    if (typeof scope !== 'string') throw new BadRequestException('invalid_scope');
    const scopes = scope.split(' ').filter(Boolean);
    if (!scopes.includes('mcp:tools') || scopes.some(value => !['mcp:tools', 'openid', 'offline_access'].includes(value))) throw new BadRequestException('invalid_scope');
    const clientId = interaction.params.client_id;
    if (typeof clientId !== 'string') throw new BadRequestException('interaction_invalid');
    return { resource, scopes, clientId };
  }

  async details(req: InteractionRequest, res: Response): Promise<ConsentInteractionView> {
    const identity = await this.identity.authenticate(req.get('Authorization') ?? '');
    return this.tx.run(async () => {
      const interaction = await this.interaction(req, res);
      const { resource, scopes, clientId } = this.requestedAccess(interaction);
      const provider = await this.providerService.getProvider();
      const client = await provider.Client.find(clientId);
      if (!client || !client.grantTypeAllowed('refresh_token')) throw new BadRequestException('durable_client_required');
      const metadata = client.metadata();
      const tenants = await this.tx.query<{ id: string; name: string; mfa_required: boolean }>(`SELECT t.id,t.name,t.mfa_required FROM tenants t
        JOIN tenant_users membership ON membership.tenant_id=t.id
        WHERE membership.user_id=$1 AND membership.status='active' AND t.status='active' ORDER BY t.name,t.id`, [identity.userId]);
      const csrf = randomBytes(32).toString('base64url');
      await this.grants.bindInteraction(interaction.uid, identity.userId, createHash('sha256').update(csrf).digest('hex'));
      return { interaction_uid: interaction.uid, client: { id: clientId, display_name: typeof metadata.client_name === 'string' ? metadata.client_name.slice(0, 200) : clientId }, redirect_host: redirectHostOf(interaction.params.redirect_uri), resource, scopes, eligible_tenants: tenants.rows, expires_at: new Date(interaction.exp! * 1000).toISOString(), csrf_token: csrf };
    });
  }

  async decide(req: InteractionRequest, res: Response): Promise<{ redirect_uri: string }> {
    const body: unknown = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('decision' in body) || !('csrf_token' in body) || typeof body.csrf_token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.csrf_token)) throw new BadRequestException('invalid_request');
    if (body.decision !== 'approve' && body.decision !== 'deny') throw new BadRequestException('invalid_request');
    const allowed = body.decision === 'approve' ? ['decision', 'csrf_token', 'tenant_id'] : ['decision', 'csrf_token'];
    if (Object.keys(body).some(key => !allowed.includes(key))) throw new BadRequestException('invalid_request');
    const tenantId = 'tenant_id' in body ? body.tenant_id : undefined;
    if (body.decision === 'approve' && (typeof tenantId !== 'string' || !tenantId || Buffer.byteLength(tenantId) > 256)) throw new BadRequestException('invalid_request');
    const identity = await this.identity.authenticate(req.get('Authorization') ?? '');
    const csrfHash = createHash('sha256').update(body.csrf_token).digest('hex');
    // Approving a tool needs a code of the last 2 hours, by the rule of the sensitive actions (ALY-337 BR-04)
    const needsCode = (rule: { anyTenantMfaRequired: boolean; hasSecondFactor: boolean }) =>
      stepUpRefusal({ principal: 'jwt', mfaVerifiedAt: identity.mfaVerifiedAt, ...rule }, null) !== null;
    // Read before the transaction, so a slow provider holds no database connection, and only without a recent code
    const secondFactor = body.decision === 'approve' && needsCode({ anyTenantMfaRequired: true, hasSecondFactor: true })
      ? await this.readSecondFactor(identity.userId)
      : false;
    return this.tx.run(async () => {
      const interaction = await this.interaction(req, res);
      const { resource, scopes, clientId } = this.requestedAccess(interaction);
      const provider = await this.providerService.getProvider();
      const client = await provider.Client.find(clientId);
      if (!client || !client.grantTypeAllowed('refresh_token')) throw new BadRequestException('durable_client_required');
      if (body.decision === 'approve') {
        // The organizations a sign-in serves (identity-context.ts); only an active one can be connected
        const memberships = await this.tx.query<{ id: string; status: string; mfa_required: boolean }>(`SELECT t.id,t.status,t.mfa_required FROM tenants t JOIN tenant_users membership ON membership.tenant_id=t.id
          WHERE t.status IN ('active','trial','expired') AND membership.user_id=$1 AND membership.status='active'`, [identity.userId]);
        if (!memberships.rows.some(tenant => tenant.id === tenantId && tenant.status === 'active')) throw new ForbiddenException('membership_required');
        const anyTenantMfaRequired = memberships.rows.some(tenant => tenant.mfa_required);
        if (needsCode({ anyTenantMfaRequired, hasSecondFactor: secondFactor === true })) throw new ForbiddenException('mfa_required');
        if (secondFactor === 'unreadable') throw new ServiceUnavailableException('temporarily_unavailable');
      }
      await this.grants.consumeInteractionDecision(interaction.uid, identity.userId, csrfHash);
      let redirect: string;
      if (body.decision === 'deny') {
        redirect = await provider.interactionResult(req, res, { error: 'access_denied' }, { mergeWithLastSubmission: false });
      } else {
        const grant = new provider.Grant({ accountId: identity.userId, clientId });
        grant.addResourceScope(resource, 'mcp:tools');
        const oidcScopes = scopes.filter(scope => scope === 'openid' || scope === 'offline_access').join(' ');
        if (oidcScopes) grant.addOIDCScope(oidcScopes);
        // Upstream Grant.save forwards ttl to BaseModel, but its type omits the argument.
        const saveGrant = grant.save as (ttl: number) => Promise<string>;
        const id = await saveGrant.call(grant, 7776000);
        const stored = await provider.Grant.find(id);
        if (!stored) throw new Error('Saved grant is unavailable');
        const request: LoggedRequest = req;
        this.tx.setActor({ userId: identity.userId, correlationId: request.correlationId ?? '', reason: 'user_request' });
        await this.grants.create({ id, userId: identity.userId, tenantId: String(tenantId), clientId, resource, scopes: ['mcp:tools'], createdAt: new Date(stored.iat * 1000), expiresAt: new Date(stored.exp! * 1000), revokedAt: null, revokedBy: null, revokeReason: null });
        redirect = await provider.interactionResult(req, res, { login: { accountId: identity.userId, ts: identity.authTime, acr: identity.assurance, amr: identity.assurance === 'aal2' ? ['mfa'] : undefined, remember: false }, consent: { grantId: id } }, { mergeWithLastSubmission: false });
      }
      return { redirect_uri: redirect };
    });
  }

  /** A failed reading is not "no factor": it stops an approval that no other rule stops (ALY-337 AC-07). */
  private async readSecondFactor(userId: string): Promise<boolean | 'unreadable'> {
    try {
      return hasVerifiedSecondFactor(await this.supabase.listMfaFactors(userId));
    } catch {
      return 'unreadable';
    }
  }

  private async respondError(error: unknown, res: Response): Promise<void> {
    const { errors } = await loadOidcProvider();
    if (error instanceof errors.SessionNotFound) { res.status(400).json({ error: 'interaction_invalid' }); return; }
    if (error instanceof HttpException && error.getStatus() < 500) {
      const code = ['interaction_invalid', 'invalid_target', 'invalid_scope', 'invalid_request', 'durable_client_required', 'membership_required', 'mfa_required'].includes(error.message) ? error.message : 'invalid_identity';
      res.status(error.getStatus()).json({ error: code });
      return;
    }
    res.status(503).json({ error: 'temporarily_unavailable' });
  }
}
