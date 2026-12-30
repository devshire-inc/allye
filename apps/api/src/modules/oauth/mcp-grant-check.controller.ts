import { Body, Controller, HttpCode, HttpStatus, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Allow } from 'class-validator';
import { McpDelegationService } from '../../access/permissions/mcp-delegation.service.js';
import { McpServiceGuard } from '../../access/permissions/guards/mcp-service.guard.js';
import { readSingleHeader, type McpBoundaryRequest } from '../../access/permissions/guards/mcp-request-boundary.js';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import type { LoggedRequest } from '../../common/logging/redact-sensitive.js';

class McpGrantCheckDto {
  @Allow()
  grant_id!: string;

  @Allow()
  resource!: string;
}

@ApiTags('internal-mcp')
@ApiBearerAuth()
@Controller('internal/mcp/grants')
@UseGuards(McpServiceGuard)
export class McpGrantCheckController {
  constructor(private readonly delegation: McpDelegationService) {}

  @Post('check')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resolve an active MCP grant for the internal MCP service' })
  @ApiResponse({ status: 200, description: 'Grant is active and bound to the requested resource' })
  @ApiResponse({ status: 401, description: 'Service credential or grant is invalid' })
  @ApiResponse({ status: 403, description: 'Grant scope or membership is insufficient' })
  @ApiResponse({ status: 503, description: 'Authorization dependency unavailable' })
  async check(@Body() body: McpGrantCheckDto, @Request() request: McpBoundaryRequest) {
    if (!request.mcpServicePrincipal) throw new AuthBoundaryError('MCP_SERVICE_UNAUTHORIZED');
    const headerGrantId = readSingleHeader(request, 'x-allye-grant-id', {
      required: false,
      code: 'MCP_GRANT_INVALID',
      maxBytes: 256,
    });
    const headerResource = readSingleHeader(request, 'x-allye-mcp-resource', {
      required: false,
      code: 'MCP_GRANT_INVALID',
      maxBytes: 2048,
    });
    if ((headerGrantId !== undefined && headerGrantId !== body.grant_id) ||
        (headerResource !== undefined && headerResource !== body.resource)) {
      throw new AuthBoundaryError('MCP_GRANT_INVALID');
    }
    const result = await this.delegation.checkGrant({
      servicePrincipal: request.mcpServicePrincipal,
      grantId: body.grant_id,
      resource: body.resource,
      requestId: (request as McpBoundaryRequest & Pick<LoggedRequest, 'requestId'>).requestId,
    });
    const principal = result.principal;
    return {
      grant_id: principal.grantId,
      user_id: principal.userId,
      tenant_id: principal.tenantId,
      client_id: principal.clientId,
      resource: principal.resource,
      scopes: [...principal.scopes],
      expires_at: result.expiresAt.toISOString(),
    };
  }
}
