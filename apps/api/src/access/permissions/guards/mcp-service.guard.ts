import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { AuthBoundaryError } from '../../../common/http/auth-boundary-error.js';
import { OAuthSigningKeysService } from '../../../modules/oauth/oauth-signing-keys.service.js';
import { readSingleHeader, rejectForgedDelegationIdentity, type McpBoundaryRequest } from './mcp-request-boundary.js';

@Injectable()
export class McpServiceGuard implements CanActivate {
  constructor(private readonly signingKeys: OAuthSigningKeysService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<McpBoundaryRequest>();
    const authorization = readSingleHeader(request, 'authorization', {
      required: true,
      code: 'MCP_SERVICE_UNAUTHORIZED',
    });
    request.mcpServicePrincipal = this.signingKeys.verifyServiceBearer(authorization);
    rejectForgedDelegationIdentity(request);
    if (request.headers['x-team-id'] !== undefined) {
      throw new AuthBoundaryError('MCP_FORBIDDEN');
    }
    return true;
  }
}
