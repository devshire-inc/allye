import { Controller, Get, Param, Query, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbBacklinkList, KbSpecPageList } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbLinkListQueryDto } from "./dto/kb-link-list-query.dto.js";
import { KbLinksService } from "./kb-links.service.js";

/**
 * `backlinks` and `specPages` rows of `KB_ROUTES` (both delegated, AC-36). Same guard stack as the
 * other kb controllers and no `Require*` decorators (D-18): the policy is applied in the service in
 * the order of D-04 and the link rows are filtered by the viewer in SQL (AC-29). There is no route
 * that writes a link (D-17): the rows come from the save hook only.
 *
 * Rates: `@Throttle` is a coarse per-IP net; the per-user bound is the in-flight cap of the service.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbLinksController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly links: KbLinksService,
  ) {}

  @Get("pages/:page/backlinks")
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiOperation({ summary: "Pages that link to this page, filtered by the caller's read, with a context snippet of at most 160 characters" })
  @ApiResponse({ status: 200, description: "Items with short id, url path, space kind, title and snippet, and `next_cursor`" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: malformed, unknown, unreadable page or malformed cursor" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: too many link lists in flight or the rate limit" })
  async backlinks(@Request() req: any, @Param("page") page: string, @Query() query: KbLinkListQueryDto): Promise<KbBacklinkList> {
    return this.links.backlinks(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      page,
      { limit: query.limit, cursor: query.cursor },
    );
  }

  @Get("specs/:spec/pages")
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @ApiOperation({
    summary:
      "Pages that mention a spec (@KEY-NN), filtered by the caller's read on the page and on the spec, with a context snippet of at most 160 characters around the first @KEY mention",
  })
  @ApiResponse({ status: 200, description: "Items with short id, url path, space kind, title, updated_at and snippet, and `next_cursor`" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: malformed, unknown or unreadable spec, or malformed cursor" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: too many link lists in flight or the rate limit" })
  async specPages(@Request() req: any, @Param("spec") spec: string, @Query() query: KbLinkListQueryDto): Promise<KbSpecPageList> {
    return this.links.specPages(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      spec,
      { limit: query.limit, cursor: query.cursor },
    );
  }
}
