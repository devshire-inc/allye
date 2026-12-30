import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from "@nestjs/common";
import { parseIntParam } from "../../common/http/api-error.js";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { RequireRead, RequireUpdate, RequireWrite } from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { paginationOf } from "../projects/shared/pagination.dto.js";
import { buildProjectsContext } from "../projects/shared/projects-request-context.js";
import { SpecsService } from "./specs.service.js";
import { SpecTransitionsService } from "./spec-transitions.service.js";
import { SpecVersionsService } from "./spec-versions.service.js";
import { SpecRelationsService } from "./spec-relations.service.js";
import { SpecInsightsService } from "./spec-insights.service.js";
import { CreateSpecDto } from "./dto/create-spec.dto.js";
import { UpdateSpecDto } from "./dto/update-spec.dto.js";
import { ValidateSpecDto } from "./dto/validate-spec.dto.js";
import { SpecAnchorsQueryDto, SpecFilterDto } from "./dto/spec-filter.dto.js";
import { ApproveSpecDto, SpecEmptyBodyDto, SpecReasonDto } from "./dto/spec-transition.dto.js";
import { AddSpecDependencyDto, AddSpecReviewersDto, RevertSpecVersionDto } from "./dto/spec-relations.dto.js";

const ok = (message: string, data: unknown) => ({ statusCode: HttpStatus.OK, message, data });

/**
 * Specs (API plan §6.3). Every `:id` accepts a UUID or the spec key (e.g. ALY-7). No DELETE of
 * specs (D-21); the only DELETE routes remove links (reviewer, dependency) and use projects:update
 * without sudo. Param names are part of the MCP allowlist contract (R-06): do not rename them.
 */
@Controller("specs")
@ApiTags("specs")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class SpecsController {
  constructor(
    private readonly specs: SpecsService,
    private readonly transitions: SpecTransitionsService,
    private readonly versions: SpecVersionsService,
    private readonly relations: SpecRelationsService,
    private readonly insights: SpecInsightsService,
  ) {}

  // ==================== CRUD ====================

  @Get()
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "List specs (done shown, cancelled hidden by default; stale_days for spec_stale)" })
  @ApiResponse({ status: 200, description: "SpecSummary[]" })
  async list(@Query() filter: SpecFilterDto, @Request() req: any) {
    const result = await this.specs.list(buildProjectsContext(req), filter);
    return {
      statusCode: HttpStatus.OK,
      message: "Specs retrieved successfully",
      data: result.items,
      pagination: paginationOf(result),
    };
  }

  @Post()
  @RequireWrite(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a spec (version 1; key from the project's shared counter)" })
  @ApiResponse({ status: 201, description: "SpecDetail" })
  async create(@Body() dto: CreateSpecDto, @Request() req: any) {
    const data = await this.specs.create(buildProjectsContext(req), dto);
    return { statusCode: HttpStatus.CREATED, message: "Spec created successfully", data };
  }

  @Post("validate")
  @HttpCode(HttpStatus.OK)
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Validate a spec draft and its proposed tasks without writing anything" })
  @ApiResponse({ status: 200, description: "SpecValidationReport (content problems are reported, never thrown)" })
  @ApiResponse({ status: 404, description: "Project, epic or app not found" })
  async validate(@Body() dto: ValidateSpecDto, @Request() req: any) {
    const data = await this.specs.validate(buildProjectsContext(req), dto);
    return ok("Spec draft validated", data);
  }

  @Get(":id")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Get a spec with approvals, open items, dependencies and coverage warnings" })
  @ApiResponse({ status: 200, description: "SpecDetail" })
  async get(@Param("id") id: string, @Request() req: any) {
    return ok("Spec retrieved successfully", await this.specs.get(buildProjectsContext(req), id));
  }

  @Patch(":id")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update a spec (title/content create a version; in_progress requires change_note)" })
  @ApiResponse({ status: 200, description: "SpecDetail" })
  async update(@Param("id") id: string, @Body() dto: UpdateSpecDto, @Request() req: any) {
    return ok("Spec updated successfully", await this.specs.update(buildProjectsContext(req), id, dto));
  }

  // ==================== Transitions ====================

  @Post(":id/submit")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "draft → in_review (content required, no open items)" })
  @ApiResponse({ status: 200, description: "SpecTransitionResult" })
  async submit(@Param("id") id: string, @Body() _dto: SpecEmptyBodyDto, @Request() req: any) {
    return ok("Spec submitted for review", await this.transitions.submit(buildProjectsContext(req), id));
  }

  @Post(":id/back-to-draft")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "in_review → draft" })
  @ApiResponse({ status: 200, description: "SpecTransitionResult" })
  async backToDraft(@Param("id") id: string, @Body() dto: SpecReasonDto, @Request() req: any) {
    return ok("Spec moved back to draft", await this.transitions.backToDraft(buildProjectsContext(req), id, dto));
  }

  @Post(":id/approve")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Approve the current version (author included; 1 approval moves to approved)" })
  @ApiResponse({ status: 200, description: "SpecTransitionResult + { approval }" })
  async approve(@Param("id") id: string, @Body() dto: ApproveSpecDto, @Request() req: any) {
    return ok("Spec approved", await this.transitions.approve(buildProjectsContext(req), id, dto));
  }

  @Post(":id/remove-approval")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Remove the caller's own approval (approved → in_review when none is left)" })
  @ApiResponse({ status: 200, description: "SpecTransitionResult" })
  async removeApproval(@Param("id") id: string, @Body() _dto: SpecEmptyBodyDto, @Request() req: any) {
    return ok("Approval removed", await this.transitions.removeApproval(buildProjectsContext(req), id));
  }

  @Post(":id/cancel")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Cancel a spec (any status except done/cancelled)" })
  @ApiResponse({ status: 200, description: "SpecTransitionResult" })
  async cancel(@Param("id") id: string, @Body() dto: SpecReasonDto, @Request() req: any) {
    return ok("Spec cancelled", await this.transitions.cancel(buildProjectsContext(req), id, dto));
  }

  @Post(":id/reopen")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Reopen: done → in_progress, cancelled → draft" })
  @ApiResponse({ status: 200, description: "SpecTransitionResult" })
  async reopen(@Param("id") id: string, @Body() dto: SpecReasonDto, @Request() req: any) {
    return ok("Spec reopened", await this.transitions.reopen(buildProjectsContext(req), id, dto));
  }

  // ==================== Versions ====================

  @Get(":id/versions")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "List versions (newest first, without content)" })
  async listVersions(@Param("id") id: string, @Request() req: any) {
    return ok("Spec versions retrieved successfully", await this.versions.list(buildProjectsContext(req), id));
  }

  @Get(":id/versions/:from/diff/:to")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Structured diff between two versions (hunks)" })
  @ApiResponse({ status: 200, description: "SpecDiff" })
  async diff(
    @Param("id") id: string,
    @Param("from", parseIntParam("from")) from: number,
    @Param("to", parseIntParam("to")) to: number,
    @Request() req: any,
  ) {
    return ok("Spec diff retrieved successfully", await this.versions.diff(buildProjectsContext(req), id, from, to));
  }

  @Get(":id/versions/:version")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Get one version with its content" })
  async getVersion(@Param("id") id: string, @Param("version", parseIntParam("version")) version: number, @Request() req: any) {
    return ok("Spec version retrieved successfully", await this.versions.get(buildProjectsContext(req), id, version));
  }

  @Post(":id/versions/:version/revert")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a new version with the content of an older one (web only)" })
  @ApiResponse({ status: 200, description: "SpecDetail" })
  async revert(
    @Param("id") id: string,
    @Param("version", parseIntParam("version")) version: number,
    @Body() dto: RevertSpecVersionDto,
    @Request() req: any,
  ) {
    return ok("Spec reverted", await this.versions.revert(buildProjectsContext(req), id, version, dto));
  }

  // ==================== Reviewers ====================

  @Get(":id/reviewers")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "List reviewers" })
  async listReviewers(@Param("id") id: string, @Request() req: any) {
    return ok("Spec reviewers retrieved successfully", await this.relations.listReviewers(buildProjectsContext(req), id));
  }

  @Post(":id/reviewers")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Add reviewers (idempotent); returns the updated list" })
  async addReviewers(@Param("id") id: string, @Body() dto: AddSpecReviewersDto, @Request() req: any) {
    return ok("Spec reviewers updated", await this.relations.addReviewers(buildProjectsContext(req), id, dto.user_ids));
  }

  @Delete(":id/reviewers/:userId")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Remove a reviewer (link only, idempotent); returns the updated list" })
  async removeReviewer(@Param("id") id: string, @Param("userId") userId: string, @Request() req: any) {
    return ok("Spec reviewers updated", await this.relations.removeReviewer(buildProjectsContext(req), id, userId));
  }

  // ==================== Anchors, coverage, context ====================

  @Get(":id/anchors")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Anchors of the current version (include_deprecated for removed ones)" })
  async anchors(@Param("id") id: string, @Query() query: SpecAnchorsQueryDto, @Request() req: any) {
    const data = await this.insights.anchors(buildProjectsContext(req), id, query.include_deprecated ?? false);
    return ok("Spec anchors retrieved successfully", data);
  }

  @Get(":id/coverage")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "AC coverage by non-cancelled tasks (informative, never blocking)" })
  @ApiResponse({ status: 200, description: "SpecCoverage" })
  async coverage(@Param("id") id: string, @Request() req: any) {
    return ok("Spec coverage retrieved successfully", await this.insights.coverage(buildProjectsContext(req), id));
  }

  @Get(":id/context")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Everything an agent needs to implement the spec, in one call" })
  @ApiResponse({ status: 200, description: "SpecContext" })
  async context(@Param("id") id: string, @Request() req: any) {
    return ok("Spec context retrieved successfully", await this.insights.context(buildProjectsContext(req), id));
  }

  // ==================== Dependencies ====================

  @Get(":id/dependencies")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Depends on / consumed by" })
  async listDependencies(@Param("id") id: string, @Request() req: any) {
    return ok("Spec dependencies retrieved successfully", await this.relations.listDependencies(buildProjectsContext(req), id));
  }

  @Post(":id/dependencies")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Add a dependency (same project, no cycles, idempotent)" })
  async addDependency(@Param("id") id: string, @Body() dto: AddSpecDependencyDto, @Request() req: any) {
    const data = await this.relations.addDependency(buildProjectsContext(req), id, dto.depends_on_spec_id);
    return ok("Spec dependencies updated", data);
  }

  @Delete(":id/dependencies/:dependsOnSpecId")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Remove a dependency (link only, idempotent); returns the updated lists" })
  async removeDependency(@Param("id") id: string, @Param("dependsOnSpecId") dependsOnSpecId: string, @Request() req: any) {
    const data = await this.relations.removeDependency(buildProjectsContext(req), id, dependsOnSpecId);
    return ok("Spec dependencies updated", data);
  }
}
