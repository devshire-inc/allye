import { Controller, Get, Param, Query, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbSpaceActivity } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbSpaceActivityQueryDto } from "./dto/space-activity-query.dto.js";
import { KbSpaceActivityService } from "./kb-space-activity.service.js";

/**
 * `spaceActivity` of `KB_ROUTES` (ALY-158 BR-07, BR-08): the most recently updated live pages of one
 * space. Same guard stack as the other kb controllers and no `Require*` decorators (D-18): the read
 * policy of the space is applied by the service. Not delegated: the MCP channel answers
 * `MCP_FORBIDDEN` from the global delegation guard (AC-08).
 *
 * Rates: `@Throttle` is a coarse per-IP net, like search; the per-user bound is the `searches` bucket.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbSpaceActivityController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly spaceActivity: KbSpaceActivityService,
  ) {}

  @Get("spaces/:space/activity")
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiOperation({ summary: "Recently updated live pages of a space, with the author, source and mission of their latest version (no content)" })
  @ApiQuery({
    name: "limit",
    required: false,
    description: "Number of pages, 1 to 50 (default 20)",
    schema: { type: "integer", minimum: 1, maximum: 50, default: 20 },
  })
  @ApiResponse({ status: 200, description: "space_id, agent_updates_24h (agent updates in the last 24 hours) and the items, newest update first" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable space, or another user's personal space" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT (rule spaces.invalid_input): limit is not a whole number from 1 to 50, or is repeated" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: searches_per_minute, with Retry-After" })
  async activity(@Request() req: any, @Param("space") space: string, @Query() query: KbSpaceActivityQueryDto): Promise<KbSpaceActivity> {
    const principal = await this.principals.fromRequest(req);
    return this.spaceActivity.activity(principal, space, { limit: query.limit });
  }
}
