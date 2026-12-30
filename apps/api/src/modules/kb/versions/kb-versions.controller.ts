import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbDiff, KbMergeResult, KbMutationResult, KbRedactionResult, KbRestoreVersionResult, KbVersion, KbVersionList } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { DiffQueryDto, ListVersionsQueryDto, RedactDto, RestoreVersionDto, SavePageDto } from "./dto/version-queries.dto.js";
import { KbVersionsService } from "./kb-versions.service.js";
import { KbRedactService } from "./redact.service.js";

/**
 * History of a page: `listVersions`, `getVersion`, `diffVersions`, `restoreVersion` and `redact` of
 * `KB_ROUTES`, plus `savePage` (it lives here because the revision log, the session engine and the
 * merge are the versions service's). Same guard stack as the pages controller and no `Require*` decorators (D-18):
 * authorization is the policy inside the service in the order of D-04 (resolve page and space,
 * read, resolve the version, write, validate). Version ids are plain strings parsed in the service.
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbVersionsController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly versions: KbVersionsService,
    private readonly redaction: KbRedactService,
  ) {}

  @Put("pages/:page")
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } }) // coarse per-client guard; the per-user rates and daily caps are in KbRateLimiter and the save hooks (ALY-42.14)
  @ApiOperation({ summary: "Save the title and content of a page, merging a stale save block by block" })
  @ApiResponse({ status: 200, description: "Mutation shape; `merged: true` when a stale save was merged" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  @ApiResponse({ status: 409, description: "KB_STALE_REVISION or KB_BLOCK_CONFLICT with the current content and revision" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT or KB_LIMIT_EXCEEDED naming the rule or limit" })
  async save(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Body() body: SavePageDto,
  ): Promise<KbMutationResult | KbMergeResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
    return this.versions.savePage(principal, source, page, {
      title: body.title,
      base_title: body.base_title,
      content_md: body.content_md,
      base_revision: body.base_revision,
      base_md: body.base_md,
      base_content_sha256: body.base_content_sha256,
      mission_ref: body.mission_ref,
    });
  }

  @Get("pages/:page/versions")
  @SecureByTenantId()
  @ApiOperation({ summary: "List the versions of a page, newest first (no content)" })
  @ApiResponse({ status: 200, description: "Versions with who, when, source, actor, client and mission reference" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: malformed, unknown, unreadable or trashed for a non-writer" })
  async list(@Request() req: any, @Param("page") page: string, @Query() query: ListVersionsQueryDto): Promise<KbVersionList> {
    const principal = await this.principals.fromRequest(req);
    return this.versions.listVersions(principal, page, { limit: query.limit, cursor: query.cursor });
  }

  @Get("pages/:page/diff")
  @SecureByTenantId()
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // each call splits two documents in the isolated pool
  @ApiOperation({ summary: "Block diff between two versions of the same page" })
  @ApiResponse({ status: 200, description: "Unchanged, added, removed and changed top-level blocks" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: the page or a version is unknown or unreadable" })
  @ApiResponse({ status: 422, description: "KB_LIMIT_EXCEEDED: more than 5,000 blocks" })
  async diff(@Request() req: any, @Param("page") page: string, @Query() query: DiffQueryDto): Promise<KbDiff> {
    const principal = await this.principals.fromRequest(req);
    return this.versions.diffVersions(principal, page, { from: query.from, to: query.to });
  }

  @Get("pages/:page/versions/:version")
  @SecureByTenantId()
  @ApiOperation({ summary: "Read one version of a page (title and content)" })
  @ApiResponse({ status: 200, description: "The version" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: the page or the version is unknown or unreadable" })
  async get(@Request() req: any, @Param("page") page: string, @Param("version") version: string): Promise<KbVersion> {
    const principal = await this.principals.fromRequest(req);
    return this.versions.getVersion(principal, page, version);
  }

  @Post("pages/:page/versions/:version/restore")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // coarse per-client guard; restores spend the restores rate and count in the daily caps (ALY-42.14)
  @ApiOperation({ summary: "Restore the title and content of a version as a new closed version" })
  @ApiResponse({ status: 200, description: "Mutation shape with `created` and `restored_from`" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: the page or the version is unknown or unreadable" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT: trashed page or content the rules now reject" })
  async restore(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Param("version") version: string,
    @Body() body: RestoreVersionDto,
  ): Promise<KbRestoreVersionResult> {
    const principal = await this.principals.fromRequest(req);
    return this.versions.restoreVersion(principal, source, page, version, { baseRevision: body?.base_revision ?? undefined });
  }

  @Post("pages/:page/redact")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // coarse per-client guard; the `deletes` rate and the in-flight slot are in KbRedactService
  @ApiOperation({ summary: "Replace a string by a placeholder in the page and in every version of it" })
  @ApiResponse({ status: 200, description: "Counts of changed versions and page, and the readable copies of the page" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller cannot delete in this space" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT: the string is not 8 to 1,000 storable characters; or KB_LIMIT_EXCEEDED when it could not be removed completely (nothing changed)" })
  async redact(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Body() body: RedactDto,
  ): Promise<KbRedactionResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body reaches the service, and the string is never logged.
    return this.redaction.redact(principal, source, page, { text: body?.text });
  }
}
