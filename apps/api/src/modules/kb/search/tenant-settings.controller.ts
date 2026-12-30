import { Body, Controller, Get, Put, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbEmbeddingsSetting } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbEmbeddingsSettingDto } from "./dto/embeddings-setting.dto.js";
import { KbTenantSettingsService } from "./tenant-settings.service.js";

/**
 * `embeddingsSetting` and `updateEmbeddingsSetting` rows of `KB_ROUTES` (ALY-48 AC-05, D-115; not
 * delegated to the MCP). Same guard stack as the usage controller, no Require* / TeamScoped: the
 * tenant-admin check is the service's. The tenant comes from the principal only, never from the body.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbTenantSettingsController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly settings: KbTenantSettingsService,
  ) {}

  @Get("settings/embeddings")
  @SecureByTenantId()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: "Whether knowledge base embeddings are enabled for the tenant (tenant admins only)" })
  @ApiResponse({ status: 200, description: "embeddings_enabled; true when never set" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller is not a tenant administrator" })
  async get(@Request() req: any): Promise<KbEmbeddingsSetting> {
    const principal = await this.principals.fromRequest(req);
    return this.settings.embeddings(principal);
  }

  @Put("settings/embeddings")
  @SecureByTenantId()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: "Enable or disable knowledge base embeddings for the tenant (tenant admins only)" })
  @ApiResponse({ status: 200, description: "The stored setting; a disable also nulls the tenant's stored vectors" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED: enabled must be a boolean" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller is not a tenant administrator" })
  async update(@Request() req: any, @Body() body: KbEmbeddingsSettingDto): Promise<KbEmbeddingsSetting> {
    const principal = await this.principals.fromRequest(req);
    return this.settings.updateEmbeddings(principal, { enabled: body.enabled });
  }
}
