import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { AuthBoundaryError } from '../../../common/http/auth-boundary-error.js';
import { McpGrantCheckController } from '../../../modules/oauth/mcp-grant-check.controller.js';
import { McpDelegationService } from '../mcp-delegation.service.js';
import { isMcpDelegationRouteAllowed, registeredRouteFor } from '../mcp-delegation-routes.js';
import type { LoggedRequest } from '../../../common/logging/redact-sensitive.js';
import { readSingleHeader, rejectForgedDelegationIdentity, type McpBoundaryRequest } from './mcp-request-boundary.js';

@Injectable()
export class McpDelegationGuard implements CanActivate {
  constructor(private readonly delegation: McpDelegationService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getClass() === McpGrantCheckController &&
        context.getHandler() === McpGrantCheckController.prototype.check) {
      return true;
    }

    const request = context.switchToHttp().getRequest<McpBoundaryRequest>();
    const authorization = request.headers.authorization;
    let candidate = this.delegation.isCandidate(authorization, request.headers);
    if (!candidate) {
      // Node exposes only the first Authorization header in request.headers.
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        if (request.rawHeaders[index].toLowerCase() === 'authorization' &&
            request.rawHeaders[index + 1] !== authorization &&
            this.delegation.isCandidate(request.rawHeaders[index + 1], request.headers)) {
          candidate = true;
          break;
        }
      }
    }
    if (!candidate) return true;

    const serviceAuthorization = readSingleHeader(request, 'authorization', {
      required: true,
      code: 'MCP_SERVICE_UNAUTHORIZED',
    });
    const servicePrincipal = this.delegation.authenticateService(serviceAuthorization);
    rejectForgedDelegationIdentity(request);
    const registeredRoute = registeredRouteFor(context);
    if (!registeredRoute || request.method !== registeredRoute.method || !isMcpDelegationRouteAllowed(registeredRoute)) {
      throw new AuthBoundaryError('MCP_FORBIDDEN');
    }
    const grantId = readSingleHeader(request, 'x-allye-grant-id', {
      required: true,
      code: 'MCP_GRANT_INVALID',
      maxBytes: 256,
    });
    const resource = readSingleHeader(request, 'x-allye-mcp-resource', {
      required: true,
      code: 'MCP_GRANT_INVALID',
      maxBytes: 2048,
    });
    const requestedTeamId = readSingleHeader(request, 'x-team-id', {
      required: false,
      code: 'MCP_FORBIDDEN',
      maxBytes: 256,
    });
    const principal = await this.delegation.resolveVerified({
      servicePrincipal,
      grantId,
      resource,
      requestedTeamId,
      method: request.method,
      route: registeredRoute.route,
      requestId: (request as McpBoundaryRequest & Pick<LoggedRequest, 'requestId'>).requestId,
    });
    request.mcpDelegation = principal;
    request.user = {
      userId: principal.userId,
      tenantId: principal.tenantId,
      teamId: principal.teamId,
      teamIds: principal.teamIds,
      grantId: principal.grantId,
      clientId: principal.clientId,
      resource: principal.resource,
      scopes: principal.scopes,
      isMcpDelegation: true,
    };
    return true;
  }
}
