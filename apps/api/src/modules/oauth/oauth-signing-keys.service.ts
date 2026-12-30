import { Injectable } from '@nestjs/common';
import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto';
import { decode, verify } from 'jsonwebtoken';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { loadOAuthV2Config } from './oauth.config.js';
import type { ServicePrincipal } from './oauth-contracts.js';

@Injectable()
export class OAuthSigningKeysService {
  readonly config = loadOAuthV2Config();
  private readonly verificationKeys = new Map<string, KeyObject>();

  constructor() {
    for (const key of this.config.jwks.keys) {
      this.verificationKeys.set(key.kid!, createPublicKey(createPrivateKey({ key: { ...key }, format: 'jwk' })));
    }
  }

  verifyServiceBearer(authorization: string): ServicePrincipal {
    try {
      const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
      if (!match) throw new Error();
      const header = decode(match[1], { complete: true })?.header;
      if (!header || header.alg !== 'RS256' || header.typ !== 'at+jwt' || !header.kid) throw new Error();
      const key = this.verificationKeys.get(header.kid);
      if (!key) throw new Error();
      const claims = verify(match[1], key, { algorithms: ['RS256'], issuer: this.config.issuer, audience: this.config.internalResource });
      if (typeof claims === 'string' || claims.aud !== this.config.internalResource || claims.sub !== this.config.serviceClientId || claims.client_id !== this.config.serviceClientId || claims.scope !== 'mcp:delegate' || typeof claims.exp !== 'number' || typeof claims.iat !== 'number' || claims.exp <= claims.iat || claims.exp - claims.iat > 3600 || typeof claims.jti !== 'string' || !claims.jti || claims.tenant_id !== undefined || claims.grant_id !== undefined || claims.team_id !== undefined) throw new Error();
      return { clientId: this.config.serviceClientId, resource: this.config.internalResource, scopes: ['mcp:delegate'], expiresAt: claims.exp };
    } catch { throw new AuthBoundaryError('MCP_SERVICE_UNAUTHORIZED'); }
  }
}
