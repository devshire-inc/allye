import { Controller, HttpCode, Param, Post, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbPresence, KbSessionCloseResult } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbVersionsService } from "../versions/kb-versions.service.js";
import { KbPresenceService } from "./presence.service.js";

/**
 * `presence` and `closeSession` rows of `KB_ROUTES`. Same guard stack as the other kb controllers and
 * no `Require*` decorators (D-18): the policy lives in the services (D-04 order). Neither route takes
 * a body: the actor and the channel come from the token only.
 *
 * Rates: the `@Throttle` limits are a coarse per-IP safety net (the throttler keys by IP before
 * authentication), NOT a per-user limit. The effective per-user bound is the presence store's
 * minimum heartbeat interval (2 s per user and page), the per-user in-flight cap (2, answered 429) and,
 * since ALY-42.14, the shared per-user `sessionOps` rate of `KbRateLimiter` (heartbeats and session
 * closes, per instance). The new version rows produced after an owner close (save, close, save loops)
 * count in the per-page daily cap and the saves rate.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbPresenceController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly presence: KbPresenceService,
    private readonly versions: KbVersionsService,
  ) {}

  @Post("pages/:page/presence")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } }) // coarse per-IP net (several editors may share an IP); see the class doc
  @ApiOperation({ summary: "Heartbeat of an editor; answers the other editors of the page (in memory, best effort)" })
  @ApiResponse({ status: 200, description: "The other live editors and the TTL in seconds" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable or trashed page" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: too many presence calls in flight or the rate limit" })
  async heartbeat(@Request() req: any, @Param("page") page: string): Promise<KbPresence> {
    // The in-flight slot covers the principal load as well (it reads the database); the slot key is
    // the verified token's tenant and user.
    return this.presence.heartbeat(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      page,
    );
  }

  @Post("pages/:page/session/close")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 30, ttl: 60000 } }) // coarse per-IP net; see the class doc
  @ApiOperation({ summary: "Close the caller's own open editing session of the page (idempotent; needs read only)" })
  @ApiResponse({ status: 200, description: "`closed: false` when the caller had no open session on this channel" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: contention, too many calls in flight or the rate limit" })
  async closeSession(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
  ): Promise<KbSessionCloseResult> {
    // Principal load, page read and lock all run inside the per-user in-flight slot.
    return this.versions.closeOwnSession(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      source,
      page,
    );
  }
}
