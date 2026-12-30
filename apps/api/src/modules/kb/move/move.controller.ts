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
import type { KbMutationResult } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { MovePageDto } from "./dto/move-page.dto.js";
import { KbMoveService } from "./move.service.js";

/**
 * `movePage` of `KB_ROUTES`. Same guard stack as the other kb controllers and no `Require*`
 * decorators (D-18): authorization is the policy inside the service in the order of D-04.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbMoveController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly moves: KbMoveService,
  ) {}

  @Post("pages/:page/move")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } }) // coarse per-client guard; per-user rates and agent caps are in KbRateLimiter and the save hooks (ALY-42.14)
  @ApiOperation({ summary: "Move a page under another parent (or the space root) and/or reorder it among its siblings" })
  @ApiResponse({ status: 200, description: "Mutation shape: id, revision, version, updated_at (a move changes none of them)" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page, parent or sibling" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT naming the rule, or KB_LIMIT_EXCEEDED naming the limit" })
  async move(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Body() body: MovePageDto,
  ): Promise<KbMutationResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
    return this.moves.move(principal, source, page, {
      parent: body.parent,
      before: body.before,
      after: body.after,
      mission_ref: body.mission_ref,
    });
  }
}
