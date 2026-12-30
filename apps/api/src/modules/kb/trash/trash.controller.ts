import { Controller, Delete, Get, HttpCode, Param, Post, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbDeleteResult, KbRestoreTrashResult, KbTrashList } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbTrashService } from "./trash.service.js";

/**
 * `deletePage`, `restorePage` and `listTrash` of `KB_ROUTES` (none delegated: the MCP channel answers
 * `MCP_FORBIDDEN`, AC-36). Same guard stack as the other kb controllers and no `Require*`
 * decorators (D-18): authorization is the policy inside the service, in the order of D-04. No
 * `@RequireSudo()`: a page delete is soft and restorable (D-15), the web client cannot present a
 * sudo challenge for it, and no other kb route uses one.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbTrashController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly trash: KbTrashService,
  ) {}

  @Delete("pages/:page")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 30, ttl: 60000 } }) // coarse per-client guard; per-user rates are in KbRateLimiter (ALY-42.14)
  @ApiOperation({ summary: "Move a page and its live subtree to the trash (one batch, restorable until the retention ends)" })
  @ApiResponse({ status: 200, description: "id, deleted_count and the delete_batch_id that restore needs" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not delete it" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  async remove(@Request() req: any, @Source() source: SourceContext, @Param("page") page: string): Promise<KbDeleteResult> {
    const principal = await this.principals.fromRequest(req);
    return this.trash.delete(principal, source, page);
  }

  @Post("pages/:page/restore")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: "Restore a trashed page with the pages of its delete batch" })
  @ApiResponse({ status: 200, description: "Mutation shape plus restored_count and delete_batch_id" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable or not in the trash" })
  @ApiResponse({ status: 422, description: "KB_LIMIT_EXCEEDED naming depth, children_per_parent, pages_per_space or position_length" })
  async restore(@Request() req: any, @Source() source: SourceContext, @Param("page") page: string): Promise<KbRestoreTrashResult> {
    const principal = await this.principals.fromRequest(req);
    return this.trash.restore(principal, source, page);
  }

  @Get("spaces/:space/trash")
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "List the trashed batches of a space (writers only, newest first, no content)" })
  @ApiResponse({ status: 200, description: "Trashed batch roots with short id, url path, deleted_at, deleted_by and batch id" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the space but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable space" })
  async list(@Request() req: any, @Param("space") space: string): Promise<KbTrashList> {
    const principal = await this.principals.fromRequest(req);
    return this.trash.list(principal, space);
  }
}
