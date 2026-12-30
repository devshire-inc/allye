import { HttpException, Injectable } from '@nestjs/common';
import type { Express } from 'express';
import type { Configuration, Provider } from 'oidc-provider';
import { EncryptionService } from '../../common/security/encryption.service.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { safeRequestPath } from '../../common/logging/redact-sensitive.js';
import { OAuthTransactionService } from './infrastructure/oauth-transaction.service.js';
import type { LoggedRequest } from '../../common/logging/redact-sensitive.js';
import { OAuthGrantRepository } from './infrastructure/oauth-grant.repository.js';
import { createPostgresOidcAdapter } from './infrastructure/postgres-oidc.adapter.js';
import { loadOidcProvider } from './infrastructure/oidc-provider-loader.js';
import { OAuthSigningKeysService } from './oauth-signing-keys.service.js';
const PUBLIC_DISCOVERY_SCOPES = ['openid', 'offline_access', 'mcp:tools'] as const;

@Injectable()
export class OAuthProviderService {
  private provider?: Promise<Provider>;

  constructor(
    private readonly tx: OAuthTransactionService,
    private readonly grants: OAuthGrantRepository,
    private readonly encryption: EncryptionService,
    private readonly keys: OAuthSigningKeysService,
  ) {}

  getProvider(): Promise<Provider> {
    return this.provider ??= this.createProvider();
  }

  private async createProvider(): Promise<Provider> {
    const { Provider, errors, interactionPolicy } = await loadOidcProvider();
    const config = this.keys.config;
    const activeGrant = async (id: string) => {
      try { return await this.grants.requireActive(id); }
      catch (error) {
        if (error instanceof HttpException && error.getStatus() === 401) throw new errors.InvalidGrant('grant is inactive');
        throw error;
      }
    };
    const remaining = (expiresAt: number | undefined) => {
      const ttl = (expiresAt ?? 0) - Math.floor(Date.now() / 1000);
      if (ttl <= 0) throw new errors.InvalidGrant('grant expired');
      return ttl;
    };
    const policy = interactionPolicy.base();
    const consent = policy.get('consent');
    if (!consent) throw new Error('Provider consent policy is unavailable');
    // AS-supported resource scopes are not OIDC identity permissions. Keep the
    // native resource-scope check; restrict only the native OP scope prompt.
    consent.checks.remove('op_scopes_missing');
    consent.checks.add(new interactionPolicy.Check('op_scopes_missing', 'requested identity scopes not granted', ctx => {
      const granted = ctx.oidc.grant?.getOIDCScopeEncountered().split(' ') ?? [];
      return [...ctx.oidc.requestParamOIDCScopes].some(scope => ['openid', 'offline_access'].includes(scope) && !granted.includes(scope));
    }));
    const settings: Configuration = {
      adapter: createPostgresOidcAdapter(this.tx, this.grants, this.encryption),
      jwks: config.jwks,
      cookies: { keys: config.cookieKeys, short: { httpOnly: true, sameSite: 'lax', secure: config.secureCookies }, long: { httpOnly: true, sameSite: 'lax', secure: config.secureCookies } },
      routes: { authorization: '/authorize', token: '/token', registration: '/register', jwks: '/jwks', revocation: '/revoke', introspection: '/introspect' },
      responseTypes: ['code'],
      scopes: ['openid', 'offline_access', 'mcp:tools', 'mcp:delegate'],
      subjectTypes: ['public'],
      clientAuthMethods: ['none', 'client_secret_basic'],
      // This provider version implements S256 only; there is no methods option.
      pkce: { required: () => true },
      features: {
        devInteractions: { enabled: false }, registration: { enabled: true }, registrationManagement: { enabled: false },
        clientCredentials: { enabled: true },
        revocation: { enabled: true, allowedPolicy: (_ctx, client, token) => {
          if (token.clientId === client.clientId) return true;
          if (client.clientAuthMethod === 'none') return false;
          throw new errors.InvalidRequest('client is not authorized to revoke the presented token');
        } },
        introspection: { enabled: true, allowedPolicy: (_ctx, client, token) => token.clientId === client.clientId },
        userinfo: { enabled: false }, rpInitiatedLogout: { enabled: false },
        deviceFlow: { enabled: false }, ciba: { enabled: false }, clientIdMetadataDocument: { enabled: false },
        dPoP: { enabled: false }, pushedAuthorizationRequests: { enabled: false },
        resourceIndicators: {
          enabled: true,
          defaultResource: (_ctx, _client, oneOf) => {
            if (oneOf?.length === 1) return oneOf[0];
            throw new errors.InvalidTarget('one resource is required');
          },
          getResourceServerInfo: (ctx, resource, client) => {
            if (Array.isArray(ctx.oidc.params?.resource)) throw new errors.InvalidTarget('one resource is required');
            const internal = client.clientId === config.serviceClientId;
            if (internal ? resource !== config.internalResource : !config.resources.includes(resource)) throw new errors.InvalidTarget('resource is not permitted');
            return { scope: internal ? 'mcp:delegate' : 'mcp:tools', audience: resource, accessTokenFormat: 'jwt', accessTokenTTL: 3600, jwt: { sign: { alg: 'RS256', kid: config.jwks.keys[0].kid } } };
          },
        },
      },
      clientDefaults: { application_type: 'native', response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none', scope: 'mcp:tools openid offline_access' },
      clients: [{ client_id: config.serviceClientId, client_secret: config.serviceClientSecret, application_type: 'web', grant_types: ['client_credentials'], response_types: [], redirect_uris: [], token_endpoint_auth_method: 'client_secret_basic', scope: 'mcp:delegate' }],
      extraClientMetadata: {
        properties: ['grant_types', 'scope', 'token_endpoint_auth_method', 'jwks_uri', 'sector_identifier_uri'],
        validator: (ctx, key, _value, metadata) => {
          if (key !== 'grant_types') return;
          if (!ctx && metadata.client_id === config.serviceClientId) return;
          const allowedGrants = Array.isArray(metadata.grant_types) && metadata.grant_types.every(grant => ['authorization_code', 'refresh_token'].includes(grant));
          const requestedScopes = typeof metadata.scope === 'string' ? metadata.scope.split(' ').filter(Boolean) : [];
          // Codex copies scopes_supported into DCR. Strip the internal-only scope while
          // retaining the public MCP installation instead of storing excess capability.
          if (requestedScopes.includes('mcp:tools') && requestedScopes.every(scope => ['mcp:tools', 'openid', 'offline_access', 'mcp:delegate'].includes(scope))) {
            metadata.scope = requestedScopes.filter(scope => scope !== 'mcp:delegate').join(' ');
          }
          const allowedScopes = typeof metadata.scope === 'string' && metadata.scope.split(' ').every(scope => ['mcp:tools', 'openid', 'offline_access'].includes(scope));
          const invalid = !allowedGrants
            || !allowedScopes
            || metadata.token_endpoint_auth_method !== 'none'
            || metadata.client_id === config.serviceClientId
            || metadata.jwks_uri !== undefined
            || metadata.sector_identifier_uri !== undefined;
          if (invalid) {
            const description = 'public MCP client metadata is not permitted';
            if (typeof metadata.invalidate === 'function') metadata.invalidate(description);
            throw new errors.InvalidClientMetadata(description);
          }
        },
      },
      interactions: { policy, url: (_ctx, interaction) => `${config.issuer}/interactions/${interaction.uid}` },
      findAccount: async (_ctx, id) => {
        const user = await this.tx.query('SELECT id FROM users WHERE id=$1 AND status=\'active\'', [id]);
        return user.rowCount ? { accountId: id, claims: async () => ({ sub: id }) } : undefined;
      },
      loadExistingGrant: async ctx => {
        const id = ctx.oidc.result?.consent?.grantId;
        if (!id) return undefined;
        const grant = await activeGrant(id);
        if (grant.userId !== ctx.oidc.result?.login?.accountId || grant.clientId !== ctx.oidc.client?.clientId || grant.resource !== ctx.oidc.params?.resource) throw new errors.InvalidGrant('grant binding mismatch');
        return provider.Grant.find(id);
      },
      extraTokenClaims: async (_ctx, token) => {
        if (token.kind === 'ClientCredentials') return undefined;
        const grant = await activeGrant(token.grantId);
        if (grant.userId !== token.accountId || grant.clientId !== token.clientId || grant.resource !== token.aud) throw new errors.InvalidGrant('grant binding mismatch');
        return { tenant_id: grant.tenantId, grant_id: grant.id };
      },
      issueRefreshToken: async (_ctx, client, source) => {
        if (!client.grantTypeAllowed('refresh_token') || !source.grantId) throw new errors.InvalidGrant('durable authorization requires refresh support');
        await activeGrant(source.grantId);
        return true;
      },
      expiresWithSession: () => false,
      rotateRefreshToken: true,
      ttl: { AuthorizationCode: 60, Interaction: 600, Session: 600, AccessToken: 3600, ClientCredentials: 3600, IdToken: 3600,
        Grant: (_ctx, grant) => grant.exp ? remaining(grant.exp) : 7776000,
        RefreshToken: ctx => remaining(ctx.oidc.entities.Grant?.exp),
      },
      revokeGrantPolicy: ctx => {
        this.tx.setActor({ ...this.tx.getActor(), reason: ctx.oidc.entities.RefreshToken?.consumed ? 'refresh_replay' : ctx.path === '/revoke' ? 'client_request' : 'security' });
        return true;
      },
      renderError: (ctx, _out, error) => { ctx.type = 'application/json'; ctx.body = { error: error instanceof errors.OIDCProviderError ? error.error : 'temporarily_unavailable', error_description: 'Authorization request could not be completed' }; },
    };
    const provider = new Provider(config.issuer, settings);
    provider.silent = true;
    provider.proxy = config.secureCookies;
    provider.on('server_error', () => LoggerService.logError('OAuth provider failure'));
    const issuerUrl = new URL(config.issuer);
    provider.use(async (ctx, next) => {
      // The RFC 8414 discovery adapter has no Express baseUrl; Koa's supported
      // mountPath fallback keeps provider-generated endpoint URLs under this issuer.
      ctx.mountPath = issuerUrl.pathname;
      if (new URL(ctx.href).origin !== issuerUrl.origin) {
        ctx.status = 400;
        ctx.body = { error: 'invalid_request' };
        return;
      }
      const mutates = ctx.method !== 'OPTIONS' && /^\/(?:authorize(?:\/|$)|token$|register$|revoke$|interactions(?:\/|$))/.test(ctx.path);
      if (!mutates) {
        await next();
        if (/^\/\.well-known\/(?:oauth-authorization-server|openid-configuration)$/.test(ctx.path)) {
          const body = ctx.body as { scopes_supported?: readonly string[] };
          if (Array.isArray(body?.scopes_supported)) body.scopes_supported = PUBLIC_DISCOVERY_SCOPES;
        }
        return;
      }
      // Express and the correlation middleware own these in-process fields.
      const request = ctx.req as LoggedRequest;
      try {
        await this.tx.run(async () => {
          this.tx.setActor({ userId: null, correlationId: request.correlationId ?? '', reason: ctx.path === '/revoke' ? 'client_request' : 'security' });
          await next();
          if (ctx.status >= 500) this.tx.markOperationalFailure();
          return ctx.status;
        }, status => status < 400 || (status === 400 && typeof ctx.body === 'object' && ctx.body !== null && 'error' in ctx.body && ctx.body.error === 'invalid_grant' && this.tx.hasGrantRevocation()));
      } catch {
        ctx.remove('Set-Cookie');
        ctx.remove('Location');
        ctx.status = 503;
        ctx.type = 'application/json';
        ctx.body = { error: 'temporarily_unavailable' };
      }
      LoggerService.logInfo('OAuth request completed', { correlationId: request.correlationId, requestId: request.requestId, service: 'OAuthProviderService', method: ctx.method, request: { method: ctx.method, url: safeRequestPath({ url: `/oauth/v2${ctx.path}` }) }, response: { statusCode: ctx.status } });
    });
    return provider;
  }

  async mount(app: Express): Promise<void> {
    const provider = await this.getProvider();
    const callback = provider.callback();
    app.get('/.well-known/oauth-authorization-server/oauth/v2', (req, res) => {
      req.url = '/.well-known/oauth-authorization-server';
      callback(req, res);
    });
    app.use('/oauth/v2', callback);
  }
}
