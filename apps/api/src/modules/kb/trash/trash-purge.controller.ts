import { Body, Controller, HttpCode, Param, Post, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbPurgeResult } from "../kb.contract.js";
import { kbForbidden } from "../kb.errors.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { PurgePageDto } from "./dto/purge-page.dto.js";
import { KbPurgeNowService } from "./purge-now.service.js";

/** The 403 `KB_FORBIDDEN` message of a personal access token: distinct from the "cannot change it" default. */
export const KB_PURGE_SESSION_MESSAGE = "Permanent delete needs a signed-in browser session.";

/**
 * `purgePage` of `KB_ROUTES` (ALY-158 BR-04, D-03): "Delete forever" of a trashed batch root. Same guard
 * stack as `KbTrashController` and no `Require*` decorators; authorization is the policy inside
 * `KbPurgeNowService` (BR-02). Not delegated: the MCP channel answers `MCP_FORBIDDEN` from the global
 * delegation guard (AC-08). A personal access token is refused FIRST, before the principal or the page is
 * looked up (AC-09). A missing or malformed `delete_batch_id` never reaches the
 * handler (400 `VALIDATION_FAILED`, AC-04).
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbTrashPurgeController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly purgeNow: KbPurgeNowService,
  ) {}

  @Post("pages/:page/purge")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // coarse per-client guard; the per-user `deletes` budget (weight 4) is in KbRateLimiter
  @ApiOperation({ summary: "Permanently delete a trashed page batch (irreversible, browser session only)" })
  @ApiResponse({ status: 200, description: "id, delete_batch_id, purged_count and remaining (repeat the call while remaining is true)" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED: delete_batch_id is missing or not a UUID" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can write but not delete, or the request uses a personal access token" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable, not in the trash, not a batch root or another batch" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED (deletes budget, concurrent_writes or space_write_contention) with Retry-After" })
  async purge(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Body() body: PurgePageDto,
  ): Promise<KbPurgeResult> {
    if (req.user?.isPat === true) throw kbForbidden(KB_PURGE_SESSION_MESSAGE);
    const principal = await this.principals.fromRequest(req);
    return this.purgeNow.purge(principal, source, page, body.delete_batch_id);
  }
}
