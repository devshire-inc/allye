import { Body, Controller, Post, Request, UseGuards } from "@nestjs/common";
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
import { KbCaptureService } from "./capture.service.js";
import { CaptureDto } from "./dto/capture.dto.js";

/**
 * `capture` of `KB_ROUTES` (`POST /api/kb/personal/capture`, not delegated). Same guard stack as the
 * other kb controllers and no `Require*` decorators (D-18): the personal space needs no module
 * permission, authorization is the policy inside the service. The controller only builds the principal
 * and the channel and picks the body fields explicitly.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbCaptureController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly capture: KbCaptureService,
  ) {}

  @Post("personal/capture")
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } }) // coarse per-client guard; the per-user rate is the `creates` bucket (ALY-42.14)
  @ApiOperation({ summary: "Capture a note into the caller's personal Inbox (created on first use)" })
  @ApiResponse({ status: 201, description: "Id, revision, version, updated_at, short_id, url_path and space_kind of the note" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: the personal space is closed (orphaned owner)" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT naming the rule, or KB_LIMIT_EXCEEDED (a full Inbox: file notes out of it)" })
  @ApiResponse({ status: 503, description: "Content validation is temporarily unavailable; nothing was created" })
  async create(@Request() req: any, @Source() source: SourceContext, @Body() body: CaptureDto): Promise<KbCreateResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
    return this.capture.capture(principal, source, { title: body.title, content_md: body.content_md });
  }
}
