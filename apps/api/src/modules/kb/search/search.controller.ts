import { Controller, Get, Query, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbSearchResult } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbSearchQueryDto } from "./dto/search-query.dto.js";
import { KbSearchService } from "./search.service.js";

/**
 * `search` row of `KB_ROUTES` (delegated, AC-36). Same guard stack as the other kb controllers and no
 * `Require*` decorators (D-18): the read policy is applied by the service in the order of D-04 and the
 * results are filtered by the caller's readable spaces inside the SQL (BR-01). The query string is
 * never logged (`kbSafeParams` keeps id-shaped route params only).
 *
 * Rates: `@Throttle` is a coarse per-IP net; the per-user bound is the `searches` bucket of the limiter.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbSearchController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly search: KbSearchService,
  ) {}

  @Get("search")
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiOperation({ summary: "Full-text search of the readable knowledge base spaces (the caller's personal pages only on request)" })
  @ApiResponse({ status: 200, description: "Hits with short id, url path, space kind and key, title, stale flag, breadcrumb and snippet" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable or foreign space, project or page scope" })
  @ApiResponse({ status: 422, description: "KB_LIMIT_EXCEEDED (query over 500 characters, limit over 20, more than 500 readable spaces) or KB_INVALID_CONTENT (malformed parameter)" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: searches_per_minute" })
  async searchPages(@Request() req: any, @Query() query: KbSearchQueryDto): Promise<KbSearchResult> {
    const principal = await this.principals.fromRequest(req);
    return this.search.search(principal, {
      q: query.q,
      space: query.space,
      space_kind: query.space_kind,
      project: query.project,
      under_page: query.under_page,
      include_personal: query.include_personal,
      limit: query.limit,
      team_id: query.team_id,
    });
  }
}
