import { Body, Controller, Param, Post, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbCreateResult } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbCopyService } from "./copy.service.js";
import { CopyPageDto } from "./dto/copy-page.dto.js";

/**
 * `copyPage` of `KB_ROUTES` (`POST /api/kb/pages/:page/copy`, not delegated). Own controller so the
 * pages controller keeps its constructor; same guard stack and no `Require*` decorators (D-18).
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbCopyController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly copies: KbCopyService,
  ) {}

  @Post("pages/:page/copy")
  @SecureByTenantId()
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // coarse per-client guard; per-user rates and caps are in the create path
  @ApiOperation({ summary: "Copy a page (and its attachments) to a space or parent the caller can write" })
  @ApiResponse({ status: 201, description: "Id, revision, version, updated_at, short_id, url_path and space_kind of the copy" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the target but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable source, target space or parent" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT naming the rule, or KB_LIMIT_EXCEEDED naming the limit" })
  @ApiResponse({ status: 503, description: "Attachment storage or content validation is temporarily unavailable; nothing was created" })
  async copy(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Body() body: CopyPageDto,
  ): Promise<KbCreateResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
    return this.copies.copy(principal, source, page, { space: body.space, parent: body.parent });
  }
}
