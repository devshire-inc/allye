import { HttpException, Injectable } from '@nestjs/common';
import { AuthBoundaryError, mcpAuthUnavailable } from '../../common/http/auth-boundary-error.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { OAuthGrantRecord, ServicePrincipal } from '../../modules/oauth/oauth-contracts.js';
import { OAuthGrantRepository } from '../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { OAuthSigningKeysService } from '../../modules/oauth/oauth-signing-keys.service.js';
import { isMcpDelegationRouteAllowed } from './mcp-delegation-routes.js';

export interface McpDelegatedPrincipal {
  userId: string;
  tenantId: string;
  grantId: string;
  clientId: string;
  resource: string;
  scopes: string[];
  teamId?: string;
  teamIds: string[];
  isMcpDelegation: true;
}

export interface McpGrantActivity {
  principal: McpDelegatedPrincipal;
  expiresAt: Date;
}

export interface McpDelegationResolveInput {
  authorization: string;
  grantId: string;
  resource: string;
  requestedTeamId?: string;
  method: string;
  route: string;
}

export interface McpVerifiedDelegationInput {
  servicePrincipal: ServicePrincipal;
  grantId: string;
  resource: string;
  requestedTeamId?: string;
  method: string;
  route: string;
  requestId?: string;
}

interface CheckInput {
  servicePrincipal: ServicePrincipal;
  grantId: string;
  resource: string;
  requestId?: string;
}

@Injectable()
export class McpDelegationService {
  constructor(
    private readonly signingKeys: OAuthSigningKeysService,
    private readonly grants: OAuthGrantRepository,
    private readonly prisma: PrismaService,
  ) {}

  isCandidate(authorization: unknown, headers: Record<string, unknown>): boolean {
    if (headers['x-allye-grant-id'] !== undefined || headers['x-allye-mcp-resource'] !== undefined) return true;
    if (typeof authorization !== 'string') return false;
    const token = /^Bearer (.+)$/i.exec(authorization)?.[1];
    if (!token) return false;
    const [encodedHeader, encodedClaims] = token.split('.', 3);
    try {
      const header: unknown = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
      if (this.hasStringProperty(header, 'typ') && header.typ === 'at+jwt') return true;
    } catch {
      // An independently recognizable issuer still selects the boundary.
    }
    try {
      if (!encodedClaims) return false;
      const claims: unknown = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8'));
      return this.hasStringProperty(claims, 'iss') && claims.iss === this.signingKeys.config.issuer;
    } catch {
      return false;
    }
  }

  authenticateService(authorization: string): ServicePrincipal {
    const principal = this.signingKeys.verifyServiceBearer(authorization);
    this.requireServicePrincipal(principal);
    return principal;
  }

  async resolve(input: McpDelegationResolveInput): Promise<McpDelegatedPrincipal> {
    const servicePrincipal = this.authenticateService(input.authorization);
    return this.resolveVerified({ ...input, servicePrincipal });
  }

  async resolveVerified(input: McpVerifiedDelegationInput): Promise<McpDelegatedPrincipal> {
    if (!isMcpDelegationRouteAllowed({ method: input.method, route: input.route })) {
      throw new AuthBoundaryError('MCP_FORBIDDEN');
    }
    const result = await this.resolveGrant(input.servicePrincipal, input.grantId, input.resource, input.requestedTeamId, input.requestId);
    return result.principal;
  }

  checkGrant(input: CheckInput): Promise<McpGrantActivity> {
    return this.resolveGrant(input.servicePrincipal, input.grantId, input.resource, undefined, input.requestId);
  }

  private async resolveGrant(
    servicePrincipal: ServicePrincipal,
    grantId: string,
    resource: string,
    requestedTeamId?: string,
    requestId?: string,
  ): Promise<McpGrantActivity> {
    this.requireServicePrincipal(servicePrincipal);
    this.requireIdentifier(grantId, 'MCP_GRANT_INVALID');
    if (requestedTeamId !== undefined) this.requireIdentifier(requestedTeamId, 'MCP_FORBIDDEN');
    if (!this.signingKeys.config.resources.includes(resource)) {
      throw new AuthBoundaryError('MCP_GRANT_INVALID');
    }

    const grant = await this.requireActiveGrant(grantId, requestId);
    if (grant.resource !== resource) throw new AuthBoundaryError('MCP_GRANT_INVALID');
    if (!grant.scopes.includes('mcp:tools')) throw new AuthBoundaryError('MCP_INSUFFICIENT_SCOPE');

    const teamIds = await this.loadActiveIdentity(grant, requestId);
    if (requestedTeamId !== undefined && !teamIds.includes(requestedTeamId)) {
      throw new AuthBoundaryError('MCP_FORBIDDEN');
    }
    const teamId = requestedTeamId ?? (teamIds.length === 1 ? teamIds[0] : undefined);
    return {
      principal: {
        userId: grant.userId,
        tenantId: grant.tenantId,
        grantId: grant.id,
        clientId: grant.clientId,
        resource: grant.resource,
        scopes: [...grant.scopes],
        ...(teamId !== undefined && { teamId }),
        teamIds,
        isMcpDelegation: true,
      },
      expiresAt: grant.expiresAt,
    };
  }

  private requireServicePrincipal(principal: ServicePrincipal): void {
    const config = this.signingKeys.config;
    if (principal.clientId !== config.serviceClientId || principal.resource !== config.internalResource ||
        principal.scopes.length !== 1 || principal.scopes[0] !== 'mcp:delegate' ||
        principal.expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new AuthBoundaryError('MCP_SERVICE_UNAUTHORIZED');
    }
  }

  private requireIdentifier(value: string, code: 'MCP_GRANT_INVALID' | 'MCP_FORBIDDEN'): void {
    if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 256 ||
        value.trim() !== value || /[\x00-\x20\x7f,]/.test(value)) {
      throw new AuthBoundaryError(code);
    }
  }

  private async requireActiveGrant(grantId: string, requestId?: string): Promise<OAuthGrantRecord> {
    try {
      return await this.grants.requireActive(grantId);
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof HttpException && error.getStatus() === 401) {
        throw new AuthBoundaryError('MCP_GRANT_INVALID');
      }
      throw mcpAuthUnavailable('mcp_delegation.require_active_grant', error, requestId);
    }
  }

  private async loadActiveIdentity(grant: OAuthGrantRecord, requestId?: string): Promise<string[]> {
    try {
      const identity = await this.prisma.user.findUnique({
        where: { id: grant.userId },
        select: {
          status: true,
          tenant_users: {
            where: { tenant_id: grant.tenantId },
            select: { status: true, tenant: { select: { status: true } } },
          },
          team_members: {
            where: {
              team: {
                tenant_id: grant.tenantId,
                deleted_at: null,
              },
            },
            select: { team_id: true },
          },
        },
      });
      if (!identity || identity.status !== 'active') throw new AuthBoundaryError('MCP_GRANT_INVALID');
      const membership = identity.tenant_users[0];
      if (!membership || membership.status !== 'active' || membership.tenant.status !== 'active') {
        throw new AuthBoundaryError('MCP_FORBIDDEN');
      }
      return identity.team_members.map(member => member.team_id);
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      throw mcpAuthUnavailable('mcp_delegation.load_active_identity', error, requestId);
    }
  }

  private hasStringProperty(value: unknown, property: string): value is Record<string, string> {
    return typeof value === 'object' && value !== null && property in value && typeof Reflect.get(value, property) === 'string';
  }
}
