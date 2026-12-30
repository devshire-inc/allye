import { Controller, Get, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbUsage } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbUsageService } from "./kb-usage.service.js";

/**
 * `GET /api/kb/usage` of `KB_ROUTES.usage` (not delegated to the MCP). Same guard stack as the other
 * kb controllers, no Require* / TeamScoped: authorization (tenant admin) is decided by the service.
 * Orphaned personal spaces are listed with `orphaned: true`; this API never reopens them (BR-15, D-127).
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbUsageController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly usage: KbUsageService,
  ) {}

  @Get("usage")
  @SecureByTenantId()
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // aggregate over the whole tenant: 10 per minute
  @ApiOperation({ summary: "Content-free storage usage per space and per member (tenant admins only)" })
  @ApiResponse({ status: 200, description: "Attachment bytes and page counts per space; orphaned personal spaces flagged" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller is not a tenant administrator" })
  async get(@Request() req: any): Promise<KbUsage> {
    const principal = await this.principals.fromRequest(req);
    return this.usage.usage(principal);
  }
}
