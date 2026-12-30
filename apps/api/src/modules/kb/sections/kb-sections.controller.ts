import { Body, Controller, Get, Param, Put, Query, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import { Source, SourceContext } from "../context/source-context.js";
import type { KbMutationResult, KbOutline, KbSection } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { SectionQueryDto, WriteSectionDto } from "./dto/section-dto.js";
import { KbSectionsService } from "./kb-sections.service.js";

/**
 * `outline`, `readSection` and `writeSection` of `KB_ROUTES`. Same guard stack as the other kb
 * controllers and no `Require*` decorators (D-18): authorization is the policy inside the service in
 * the order of D-04 (resolve, read, write, validate).
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbSectionsController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly sections: KbSectionsService,
  ) {}

  @Get("pages/:page/outline")
  @SecureByTenantId()
  @Throttle({ default: { limit: 30, ttl: 60000 } }) // splits the page in the isolated pool and lists every heading path
  @ApiOperation({ summary: "Heading outline of a page: plain-text paths, levels and indexes among identical paths" })
  @ApiResponse({ status: 200, description: "The outline with the page revision" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  async outline(@Request() req: any, @Param("page") page: string): Promise<KbOutline> {
    const principal = await this.principals.fromRequest(req);
    return this.sections.outline(principal, page);
  }

  @Get("pages/:page/section")
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } }) // each call splits the page in the isolated pool
  @ApiOperation({ summary: "Read one section (heading line to the next heading of the same or a higher level) with its hash" })
  @ApiResponse({ status: 200, description: "The section text and section_sha256" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT: missing or ambiguous path (section.not_found, section.ambiguous)" })
  async read(@Request() req: any, @Param("page") page: string, @Query() query: SectionQueryDto): Promise<KbSection> {
    const principal = await this.principals.fromRequest(req);
    return this.sections.readSection(principal, page, { path: query.path, index: query.index });
  }

  @Put("pages/:page/section")
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } }) // coarse per-client guard; the per-user rates and daily caps are in KbRateLimiter and the save hooks (ALY-42.14)
  @ApiOperation({ summary: "Replace, append to or prepend to the body of one section; sections never merge" })
  @ApiResponse({ status: 200, description: "Mutation shape: id, revision, version, updated_at" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable page" })
  @ApiResponse({ status: 409, description: "KB_STALE_REVISION with the current content and revision" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT or KB_LIMIT_EXCEEDED naming the rule or limit" })
  async write(
    @Request() req: any,
    @Source() source: SourceContext,
    @Param("page") page: string,
    @Body() body: WriteSectionDto,
  ): Promise<KbMutationResult> {
    const principal = await this.principals.fromRequest(req);
    // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
    return this.sections.writeSection(principal, source, page, {
      path: body.path,
      index: body.index,
      mode: body.mode,
      text: body.text,
      base_revision: body.base_revision,
      base_section_sha256: body.base_section_sha256,
      mission_ref: body.mission_ref,
    });
  }
}
