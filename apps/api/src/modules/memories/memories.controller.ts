import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Logger,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Response } from "express";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiResponse,
} from "@nestjs/swagger";
import { I18nService } from "nestjs-i18n";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { RequireSudo } from '../../access/permissions/decorators/sudo.decorator.js';
import { MemoryScopeGuard } from "./memory-scope.guard.js";
import { MemoriesService } from "./memories.service.js";
import { SmartMemoryService } from "./smart-memory.service.js";
import { MemoryGraphService } from "./memory-graph.service.js";
import { CreateMemoryDto, UpdateMemoryDto } from "./dto/create-memory.dto.js";
import { SaveMemoryDto, SaveMemoryResponseDto } from "./dto/save-memory.dto.js";
import {
  SearchMemoryDto,
  SearchMemoryResultDto,
} from "./dto/search-memory.dto.js";
import {
  FullGraphQueryDto,
  FullGraphResponseDto,
  GraphQueryDto,
  GraphResponseDto,
  RelationsQueryDto,
  RelationsResponseDto,
} from "./dto/graph.dto.js";
import { MEMORY_SECTORS } from "./sector-heuristics.js";
import { parseListMemoriesQuery } from "./dto/list-memories-query.dto.js";
import { MemoryStatsResponseDto } from "./dto/stats.dto.js";
import { PreferencesBriefingResponseDto } from "./dto/preferences.dto.js";
import { MemoryListOptions } from "./infrastructure/memories.repository.js";
import { MemorySkillLinkService } from "./memory-skill-link.service.js";
import {
  CreateMemorySkillLinkDto,
  MemorySkillLinkResponseDto,
  UpdateMemorySkillLinkDto,
} from "./dto/memory-skill-link.dto.js";
import { MemoryVisibilityScope } from "./domain/memory-access.policy.js";
import {
  MemoryRequestContext,
  visibleTeamIds,
} from "./memory-request-context.js";
import { RelocationService } from "./relocation.service.js";
import { getRequestStartedAt } from "../../common/http/request-started-at.js";
import {
  ApplyRelocationsDto,
  ApplyRelocationsResponseDto,
  DismissRelocationResponseDto,
  RelocationCandidatesQueryDto,
  RelocationCandidatesResponseDto,
} from "./dto/relocation.dto.js";

/**
 * Builds the memory request context from `req.user` as populated by
 * AuthGuard: `teamId` is the membership-validated active team (absent
 * for multi-team users without X-Team-Id / ?teamId). Scope is NEVER
 * read from the client — it is derived from the sector server-side.
 */
function toMemoryContext(req: any): MemoryRequestContext {
  // ALY-37.7 (AC-14): the entry middleware's server-side stamp; absent for
  // non-HTTP callers and tests (the service then starts the clock itself).
  const requestStartedAt = getRequestStartedAt(req);
  return {
    userId: req.user.userId,
    activeTeamId: req.user.teamId ?? null,
    tenantId: req.user.tenantId,
    teamIds: req.user.teamIds ?? [],
    // AuthGuard's memory-route hook (AC-26): the attempted id stays untrusted
    // and is never forwarded, only the fact that it was ignored.
    ...(typeof req.rejectedTeamId === "string" ? { teamHeaderRejected: true } : {}),
    ...(requestStartedAt !== undefined ? { requestStartedAt } : {}),
  };
}

/** Visibility scope of the caller, for the author-only mutation checks. */
function toMemoryScope(req: any): MemoryVisibilityScope {
  const ctx = toMemoryContext(req);
  return {
    userId: ctx.userId,
    tenantId: ctx.tenantId ?? null,
    teamIds: visibleTeamIds(ctx),
  };
}

@ApiTags("memories")
@ApiBearerAuth()
// AuthGuard first (identity, team header hook), then the scope guard (ALY-36.16, AC-22).
@UseGuards(AuthGuard, MemoryScopeGuard)
@Controller("memories")
export class MemoriesController {
  private readonly logger = new Logger(MemoriesController.name);

  constructor(
    private readonly service: MemoriesService,
    private readonly smartMemoryService: SmartMemoryService,
    private readonly graphService: MemoryGraphService,
    private readonly skillLinkService: MemorySkillLinkService,
    private readonly relocationService: RelocationService,
    private readonly i18n: I18nService,
  ) {}

  @Post("save")
  @ApiOperation({
    summary: "Smart save memory - creates or updates based on similarity",
  })
  @ApiResponse({
    status: 200,
    description: "Memory saved successfully",
    type: SaveMemoryResponseDto,
  })
  @ApiResponse({ status: 400, description: "Bad request" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  save(
    @Request() req: any,
    @Body() saveMemoryDto: SaveMemoryDto,
  ): Promise<SaveMemoryResponseDto> {
    return this.smartMemoryService.save(toMemoryContext(req), saveMemoryDto);
  }

  @Post("search")
  @ApiOperation({
    summary: "Search memories using semantic similarity (embeddings)",
  })
  @ApiResponse({
    status: 200,
    description: "List of relevant memories with content and similarity scores",
    type: [SearchMemoryResultDto],
  })
  @ApiResponse({ status: 400, description: "Bad request" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  search(
    @Request() req: any,
    @Body() searchDto: SearchMemoryDto,
  ): Promise<SearchMemoryResultDto[]> {
    return this.smartMemoryService.search(toMemoryContext(req), searchDto);
  }

  @Get()
  @ApiOperation({
    summary:
      "List the current user's memories, newest-updated first by default; include_team=true adds visible team memories. The filtered total (ignoring limit/offset) is in X-Total-Count",
  })
  @ApiQuery({ name: "limit", required: false, type: Number, description: "Page size, 1-100 (default 100)" })
  @ApiQuery({ name: "offset", required: false, type: Number, description: "Rows to skip, 0-10000 (above is a 400)" })
  @ApiQuery({
    name: "sort",
    required: false,
    enum: ["updatedAt", "createdAt", "priority"],
    description:
      "Sort key. Omitted or an unknown string sorts by updatedAt; an array or object is a 400. Ties always break by id ascending",
  })
  @ApiQuery({
    name: "order",
    required: false,
    enum: ["asc", "desc"],
    description: "Sort direction (default desc); any other value is a 400",
  })
  @ApiQuery({
    name: "scope",
    required: false,
    enum: ["personal", "team"],
    description: "Only memories of this scope within the visible union; any other value is a 400",
  })
  @ApiQuery({
    name: "sectors",
    required: false,
    enum: MEMORY_SECTORS,
    isArray: true,
    description: "Sectors, CSV (a,b) or repeated (sectors=a&sectors=b); any-match, ANDed with `sector`; a bad value is a 400",
  })
  @ApiQuery({ name: "sector", required: false, enum: MEMORY_SECTORS, description: "Filter by one sector" })
  @ApiQuery({ name: "tags", required: false, type: [String], description: "Tags, CSV or repeated; any-match" })
  @ApiQuery({ name: "query", required: false, type: String, description: "Substring filter on title and content" })
  @ApiQuery({ name: "include_team", required: false, type: Boolean, description: "Exactly `true` adds visible team memories" })
  @ApiResponse({
    status: 200,
    description:
      "List of memories. Header X-Total-Count: filtered total ignoring limit/offset (omitted only if the count query times out)",
    headers: {
      "X-Total-Count": { description: "Filtered total, ignoring limit and offset", schema: { type: "integer" } },
    },
  })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED naming the invalid parameter" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  async findAll(
    @Request() req: any,
    @Query() query: Record<string, any>,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const ctx = toMemoryContext(req);
    const includeContent = toBoolean(query.content, false);

    // AC-23: limit <= 100, 0 <= offset <= 10000, tags <= 20, query <= 2000 code points;
    // a bad value is a 400 naming the parameter (no silent clamp).
    const {
      limit,
      offset,
      tags,
      sector,
      sectors,
      scope,
      order,
      sort,
      query: searchQuery,
    } = parseListMemoriesQuery(query);

    const filters: MemoryListOptions = {
      includeContent,
      limit,
      offset,
      query: searchQuery,
      tags,
      sector,
      sectors,
      scope,
      priorityGte: mapImportanceToScore(asString(query.importance)),
      orphansOnly: toBoolean(query.orphans, false),
      // ALY-126 BR-01: the newest-first default lives here only; the
      // repository and service defaults stay priority for internal callers.
      sort: sort ?? "updatedAt",
      order,
      includeRelations: toBoolean(query.include_relations, false),
      // Owner-only unless the exact string 'true' is sent (D-05, AC-06).
      includeTeam: query.include_team === "true",
      tenantId: ctx.tenantId ?? null,
      teamIds: visibleTeamIds(ctx),
    };

    const [items, total] = await Promise.all([
      this.service.list(ctx.userId, filters),
      this.countOrSkip(ctx, filters),
    ]);
    if (total !== null) {
      res?.setHeader("X-Total-Count", String(total));
    }
    return items;
  }

  /**
   * Total for the list filters. A statement timeout never fails the page
   * (ALY-126 D-08): the total is dropped (null) and only ids/type are logged.
   */
  private async countOrSkip(
    ctx: MemoryRequestContext,
    filters: MemoryListOptions,
  ): Promise<number | null> {
    try {
      return await this.service.count(ctx.userId, filters);
    } catch (error) {
      const code = statementTimeoutCode(error);
      if (code === null) throw error;
      this.logger.warn(
        `Memory list total skipped: count query timed out (${code}) userId=${ctx.userId} tenantId=${ctx.tenantId ?? "none"}`,
      );
      return null;
    }
  }

  @Get("stats")
  @ApiOperation({ summary: "Aggregate stats for the Memories dashboard" })
  @ApiResponse({
    status: 200,
    description: "Memories stats (counts + top connected node)",
    type: MemoryStatsResponseDto,
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  getStats(@Request() req: any): Promise<MemoryStatsResponseDto> {
    const ctx = toMemoryContext(req);
    return this.service.getStats(ctx.userId, visibleTeamIds(ctx), ctx.tenantId ?? null);
  }

  // Static route: must stay declared before @Get(":id") or "tags" is
  // captured as an :id param (same constraint as @Get("stats")).
  @Get("tags")
  @ApiOperation({
    summary: "Tag names of the caller's visible memories, most frequent first",
  })
  @ApiResponse({
    status: 200,
    description: "Tag names ordered by frequency then name (max 100)",
    schema: { type: "array", items: { type: "string" } },
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Missing memories:select" })
  listTags(@Request() req: any): Promise<string[]> {
    const ctx = toMemoryContext(req);
    return this.service.listTagNames(ctx.userId, visibleTeamIds(ctx), ctx.tenantId ?? null);
  }

  // Static route: must stay declared before @Get(":id") or "graph"
  // gets captured as an :id param (same constraint as @Get("stats")).
  @Get("graph")
  @ApiOperation({
    summary:
      "Full graph visible to the caller (personal + active-team union)",
  })
  @ApiResponse({
    status: 200,
    description: "Full visible graph (nodes + edges + stats)",
    type: FullGraphResponseDto,
  })
  @ApiResponse({ status: 408, description: "Graph query timed out" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  getFullGraph(
    @Request() req: any,
    @Query() query: FullGraphQueryDto,
  ): Promise<FullGraphResponseDto> {
    return this.graphService.getFullGraph(
      {
        userId: req.user.userId,
        visibleTeamIds: visibleTeamIds(toMemoryContext(req)),
        tenantId: toMemoryScope(req).tenantId,
      },
      query,
    );
  }

  // Static route: must stay declared before @Get(":id") (same constraint
  // as @Get("stats")/@Get("graph") above).
  @Get("preferences")
  @ApiOperation({
    summary:
      "Pinned preferences briefing — deterministic, small-budget read of the personal 'preferences' sector, no semantic search",
  })
  @ApiResponse({
    status: 200,
    description: "Pinned preferences within a small item/char budget",
    type: PreferencesBriefingResponseDto,
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  getPreferences(
    @Request() req: any,
  ): Promise<PreferencesBriefingResponseDto> {
    // ALY-193 BR-07/D-24: the tenant comes only from the guard-resolved
    // req.user, for every principal; none resolved → null (empty briefing).
    const ctx = toMemoryContext(req);
    return this.service.getPreferencesBriefing(ctx.userId, ctx.tenantId ?? null);
  }

  // Static routes: must stay declared before @Get(":id") (same constraint
  // as @Get("stats")/@Get("graph") above).
  @Get("relocation-candidates")
  @ApiOperation({
    summary:
      "List personal/knowledge memories left over by the F1 backfill, each with a non-persisted sector/scope suggestion",
  })
  @ApiResponse({ status: 200, type: RelocationCandidatesResponseDto })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  listRelocationCandidates(
    @Request() req: any,
    @Query() query: RelocationCandidatesQueryDto,
  ): Promise<RelocationCandidatesResponseDto> {
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    return this.relocationService
      .listCandidates(toMemoryContext(req), { limit, offset })
      .then((result) => ({ ...result, limit, offset }));
  }

  @Post("relocation-candidates/apply")
  @ApiOperation({
    summary:
      "Apply user-approved relocations — each routed through the same ConflictResolverService smart-save uses",
  })
  @ApiResponse({ status: 200, type: ApplyRelocationsResponseDto })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  async applyRelocations(
    @Request() req: any,
    @Body() dto: ApplyRelocationsDto,
  ): Promise<ApplyRelocationsResponseDto> {
    const results = await this.relocationService.applyRelocations(
      toMemoryContext(req),
      dto.relocations,
    );
    return { results };
  }

  @Post("relocation-candidates/dismiss")
  @ApiOperation({
    summary:
      "Dismiss the one-time relocation prompt without applying any relocation",
  })
  @ApiResponse({ status: 200, type: DismissRelocationResponseDto })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  async dismissRelocation(
    @Request() req: any,
  ): Promise<DismissRelocationResponseDto> {
    await this.relocationService.dismiss(toMemoryContext(req));
    return { dismissed: true };
  }

  @Get(":id")
  @ApiOperation({ summary: "Get a memory by ID" })
  @ApiResponse({ status: 200, description: "Memory found" })
  @ApiResponse({ status: 404, description: "Memory not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  async findOne(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Query("content") content?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const returnContent = toBoolean(content, false);
    const ctx = toMemoryContext(req);
    const memory = await this.service.getReadable(
      { userId: ctx.userId, tenantId: ctx.tenantId ?? null, teamIds: visibleTeamIds(ctx) },
      id,
      returnContent,
    );
    res?.setHeader("ETag", (memory as any).updated_at?.toISOString() ?? "");
    return memory;
  }

  @Patch(":id")
  @ApiOperation({ summary: "Update a memory" })
  @ApiResponse({ status: 200, description: "Memory updated successfully" })
  @ApiResponse({ status: 400, description: "Malformed id" })
  @ApiResponse({ status: 403, description: "Visible but not authored by the caller" })
  @ApiResponse({ status: 404, description: "Memory not found" })
  @ApiResponse({ status: 409, description: "Conflict — remote is newer than If-Match" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  async update(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() updateMemoryDto: UpdateMemoryDto,
    @Headers("if-match") ifMatch?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const result = await this.service.update(toMemoryScope(req), id, updateMemoryDto, ifMatch);
    res?.setHeader("ETag", (result as any).updated_at?.toISOString() ?? "");
    return result;
  }

  @Delete(":id")
  @RequireSudo()
  @ApiOperation({ summary: "Delete a memory" })
  @ApiResponse({ status: 200, description: "Memory deleted successfully" })
  @ApiResponse({ status: 404, description: "Memory not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  remove(@Request() req: any, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.delete(toMemoryScope(req), id);
  }

  @Post(":id/access")
  @ApiOperation({ summary: "Update access count for a memory" })
  @ApiResponse({ status: 200, description: "Access count updated" })
  @ApiResponse({ status: 404, description: "Memory not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  updateAccess(@Request() req: any, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.updateAccessCount(toMemoryScope(req), id);
  }

  @Get(":id/graph")
  @ApiOperation({
    summary: "Graph neighborhood around a memory (BFS, depth-limited)",
  })
  @ApiResponse({
    status: 200,
    description: "Subgraph returned",
    type: GraphResponseDto,
  })
  @ApiResponse({ status: 404, description: "Memory not found" })
  @ApiResponse({ status: 408, description: "Graph traversal timed out" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  getGraph(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Query() query: GraphQueryDto,
  ): Promise<GraphResponseDto> {
    return this.graphService.getGraph(
      req.user.userId,
      id,
      query,
      req.user.teamId ?? null,
      toMemoryScope(req),
    );
  }

  @Get(":id/relations")
  @ApiOperation({
    summary: "Direct (1-hop) incoming/outgoing relations of a memory",
  })
  @ApiResponse({
    status: 200,
    description: "Relations returned",
    type: RelationsResponseDto,
  })
  @ApiResponse({ status: 404, description: "Memory not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  getRelations(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Query() query: RelationsQueryDto,
  ): Promise<RelationsResponseDto> {
    return this.graphService.getRelations(
      req.user.userId,
      id,
      query,
      toMemoryScope(req),
    );
  }

  @Post(":id/skill-links")
  @ApiOperation({ summary: "Link a skill to a memory" })
  @ApiResponse({ status: 200, type: MemorySkillLinkResponseDto })
  @ApiResponse({ status: 400, description: "Malformed memory id or skill_id (not a UUID)" })
  @ApiResponse({ status: 403, description: "Memory is visible but not authored by the caller" })
  @ApiResponse({
    status: 404,
    description:
      "Memory not found, or skill not found / not viewable by the caller (indistinguishable)",
  })
  createSkillLink(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: CreateMemorySkillLinkDto,
  ): Promise<MemorySkillLinkResponseDto> {
    return this.skillLinkService.createLink(toMemoryScope(req), id, dto);
  }

  @Delete(":id/skill-links/:skillId")
  @ApiOperation({ summary: "Unlink a skill from a memory" })
  @ApiResponse({ status: 200, description: "Link removed" })
  @ApiResponse({ status: 404, description: "Memory not found" })
  deleteSkillLink(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("skillId", ParseUUIDPipe) skillId: string,
  ) {
    return this.skillLinkService.deleteLink(toMemoryScope(req), id, skillId);
  }

  @Get(":id/skill-links")
  @ApiOperation({ summary: "List skills linked to a memory" })
  @ApiResponse({ status: 200, type: [MemorySkillLinkResponseDto] })
  @ApiResponse({ status: 404, description: "Memory not found" })
  getSkillLinks(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
  ): Promise<MemorySkillLinkResponseDto[]> {
    return this.skillLinkService.getMemorySkillLinks(toMemoryScope(req), id);
  }

  @Patch(":id/skill-links/:skillId")
  @ApiOperation({ summary: "Update a memory-skill link strength" })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 404, description: "Memory not found" })
  async updateSkillLink(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("skillId", ParseUUIDPipe) skillId: string,
    @Body() dto: UpdateMemorySkillLinkDto,
  ) {
    // Authorize first, even when the body would write nothing (403/404 must
    // not depend on the payload).
    const scope = toMemoryScope(req);
    await this.service.requireOwned(scope, id);
    if (dto.strength !== undefined) {
      return this.skillLinkService.updateStrength(scope, id, skillId, dto.strength);
    }
    return { success: true };
  }
}

function mapImportanceToScore(value?: string | null): number | undefined {
  if (!value) {
    return undefined;
  }

  const normalized = value.toLowerCase();
  switch (normalized) {
    case "low":
      return 0.2;
    case "medium":
      return 0.5;
    case "high":
      return 0.7;
    case "critical":
      return 0.9;
    default:
      return undefined;
  }
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}

/**
 * By code, never by message: SQLSTATE 57014 (query_canceled, statement timeout)
 * as the driver or Prisma's raw-query error carries it, or Prisma's P2028
 * (the transaction ran out of time). Returns the code to log, or null.
 */
function statementTimeoutCode(error: unknown): string | null {
  const e = error as { code?: unknown; meta?: { code?: unknown } } | null;
  for (const candidate of [e?.code, e?.meta?.code]) {
    if (candidate === "57014" || candidate === "P2028") return candidate;
  }
  return null;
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
