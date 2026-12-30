import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
  BadRequestException,
  HttpCode,
  HttpStatus,
  Headers,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
  ApiResponse,
  ApiParam,
  ApiQuery,
} from "@nestjs/swagger";
import { SkillCategory, SkillRevisionStatus, SkillScope } from "@prisma/client";
import { isUUID } from "class-validator";
import { MemoryScopeGuard } from "../memories/memory-scope.guard.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { AllowSkillDistributionExecutionToken } from "../../access/permissions/decorators/skill-distribution-execution-token.decorator.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../access/permissions/decorators/permissions.decorator.js";
import { RequireSudo } from "../../access/permissions/decorators/sudo.decorator.js";
import { SkillsService, ExportFormat } from "./skills.service.js";
import {
  CreateSkillDto,
  UpdateSkillDto,
  ForkSkillDto,
  ImportSkillDto,
  ImportFileSkillsDto,
  ListGithubFilesDto,
} from "./dto/create-skill.dto.js";
import { MemorySkillLinkService } from "../memories/memory-skill-link.service.js";
import { SkillMemoryLinkResponseDto } from "../memories/dto/memory-skill-link.dto.js";
import { SkillCorrelationService } from "./skill-correlation.service.js";
import {
  CreateSkillCorrelationDto,
  UpdateSkillCorrelationDto,
  SkillCorrelationResponseDto,
} from "./dto/skill-correlation.dto.js";
import {
  CreateRevisionDto,
  PublishRevisionDto,
  LifecycleReasonDto,
  DecideSubmissionDto,
  ReviewDecisionResponseDto,
  ReviewRevisionDto,
  SubmitSkillDto,
  SkillLifecycleStatus,
} from "./dto/lifecycle.dto.js";
import { CreateMaintainerGrantDto } from "./dto/maintainer-grant.dto.js";
import {
  CompleteDistributionDto,
  ClaudeExportRequestDto,
  CompatibilityQueryDto,
  DistributionRequestDto,
  MultiRuntimeDistributionResultsDto,
  DistributionUpdateRequestDto,
  FailDistributionDto,
  RemoveDistributionDto,
  RollbackRequestDto,
} from "./dto/skill-distribution.dto.js";
import { SkillDistributionService } from "./skill-distribution.service.js";
import { CanonicalSkillValidator } from "./canonical-skill/canonical-skill.validator.js";
import { CanonicalSkillValidationDto } from "./dto/canonical-skill.dto.js";
import type { InternalSkillFilters } from "./dto/skill-filters.dto.js";
import { rejectMarketplace } from "./marketplace-retirement.js";

interface UserContext {
  userId: string;
  tenantId: string | null;
  teamId: string | null;
  teamIds?: string[];
  activeTeamId?: string | null;
  authorizedTeamIds?: string[];
  correlationId?: string;
  requestId?: string;
  channel?: "api" | "app" | "mcp" | "plugin";
  permissions: string[];
}

@ApiTags("skills")
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionsGuard)
@NoPermissionRequired("skills authorize in SkillsService (canView, maintainer and admin checks); no RBAC module permission (ALY-223 D-04)")
@Controller("skills")
export class SkillsController {
  constructor(
    private readonly service: SkillsService,
    private readonly skillLinkService: MemorySkillLinkService,
    private readonly correlationService: SkillCorrelationService,
    private readonly distributionService: SkillDistributionService,
    private readonly canonicalSkillValidator: CanonicalSkillValidator,
  ) {}

  @Post("validate")
  @ApiOperation({
    summary:
      "Statically validate a canonical SKILL.md package without storing or executing it",
  })
  validateCanonicalPackage(@Body() dto: CanonicalSkillValidationDto) {
    return this.canonicalSkillValidator.validate(dto);
  }

  @Post()
  // Skill scope ownership and maintainer policy are resolved server-side.
  @ApiResponse({ status: 201, description: "Skill created successfully" })
  @ApiResponse({ status: 400, description: "Bad request" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  create(@Request() req: any, @Body() dto: CreateSkillDto) {
    const user = this.buildUserContext(req);
    return this.service.create(user, dto);
  }

  @Get()
  @ApiResponse({ status: 200, description: "List of skills" })
  @ApiResponse({
    status: 400,
    description: "Invalid filter, such as a malformed team_id",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({ name: "limit", required: false, type: Number })
  @ApiQuery({ name: "offset", required: false, type: Number })
  @ApiQuery({ name: "scope", required: false, enum: SkillScope })
  @ApiQuery({ name: "category", required: false, enum: SkillCategory })
  @ApiQuery({ name: "ownerId", required: false, type: String })
  @ApiQuery({
    name: "owner_id",
    required: false,
    type: String,
    description: "Compatibility alias for ownerId",
  })
  @ApiQuery({ name: "lifecycle", required: false, enum: SkillRevisionStatus })
  @ApiQuery({
    name: "status",
    required: false,
    enum: SkillRevisionStatus,
    description: "Compatibility alias for lifecycle",
  })
  @ApiQuery({ name: "runtime", required: false, type: String })
  @ApiQuery({ name: "query", required: false, type: String })
  @ApiQuery({ name: "content", required: false, type: Boolean })
  @ApiQuery({ name: "officialOnly", required: false, type: Boolean })
  @ApiQuery({
    name: "team_id",
    required: false,
    type: String,
    description:
      "Narrows team-scope skills to this team (UUID); personal and organization skills are unchanged and it has no effect with scope=personal or scope=organization. Combined with ownerId/owner_id by AND. A team the caller is not authorized for returns no team skills.",
  })
  findAll(@Request() req: any, @Query() query: Record<string, any>) {
    const user = this.buildUserContext(req);
    const options = this.parseListOptions(query);
    return this.service.list(user, options);
  }

  @Get("resolve/:slug")
  @ApiOperation({ summary: "Resolve an authorized skill by slug" })
  @ApiParam({ name: "slug", description: "Skill namespace slug" })
  resolve(@Request() req: any, @Param("slug") slug: string) {
    return this.service.resolveSkill(this.buildUserContext(req), slug);
  }

  // Compatibility boundary only. These legacy paths always return the same
  // API-owned 410 and never construct filters or reach the catalogue service.
  @Get("marketplace/list")
  @ApiResponse({ status: 410, description: "Marketplace retired" })
  listMarketplace() {
    return rejectMarketplace();
  }

  @Get("marketplace/search")
  @ApiResponse({ status: 410, description: "Marketplace retired" })
  searchMarketplace() {
    return rejectMarketplace();
  }

  @Get("marketplace/top")
  @ApiResponse({ status: 410, description: "Marketplace retired" })
  getTopMarketplace() {
    return rejectMarketplace();
  }

  @Get("export/merged")
  @ApiResponse({ status: 200, description: "Merged exported content" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "officialOnly",
    required: false,
    type: Boolean,
    description:
      "Defaults to true; set false explicitly for workspace/draft export",
  })
  @ApiQuery({
    name: "format",
    required: true,
    enum: [
      "cursor",
      "claude",
      "copilot",
      "windsurf",
      "opencode",
      "cline",
      "roo",
      "amp",
      "goose",
      "kiro",
      "codex",
      "droid",
      "gemini",
      "kilo",
      "trae",
      "vscode",
      "antigravity",
      "skill_md",
    ],
  })
  exportMerged(
    @Request() req: any,
    @Query("format") format: ExportFormat,
    @Query("officialOnly") officialOnly?: string | boolean,
  ) {
    const user = this.buildUserContext(req);
    return this.service.exportMerged(
      user,
      format,
      toBoolean(officialOnly, true),
    );
  }

  @Post("import/list")
  @ApiResponse({
    status: 200,
    description: "List of .md files in the repository",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid URL or no .md files found",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  listGithubFiles(@Body() dto: ListGithubFilesDto) {
    return this.service.listGithubFiles(dto.url);
  }

  @Post("import/file")
  @ApiResponse({
    status: 201,
    description: "Personal skill drafts imported from files",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid, empty, oversized, or unsafe file",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  importFile(@Request() req: any, @Body() dto: ImportFileSkillsDto) {
    return this.service.importFromFile(this.buildUserContext(req), dto);
  }

  @Post("import")
  // Imports are personal drafts; destination ownership is derived in SkillsService.
  @ApiResponse({
    status: 201,
    description: "Personal skill drafts imported from GitHub",
  })
  @ApiResponse({ status: 400, description: "Bad request" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  import(@Request() req: any, @Body() dto: ImportSkillDto) {
    const user = this.buildUserContext(req);
    return this.service.importFromGithub(user, dto);
  }

  @Post(":id/fork")
  // Source release and target ownership authorization are resolved server-side.
  @ApiOperation({
    summary: "Fork an authorized published SkillRevision into a personal draft",
  })
  @ApiResponse({
    status: 201,
    description:
      "Personal draft fork created with an immutable source release pin",
  })
  @ApiResponse({
    status: 400,
    description: "An exact source_release_id and personal scope are required",
  })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({
    status: 409,
    description:
      "Source release is not the current approved release or namespace collides",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiParam({ name: "id", description: "Skill ID to fork" })
  fork(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: ForkSkillDto,
  ) {
    const user = this.buildUserContext(req);
    return this.service.fork(id, user, dto);
  }

  @Post(":id/rate")
  @ApiResponse({ status: 400, description: "Invalid rating" })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiParam({ name: "id", description: "Skill ID" })
  rate(
    @Request() req: any,
    @Param("id") id: string,
    @Body("rating") rating: number,
  ) {
    const user = this.buildUserContext(req);
    return this.service.rate(id, user, rating);
  }

  @Get(":id/rating")
  @ApiResponse({ status: 200, description: "User rating" })
  @ApiParam({ name: "id", description: "Skill ID" })
  getUserRating(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.getUserRating(id, user);
  }

  @Get(":id/export/:format")
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiParam({
    name: "format",
    description: "Export format",
    enum: [
      "cursor",
      "claude",
      "copilot",
      "windsurf",
      "opencode",
      "cline",
      "roo",
      "amp",
      "goose",
      "kiro",
      "codex",
      "droid",
      "gemini",
      "kilo",
      "trae",
      "vscode",
      "antigravity",
      "skill_md",
    ],
  })
  exportSkill(
    @Request() req: any,
    @Param("id") id: string,
    @Param("format") format: ExportFormat,
  ) {
    const user = this.buildUserContext(req);
    return this.service.export(id, format, user);
  }

  @Get("correlations/batch")
  @ApiOperation({ summary: "Get all correlations for given skill IDs" })
  @ApiQuery({
    name: "ids",
    description: "Comma-separated skill IDs",
    required: true,
  })
  getBatchCorrelations(
    @Request() req: any,
    @Query("ids") ids?: string,
  ): Promise<SkillCorrelationResponseDto[]> {
    const skillIds = (ids ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const user = this.buildUserContext(req);
    return this.service
      .assertSkillsReadable(skillIds, user)
      .then(() => this.correlationService.getAll(skillIds))
      .then((rows) => this.service.filterReadableCorrelations(rows, user));
  }

  @Get(":id/releases/:releaseId/artifact")
  @ApiOperation({
    summary:
      "Read an authorized immutable canonical artifact by release and hash",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "releaseId",
    description: "Canonical SkillRevision release ID",
  })
  @ApiQuery({
    name: "canonicalHash",
    required: true,
    description: "Expected immutable artifact digest",
  })
  @ApiQuery({ name: "requireCurrent", required: false, type: Boolean })
  readCanonicalArtifact(
    @Request() req: any,
    @Param("id") id: string,
    @Param("releaseId") releaseId: string,
    @Query("canonicalHash") canonicalHash?: string,
    @Query("requireCurrent") requireCurrent?: string,
  ) {
    if (!canonicalHash)
      throw new BadRequestException("canonicalHash is required");
    return this.service.readCanonicalArtifact(this.buildUserContext(req), {
      skillId: id,
      releaseId,
      canonicalHash,
      requireCurrent: requireCurrent !== "false",
    });
  }

  // Read scope on memories (ALY-36.16); runs after the class-level AuthGuard and PermissionsGuard.
  @UseGuards(MemoryScopeGuard)
  @Get(":id/memory-links")
  @ApiOperation({ summary: "List memories linked to a skill" })
  @ApiResponse({ status: 200, type: [SkillMemoryLinkResponseDto] })
  @ApiResponse({ status: 400, description: "Malformed skill id (not a UUID)" })
  @ApiResponse({
    status: 404,
    description: "Skill not found or not viewable by the caller (indistinguishable)",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  getMemoryLinks(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
  ): Promise<SkillMemoryLinkResponseDto[]> {
    // Skill access is checked first inside the service (an unviewable skill
    // answers exactly like a missing one), then only visible memories are listed.
    return this.skillLinkService.getSkillMemoryLinks(
      {
        userId: req.user.userId,
        tenantId: req.user.tenantId ?? null,
        teamIds: req.user.teamId
          ? [req.user.teamId]
          : Array.isArray(req.user.teamIds)
            ? req.user.teamIds
            : [],
      },
      id,
    );
  }

  @Post(":id/correlations")
  @ApiOperation({ summary: "Create a correlation between two skills" })
  @ApiResponse({ status: 201, type: SkillCorrelationResponseDto })
  @ApiParam({ name: "id", description: "Source skill ID" })
  createCorrelation(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: CreateSkillCorrelationDto,
  ): Promise<SkillCorrelationResponseDto> {
    const user = this.buildUserContext(req);
    return this.service
      .assertCorrelationAccess([id, dto.skill_b_id], user)
      .then(() => this.correlationService.create(user.userId, id, dto));
  }

  @Get(":id/correlations")
  @ApiOperation({ summary: "List correlations for a skill" })
  @ApiResponse({ status: 200, type: [SkillCorrelationResponseDto] })
  @ApiParam({ name: "id", description: "Skill ID" })
  getCorrelations(
    @Request() req: any,
    @Param("id") id: string,
  ): Promise<SkillCorrelationResponseDto[]> {
    const user = this.buildUserContext(req);
    return this.service
      .assertSkillReadable(id, user)
      .then(() => this.correlationService.getBySkill(id))
      .then((rows) => this.service.filterReadableCorrelations(rows, user));
  }

  @Delete(":id/correlations/:targetId")
  @ApiOperation({ summary: "Remove a skill correlation" })
  @ApiParam({ name: "id", description: "Skill A ID" })
  @ApiParam({ name: "targetId", description: "Skill B ID" })
  deleteCorrelation(
    @Request() req: any,
    @Param("id") id: string,
    @Param("targetId") targetId: string,
  ) {
    return this.service
      .assertCorrelationAccess([id, targetId], this.buildUserContext(req))
      .then(() => this.correlationService.delete(id, targetId));
  }

  @Patch(":id/correlations/:targetId")
  @ApiOperation({ summary: "Update a skill correlation" })
  @ApiParam({ name: "id", description: "Skill A ID" })
  @ApiParam({ name: "targetId", description: "Skill B ID" })
  updateCorrelation(
    @Request() req: any,
    @Param("id") id: string,
    @Param("targetId") targetId: string,
    @Body() dto: UpdateSkillCorrelationDto,
  ): Promise<SkillCorrelationResponseDto> {
    return this.service
      .assertCorrelationAccess([id, targetId], this.buildUserContext(req))
      .then(() => this.correlationService.update(id, targetId, dto));
  }

  @Post(":id/releases/:releaseId/artifact/compatibility")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Read one canonical artifact with its API-owned compatibility decision",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "releaseId",
    description: "Immutable SkillRevision release ID",
  })
  @ApiResponse({
    status: 200,
    description: "Canonical artifact and API compatibility decision",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid artifact compatibility query",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "Skill is not authorized for the caller",
  })
  @ApiResponse({ status: 404, description: "Skill or release not found" })
  @ApiResponse({
    status: 409,
    description: "Release/artifact identity or compatibility conflict",
  })
  readArtifactWithCompatibility(
    @Request() req: any,
    @Param("id") id: string,
    @Param("releaseId") releaseId: string,
    @Body() dto: CompatibilityQueryDto,
  ) {
    const user = this.buildUserContext(req);
    const input = { ...dto, skillId: id, releaseId };
    return Promise.all([
      this.service.readCanonicalArtifact(user, {
        skillId: id,
        releaseId,
        canonicalHash: dto.canonicalHash,
        requireCurrent: true,
      }),
      this.distributionService.evaluateCompatibility(user, input),
    ]).then(([artifact, distribution_decision]) => ({
      ...artifact,
      distribution_decision,
    }));
  }

  @Post(":id/releases/:releaseId/compatibility")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Evaluate one immutable release through the API-owned CompatibilityMatrix",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "releaseId",
    description: "Immutable SkillRevision release ID",
  })
  @ApiResponse({
    status: 200,
    description:
      "API-owned compatibility decision with immutable release evidence",
  })
  @ApiResponse({ status: 400, description: "Invalid compatibility query" })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "Skill is not authorized for the caller",
  })
  @ApiResponse({ status: 404, description: "Skill or release not found" })
  @ApiResponse({
    status: 409,
    description: "Release identity, lifecycle, or artifact integrity conflict",
  })
  evaluateCompatibility(
    @Request() req: any,
    @Param("id") id: string,
    @Param("releaseId") releaseId: string,
    @Body() dto: CompatibilityQueryDto,
  ) {
    return this.distributionService.evaluateCompatibility(
      this.buildUserContext(req),
      {
        ...dto,
        skillId: id,
        releaseId,
      },
    );
  }

  @Post(":id/distributions/export")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Export one approved Claude artifact without installing it",
  })
  @ApiParam({
    name: "id",
    description: "Owning skill ID; must match body skillId",
  })
  @ApiResponse({
    status: 200,
    description:
      "Pending logical export with canonical Claude artifact; no physical installation is claimed",
  })
  @ApiResponse({
    status: 400,
    description: "Claude runtime or request payload is invalid",
  })
  @ApiResponse({ status: 403, description: "API export authorization failed" })
  @ApiResponse({
    status: 409,
    description: "Release, artifact, or compatibility is ineligible",
  })
  requestClaudeExport(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: ClaudeExportRequestDto,
  ) {
    if (dto.skillId !== id)
      throw new BadRequestException("skillId must match the route skill ID");
    return this.distributionService.requestClaudeExport(
      this.buildUserContext(req),
      dto,
    );
  }

  @Post(":id/distributions/request")
  @ApiOperation({
    summary:
      "Create a pending logical distribution operation without claiming installation",
  })
  @ApiParam({
    name: "id",
    description: "Owning skill ID; must match body skillId",
  })
  @ApiResponse({
    status: 201,
    description: "Pending operation with a public operationId",
  })
  requestInitialDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: DistributionRequestDto,
  ) {
    if (dto.skillId !== id)
      throw new BadRequestException("skillId must match the route skill ID");
    return this.distributionService.request(this.buildUserContext(req), dto);
  }

  @Post(":id/distributions/update")
  @ApiOperation({
    summary: "Request a logical update to an explicitly approved skill release",
  })
  @ApiParam({
    name: "id",
    description: "Owning skill ID; must match body skillId",
  })
  @ApiResponse({
    status: 201,
    description: "Pending, noop, or conflict distribution result",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid request payload or route/body skill mismatch",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "API distribution authorization failed",
  })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({
    status: 409,
    description: "Release, compatibility, or base evidence conflict",
  })
  requestDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: DistributionUpdateRequestDto,
  ) {
    if (dto.skillId !== id)
      throw new BadRequestException("skillId must match the route skill ID");
    return this.distributionService.request(this.buildUserContext(req), dto);
  }

  @Post(":id/distributions/rollback")
  @ApiOperation({
    summary:
      "Request a logical rollback to an explicitly approved historical skill release",
  })
  @ApiParam({
    name: "id",
    description: "Owning skill ID; must match body skillId",
  })
  @ApiResponse({
    status: 201,
    description: "Pending, noop, or conflict rollback result",
  })
  @ApiResponse({
    status: 400,
    description:
      "Invalid rollback request payload or route/body skill mismatch",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "Rollback policy or API authorization blocked the target",
  })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({
    status: 409,
    description: "Target release, compatibility, or runtime evidence conflict",
  })
  requestRollback(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: RollbackRequestDto,
  ) {
    if (dto.skillId !== id)
      throw new BadRequestException("skillId must match the route skill ID");
    return this.distributionService.requestRollback(
      this.buildUserContext(req),
      dto,
    );
  }

  @Post(":id/distributions/remove")
  @ApiOperation({
    summary: "Safely block physical remove until ownership policy is available",
  })
  removeDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: RemoveDistributionDto,
  ) {
    if (dto.skillId !== id)
      throw new BadRequestException("skillId must match the route skill ID");
    return this.distributionService.remove(this.buildUserContext(req), dto);
  }

  @Post(":id/distributions/results")
  @ApiOperation({
    summary:
      "Read real per-runtime distribution operations with a fail-closed aggregate",
  })
  multiRuntimeDistributionResults(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: MultiRuntimeDistributionResultsDto,
  ) {
    return this.distributionService.multiRuntimeResults(
      this.buildUserContext(req),
      id,
      dto.distributionIds,
    );
  }

  @Get(":id/distributions/:distributionId")
  @ApiOperation({
    summary:
      "Read one logical distribution operation and its recorded runtime evidence",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "distributionId",
    description: "Public operationId / compatibility ledger ID",
  })
  @ApiResponse({
    status: 200,
    description:
      "Logical result; succeeded is returned only with recorded runtime evidence",
  })
  getDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Param("distributionId") distributionId: string,
  ) {
    return this.distributionService.get(
      this.buildUserContext(req),
      id,
      distributionId,
    );
  }

  @Post(":id/distributions/:distributionId/execution-context")
  @ApiOperation({
    summary:
      "Issue a short-lived execution context for one pending distribution",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "distributionId",
    description: "Pending logical distribution operation ID",
  })
  @ApiResponse({
    status: 201,
    description: "Narrow execution token bound to the operation ledger row",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "API distribution authorization failed",
  })
  @ApiResponse({ status: 409, description: "Distribution is not pending" })
  executionContext(
    @Request() req: any,
    @Param("id") id: string,
    @Param("distributionId") distributionId: string,
  ) {
    return this.distributionService.executionContext(
      this.buildUserContext(req),
      id,
      distributionId,
    );
  }

  @Post(":id/distributions/:distributionId/preflight")
  @AllowSkillDistributionExecutionToken()
  @ApiOperation({
    summary:
      "Verify a pending physical distribution context before any installer mutation",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "distributionId",
    description: "Pending logical distribution operation ID",
  })
  preflightDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Param("distributionId") distributionId: string,
    @Headers("authorization") authorization?: string,
  ) {
    return this.distributionService.preflight(
      this.buildUserContext(req),
      id,
      distributionId,
      authorization,
    );
  }

  @Post(":id/distributions/:distributionId/complete")
  @ApiOperation({
    summary:
      "Record matching runtime evidence for a pending logical distribution",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "distributionId",
    description: "Logical distribution ledger ID",
  })
  @ApiResponse({
    status: 201,
    description: "Distribution applied only after hash evidence matches",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid completion evidence payload",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "API distribution authorization failed",
  })
  @ApiResponse({ status: 404, description: "Skill or distribution not found" })
  @ApiResponse({
    status: 409,
    description:
      "Observed hash or state conflicts with the pending distribution",
  })
  @AllowSkillDistributionExecutionToken()
  completeDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Param("distributionId") distributionId: string,
    @Body() dto: CompleteDistributionDto,
    @Headers("authorization") authorization?: string,
  ) {
    const user = this.buildUserContext(req);
    return authorization
      ? this.distributionService.complete(
          user,
          id,
          distributionId,
          dto,
          authorization,
        )
      : this.distributionService.complete(user, id, distributionId, dto);
  }

  @Post(":id/distributions/:distributionId/fail")
  @ApiOperation({
    summary:
      "Record a logical distribution failure without changing its previous release",
  })
  @ApiParam({ name: "id", description: "Owning skill ID" })
  @ApiParam({
    name: "distributionId",
    description: "Logical distribution ledger ID",
  })
  @ApiResponse({ status: 201, description: "Distribution failure recorded" })
  @ApiResponse({
    status: 400,
    description: "Invalid failure code or diagnostic payload",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({
    status: 403,
    description: "API distribution authorization failed",
  })
  @ApiResponse({ status: 404, description: "Skill or distribution not found" })
  @ApiResponse({
    status: 409,
    description: "Applied distributions cannot be failed",
  })
  @AllowSkillDistributionExecutionToken()
  failDistribution(
    @Request() req: any,
    @Param("id") id: string,
    @Param("distributionId") distributionId: string,
    @Body() dto: FailDistributionDto,
    @Headers("authorization") authorization?: string,
  ) {
    const user = this.buildUserContext(req);
    return authorization
      ? this.distributionService.fail(
          user,
          id,
          distributionId,
          dto,
          authorization,
        )
      : this.distributionService.fail(user, id, distributionId, dto);
  }

  @Post(":id/submissions")
  @ApiOperation({ summary: "Submit a shared skill draft for internal review" })
  @ApiResponse({
    status: 201,
    description: "Submission created and draft moved to in_review",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid submission payload, revision, or container",
  })
  @ApiResponse({
    status: 403,
    description: "Explicit edit/submit permission required",
  })
  @ApiResponse({
    status: 409,
    description: "Duplicate pending submission or invalid lifecycle",
  })
  submitForReview(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: SubmitSkillDto,
  ) {
    return this.service.submitForReview(id, this.buildUserContext(req), dto);
  }

  @Get(":id/submissions/:submissionId")
  @ApiOperation({ summary: "Get an authorized internal skill submission" })
  @ApiResponse({ status: 200, description: "Submission details" })
  @ApiResponse({ status: 404, description: "Skill or submission not found" })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiParam({ name: "submissionId", description: "Submission ID" })
  getSubmission(
    @Request() req: any,
    @Param("id") id: string,
    @Param("submissionId") submissionId: string,
  ) {
    return this.service.getSubmission(
      id,
      this.buildUserContext(req),
      submissionId,
    );
  }

  @Get(":id/submissions/:submissionId/decision")
  @ApiOperation({
    summary: "Get the recorded decision for an internal skill submission",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiParam({ name: "submissionId", description: "Submission ID" })
  @ApiResponse({
    status: 200,
    type: ReviewDecisionResponseDto,
    description: "Decision audit and release details",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid skill or submission identifier",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({
    status: 403,
    description: "Decision is not visible to this actor",
  })
  @ApiResponse({
    status: 404,
    description: "Skill, submission, or pending decision not found",
  })
  @ApiResponse({ status: 409, description: "Decision state conflict" })
  @ApiResponse({
    status: 422,
    description: "Decision query cannot be processed",
  })
  getSubmissionDecision(
    @Request() req: any,
    @Param("id") id: string,
    @Param("submissionId") submissionId: string,
  ) {
    return this.service.getSubmissionDecision(
      id,
      submissionId,
      this.buildUserContext(req),
    );
  }

  @Post("submissions/:submissionId/decision")
  @ApiOperation({ summary: "Approve or reject an internal skill submission" })
  @ApiParam({ name: "submissionId", description: "Submission ID" })
  @ApiResponse({
    status: 201,
    type: ReviewDecisionResponseDto,
    description: "Decision persisted atomically",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid decision or missing justification",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({
    status: 403,
    description: "Explicit maintainer or approver authority required",
  })
  @ApiResponse({ status: 404, description: "Submission not found" })
  @ApiResponse({
    status: 409,
    description: "Submission is no longer in review",
  })
  @ApiResponse({
    status: 422,
    description: "Decision payload cannot be processed",
  })
  decideSubmission(
    @Request() req: any,
    @Param("submissionId") submissionId: string,
    @Body() dto: DecideSubmissionDto,
  ) {
    return this.service.decideSubmission(
      submissionId,
      this.buildUserContext(req),
      dto,
    );
  }

  @Post(":id/revisions")
  createRevision(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: CreateRevisionDto,
  ) {
    return this.service.createRevision(id, this.buildUserContext(req), dto);
  }

  @Post(":id/revisions/publish")
  @ApiOperation({
    summary: "Publish a draft SkillRevision with an immutable changelog",
  })
  publishRevision(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: PublishRevisionDto,
  ) {
    return this.service.publishRevision(id, this.buildUserContext(req), dto);
  }

  @Get(":id/revisions")
  listRevisions(@Request() req: any, @Param("id") id: string) {
    return this.service.listRevisions(id, this.buildUserContext(req));
  }

  @Get(":id/releases")
  @ApiOperation({ summary: "List authorized immutable skill release history" })
  @ApiQuery({
    name: "status",
    required: false,
    enum: ["published", "approved", "deprecated", "revoked"],
  })
  @ApiQuery({ name: "limit", required: false, type: Number })
  @ApiQuery({ name: "offset", required: false, type: Number })
  @ApiResponse({
    status: 404,
    description: "Skill not found or not authorized",
  })
  listReleaseHistory(
    @Request() req: any,
    @Param("id") id: string,
    @Query() query: Record<string, unknown>,
  ) {
    // Public release terminology is "published" while persistence preserves
    // the upstream immutable revision value "approved".
    const status =
      query.status === "published"
        ? SkillLifecycleStatus.APPROVED
        : parseOptionalEnum(query.status, SkillLifecycleStatus, "status");
    if (
      status !== undefined &&
      ![
        SkillLifecycleStatus.APPROVED,
        SkillLifecycleStatus.DEPRECATED,
        SkillLifecycleStatus.REVOKED,
      ].includes(status)
    ) {
      throw new BadRequestException("Invalid release status filter");
    }
    return this.service.listReleaseHistory(id, this.buildUserContext(req), {
      status,
      limit: clampNumber(parseInt(String(query.limit ?? "20"), 10), 1, 100),
      offset: clampNumber(
        parseInt(String(query.offset ?? "0"), 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
    });
  }

  @Get(":id/releases/:releaseId")
  @ApiOperation({ summary: "Get one authorized immutable skill release" })
  @ApiResponse({
    status: 404,
    description: "Release not found or not authorized",
  })
  getReleaseHistoryItem(
    @Request() req: any,
    @Param("id") id: string,
    @Param("releaseId") releaseId: string,
  ) {
    return this.service.getReleaseHistoryItem(
      id,
      releaseId,
      this.buildUserContext(req),
    );
  }

  @Post(":id/revisions/:revisionId/submit")
  submitRevision(
    @Request() req: any,
    @Param("id") skillId: string,
    @Param("revisionId") revisionId: string,
  ) {
    return this.service.submitRevision(
      skillId,
      revisionId,
      this.buildUserContext(req),
    );
  }

  @Post(":id/revisions/:revisionId/review")
  reviewRevision(
    @Request() req: any,
    @Param("id") skillId: string,
    @Param("revisionId") revisionId: string,
    @Body() dto: ReviewRevisionDto,
  ) {
    return this.service.reviewRevision(
      skillId,
      revisionId,
      this.buildUserContext(req),
      dto,
    );
  }

  @Post(":id/revisions/:revisionId/reopen")
  reopenRevision(
    @Request() req: any,
    @Param("id") skillId: string,
    @Param("revisionId") revisionId: string,
  ) {
    return this.service.reopenRevision(
      skillId,
      revisionId,
      this.buildUserContext(req),
    );
  }

  @Post(":id/revisions/:revisionId/restore")
  @ApiOperation({
    summary: "Restore an immutable SkillRevision into a new workspace revision",
  })
  @ApiResponse({ status: 201, description: "Revision restored successfully" })
  @ApiResponse({ status: 403, description: "Edit permission required" })
  @ApiResponse({ status: 404, description: "Skill or revision not found" })
  restoreRevision(
    @Request() req: any,
    @Param("id") skillId: string,
    @Param("revisionId") revisionId: string,
  ) {
    return this.service.restoreRevision(
      skillId,
      revisionId,
      this.buildUserContext(req),
    );
  }

  @Post(":id/revisions/:revisionId/deprecate")
  @ApiOperation({
    summary: "Deprecate the current immutable SkillRevision release",
  })
  deprecateRevision(
    @Request() req: any,
    @Param("id") skillId: string,
    @Param("revisionId") revisionId: string,
    @Body() dto: LifecycleReasonDto,
  ) {
    return this.service.deprecateRevision(
      skillId,
      revisionId,
      this.buildUserContext(req),
      dto,
    );
  }

  @Post(":id/revisions/:revisionId/revoke")
  @ApiOperation({
    summary: "Revoke the current immutable SkillRevision release",
  })
  revokeRevision(
    @Request() req: any,
    @Param("id") skillId: string,
    @Param("revisionId") revisionId: string,
    @Body() dto: LifecycleReasonDto,
  ) {
    return this.service.revokeRevision(
      skillId,
      revisionId,
      this.buildUserContext(req),
      dto,
    );
  }

  @Get(":id/maintainers")
  @ApiOperation({
    summary:
      "List explicit editor grants for a skill (maintainers compatibility route)",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  listMaintainers(@Request() req: any, @Param("id") id: string) {
    return this.service.listMaintainers(id, this.buildUserContext(req));
  }

  @Get(":id/maintainers/audit")
  @ApiOperation({
    summary: "List editor grant audit events (maintainers compatibility route)",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  listMaintainerGrantAudits(@Request() req: any, @Param("id") id: string) {
    return this.service.listMaintainerGrantAudits(
      id,
      this.buildUserContext(req),
    );
  }

  @Post(":id/maintainers")
  // Authentication is the base guard; only server-side skills:manage can
  // grant editor access after SkillsService validates the skill container.
  @ApiOperation({
    summary:
      "Grant explicit editor access to a skill (maintainers compatibility route)",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  grantMaintainer(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: CreateMaintainerGrantDto,
  ) {
    return this.service.grantMaintainer(
      id,
      this.buildUserContext(req),
      dto.user_id,
    );
  }

  @Delete(":id/maintainers/:userId")
  // Do not require skills:update here: SkillsService is the sole policy
  // authority and requires server-side skills:manage for editor revocation.
  @ApiOperation({
    summary:
      "Revoke explicit editor access from a skill (maintainers compatibility route)",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiParam({ name: "userId", description: "Maintainer user ID" })
  revokeMaintainer(
    @Request() req: any,
    @Param("id") id: string,
    @Param("userId") userId: string,
  ) {
    return this.service.revokeMaintainer(
      id,
      this.buildUserContext(req),
      userId,
    );
  }

  @Get(":id/lifecycle")
  @ApiOperation({
    summary: "Get authorized administrative skill lifecycle history",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiResponse({ status: 400, description: "Invalid identifier" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({
    status: 403,
    description: "Explicit lifecycle read authority required",
  })
  @ApiResponse({ status: 404, description: "Skill not found" })
  getLifecycle(@Request() req: any, @Param("id") id: string) {
    return this.service.getLifecycle(id, this.buildUserContext(req));
  }

  @Post(":id/archive")
  @ApiOperation({ summary: "Archive a published internal skill" })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiResponse({
    status: 201,
    description: "Published skill archived with an audit transition",
  })
  @ApiResponse({ status: 400, description: "Invalid request" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({
    status: 403,
    description: "Explicit lifecycle authority is required",
  })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({
    status: 409,
    description: "Only published skills can be archived",
  })
  @ApiResponse({ status: 422, description: "A lifecycle reason is required" })
  archive(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: LifecycleReasonDto,
  ) {
    return this.service.archive(id, this.buildUserContext(req), dto);
  }

  @Post(":id/revoke")
  @ApiOperation({ summary: "Revoke a published internal skill" })
  @ApiParam({ name: "id", description: "Skill ID" })
  @ApiResponse({
    status: 201,
    description: "Published skill revoked with an audit transition",
  })
  @ApiResponse({ status: 400, description: "Invalid request" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({
    status: 403,
    description: "Explicit lifecycle authority is required",
  })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({
    status: 409,
    description: "Only published skills can be revoked",
  })
  @ApiResponse({ status: 422, description: "A lifecycle reason is required" })
  revoke(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: LifecycleReasonDto,
  ) {
    return this.service.revoke(id, this.buildUserContext(req), dto);
  }

  @Get(":id")
  @ApiOperation({ summary: "Get a skill by ID" })
  @ApiResponse({ status: 200, description: "Skill found" })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiParam({ name: "id", description: "Skill ID" })
  findOne(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.get(id, user);
  }

  @Patch(":id")
  // Personal author, shared owner/admin/manage, or active grant is checked by the service.
  @ApiOperation({ summary: "Update a skill" })
  @ApiResponse({ status: 200, description: "Skill updated successfully" })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiParam({ name: "id", description: "Skill ID" })
  update(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: UpdateSkillDto,
  ) {
    const user = this.buildUserContext(req);
    return this.service.update(id, user, dto);
  }

  @Post(":id/trash")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Remove a skill from the active library" })
  @ApiResponse({ status: 200, description: "Skill moved to trash" })
  @ApiResponse({ status: 403, description: "Delete permission required" })
  @ApiResponse({ status: 404, description: "Skill not found" })
  trash(@Request() req: any, @Param("id") id: string) {
    return this.service.trash(id, this.buildUserContext(req));
  }

  @Delete(":id")
  @RequireSudo()
  @ApiOperation({ summary: "Delete a skill" })
  @ApiResponse({ status: 200, description: "Skill deleted successfully" })
  @ApiResponse({ status: 404, description: "Skill not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiResponse({
    status: 409,
    description:
      "Skill has approved, submitted, distributed, or grant-audited history and must be retained",
  })
  @ApiParam({ name: "id", description: "Skill ID" })
  remove(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.delete(id, user);
  }

  private buildUserContext(req: any): UserContext {
    const context: UserContext = {
      userId: req.user.userId,
      tenantId: req.user.tenantId ?? null,
      teamId: req.user.teamId ?? null,
      permissions: req.user.permissions ?? [],
    };
    const correlationId =
      headerValue(req, "x-correlation-id") ?? headerValue(req, "x-request-id");
    const requestId = headerValue(req, "x-request-id") ?? req.id;
    const channel = parseAuditChannel(headerValue(req, "x-allye-channel"));
    if (correlationId) context.correlationId = correlationId;
    if (requestId) context.requestId = requestId;
    if (channel) context.channel = channel;
    if (Array.isArray(req.user.teamIds)) {
      context.teamIds = req.user.teamIds;
    }
    if (req.user.activeTeamId !== undefined) {
      context.activeTeamId = req.user.activeTeamId;
    }
    if (Array.isArray(req.user.authorizedTeamIds)) {
      context.authorizedTeamIds = req.user.authorizedTeamIds;
    }
    return context;
  }

  private parseListOptions(query: Record<string, any>): InternalSkillFilters {
    if (query.scope === "marketplace") rejectMarketplace();
    const teamId = parseOptionalTeamId(query.team_id);
    return {
      limit: clampNumber(parseInt(query.limit ?? "20", 10), 1, 100),
      offset: clampNumber(
        parseInt(query.offset ?? "0", 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      scope: parseOptionalEnum(query.scope, SkillScope, "scope"),
      category: parseOptionalEnum(query.category, SkillCategory, "category"),
      ownerId: parseOptionalString(query.ownerId ?? query.owner_id),
      lifecycle: parseOptionalEnum(
        query.lifecycle,
        SkillRevisionStatus,
        "lifecycle",
      ),
      status: parseOptionalEnum(query.status, SkillRevisionStatus, "status"),
      runtime: parseOptionalString(query.runtime),
      query: parseOptionalString(query.query),
      includeContent: toBoolean(query.content, false),
      // The default /skills contract is the official library. Workspaces that
      // intentionally need drafts must opt out explicitly.
      officialOnly: toBoolean(query.officialOnly, true),
      orderBy: query.orderBy,
      // Omitted (not undefined) without team_id, so the listing is unchanged.
      ...(teamId ? { teamId } : {}),
    };
  }
}

function headerValue(req: any, name: string): string | undefined {
  const value = req.headers?.[name] ?? req.headers?.[name.toLowerCase()];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseAuditChannel(value: string | undefined): UserContext["channel"] {
  return value === "app" ||
    value === "mcp" ||
    value === "plugin" ||
    value === "api"
    ? value
    : undefined;
}

function parseOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * Explicit team filter of GET /skills. Absent or empty means no filter. Never
 * trimmed or coerced: arrays, objects and non-UUID strings are a 400.
 */
function parseOptionalTeamId(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !isUUID(value)) {
    throw new BadRequestException("team_id must be a UUID");
  }
  return value.toLowerCase();
}

function parseOptionalEnum<T extends string>(
  value: unknown,
  enumObject: Record<string, T>,
  name: string,
): T | undefined {
  const parsed = parseOptionalString(value);
  if (parsed === undefined) return undefined;
  if (Object.values(enumObject).includes(parsed as T)) return parsed as T;
  throw new BadRequestException(`Invalid ${name} filter`);
}

function clampNumber(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, value));
}

function toBoolean(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") {
      return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "no") {
      return false;
    }
  }

  return defaultValue;
}
