import { Body, Controller, Get, Param, Post, Query, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbCreateResult, KbPage, KbTree } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { CreatePageDto } from "./dto/create-page.dto.js";
import { TreeQueryDto } from "./dto/tree-query.dto.js";
import { KbPagesService } from "./kb-pages.service.js";

/**
 * Pages and tree of the knowledge base: `tree`, `createPage`, `resolvePage` and `getPage` of
 * `KB_ROUTES` (all delegated except resolve). Same guard stack as the spaces controller and no
 * `Require*` / `TeamScoped` decorators (D-18): authorization is the policy inside the service, in
 * the order of D-04 (resolve, read, write, validate). The controller only builds the principal and
 * the channel (`@Source()` reads `req.user` only) and calls the service.
 *
 * `pages/resolve` is declared BEFORE `pages/:page`, otherwise `:page` would capture it.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbPagesController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly pages: KbPagesService,
  ) {}

  @Get("spaces/:space/tree")
  @SecureByTenantId()
  @ApiOperation({ summary: "List the live pages of a space as a flat, ordered list (no content)" })
  @ApiResponse({ status: 200, description: "Nodes with short id, url path, position and the caller's capabilities" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable space" })
  async tree(@Request() req: any, @Param("space") space: string, @Query() query: TreeQueryDto): Promise<KbTree> {
    const principal = await this.principals.fromRequest(req);
    return this.pages.tree(principal, space, { parent: query.parent, depth: query.depth });
  }

  @Post("pages")
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a page (version 1, revision 1) under a space or a parent page" })
  @ApiResponse({ status: 201, description: "Id, revision, version, updated_at, short_id, url_path and space_kind" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the space but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable space, parent or sibling" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT or KB_LIMIT_EXCEEDED naming the rule or limit" })
  async create(@Request() req: any, @Source() source: SourceContext, @Body() body: CreatePageDto): Promise<KbCreateResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
    return this.pages.create(principal, source, {
      space: body.space,
      parent: body.parent,
      title: body.title,
      content_md: body.content_md,
      before: body.before,
      after: body.after,
      mission_ref: body.mission_ref,
    });
  }

  @Get("pages/resolve")
  @SecureByTenantId()
  @ApiOperation({ summary: "Resolve a page URL path (`/kb/<space-key>/<slug>-<short_id>`) to the page" })
  @ApiResponse({ status: 200, description: "The page with its canonical url_path and `canonical`" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: malformed, unknown or unreadable" })
  async resolve(@Request() req: any, @Query("path") path: unknown): Promise<KbPage> {
    const principal = await this.principals.fromRequest(req);
    return this.pages.resolveByPath(principal, path);
  }

  @Get("pages/:page")
  @SecureByTenantId()
  @ApiOperation({ summary: "Read a page by its UUID or short id" })
  @ApiResponse({ status: 200, description: "The page with content, content_sha256 and the caller's capabilities" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: malformed, unknown, unreadable or trashed for a non-writer" })
  async get(@Request() req: any, @Param("page") page: string): Promise<KbPage> {
    const principal = await this.principals.fromRequest(req);
    return this.pages.get(principal, page);
  }
}
