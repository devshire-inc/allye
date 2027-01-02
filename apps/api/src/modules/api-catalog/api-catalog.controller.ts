import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  BadRequestException,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { isUUID } from "class-validator";
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import {
  RequireRead,
  RequireWrite,
  RequireUpdate,
  RequireDelete,
  RequireManage,
} from "../../access/permissions/decorators/permissions.decorator.js";
import { TeamScoped } from "../../access/permissions/decorators/team-scope.decorator.js";
import { RequireSudo } from '../../access/permissions/decorators/sudo.decorator.js';
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { ApiCatalogService } from "./api-catalog.service.js";
import {
  ImportFileDto,
  ImportUrlDto,
  UpdateSpecificationDto,
  UpdateEndpointDto,
  CreateEnvironmentDto,
  UpdateEnvironmentDto,
  ReorderEnvironmentsDto,
  CreateVersionDto,
} from "./dto/api-catalog.dto.js";
import { ApiLifecycleStatus } from "@prisma/client";

interface UserContext {
  userId: string;
  tenantId: string;
  teamId: string;
  teamIds: string[];
}

@ApiTags("api-catalog")
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionsGuard, TeamScopeGuard)
@Controller("api-catalog")
export class ApiCatalogController {
  constructor(private readonly service: ApiCatalogService) {}

  @Get()
  @RequireRead(ClientModule.API_CATALOG)
  @TeamScoped(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "List API specifications" })
  @ApiResponse({
    status: 200,
    description: "Paginated list of specifications with meta info",
  })
  @ApiResponse({ status: 400, description: "team_id is not a UUID" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "limit",
    required: false,
    type: Number,
    description: "Items per page (1-100, default: 20)",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    type: Number,
    description: "Number of items to skip",
  })
  @ApiQuery({
    name: "team_id",
    required: false,
    type: String,
    format: "uuid",
    description:
      "Only APIs of this team (UUID). A team the caller is not in yields an empty page.",
  })
  @ApiQuery({
    name: "status",
    required: false,
    type: String,
    description: "Filter by status (can be repeated for multiple values)",
    example: "published",
  })
  @ApiQuery({
    name: "query",
    required: false,
    type: String,
    description: "Search in title, description and slug",
  })
  @ApiQuery({
    name: "tags",
    required: false,
    type: String,
    description: "Filter by tags (comma-separated or repeated)",
  })
  @ApiQuery({
    name: "teamId",
    required: false,
    type: String,
    description: "Filter by team ID",
  })
  @ApiQuery({
    name: "openapiVersion",
    required: false,
    type: String,
    description:
      "Filter by OpenAPI version (v2_0, v3_0, v3_1 - can be repeated)",
  })
  @ApiQuery({
    name: "createdAfter",
    required: false,
    type: String,
    description: "Filter by creation date (ISO 8601)",
  })
  @ApiQuery({
    name: "createdBefore",
    required: false,
    type: String,
    description: "Filter by creation date (ISO 8601)",
  })
  @ApiQuery({
    name: "createdBy",
    required: false,
    type: String,
    description: "Filter by creator user ID",
  })
  @ApiQuery({
    name: "hasEndpoints",
    required: false,
    type: Boolean,
    description: "Filter by having endpoints (true/false)",
  })
  @ApiQuery({
    name: "sortBy",
    required: false,
    enum: ["title", "created_at", "updated_at", "slug"],
    description: "Sort field",
  })
  @ApiQuery({
    name: "sortOrder",
    required: false,
    enum: ["asc", "desc"],
    description: "Sort order",
  })
  list(@Request() req: any, @Query() query: Record<string, any>) {
    const user = this.buildUserContext(req);
    const teamFilter = parseTeamFilter(query.team_id);

    const sortBy = ["title", "created_at", "updated_at", "slug"].includes(
      query.sortBy,
    )
      ? query.sortBy
      : undefined;
    const sortOrder = ["asc", "desc"].includes(query.sortOrder)
      ? query.sortOrder
      : undefined;

    const options = {
      limit: clampNumber(parseInt(query.limit ?? "20", 10), 1, 100),
      offset: clampNumber(
        parseInt(query.offset ?? "0", 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      status: parseArrayParam(query.status) as ApiLifecycleStatus[] | undefined,
      query: asString(query.query),
      tags: parseTags(query.tags),
      teamId: asString(query.teamId),
      openapiVersion: parseArrayParam(query.openapiVersion),
      createdAfter: parseDate(query.createdAfter),
      createdBefore: parseDate(query.createdBefore),
      createdBy: asString(query.createdBy),
      hasEndpoints: parseBoolean(query.hasEndpoints),
      sortBy,
      sortOrder,
      ...(teamFilter ? { teamFilter } : {}),
    };

    return this.service.list(user, options);
  }

  @Get("search/apis")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Full-text search in API specifications" })
  @ApiResponse({
    status: 200,
    description: "Search results with relevance ranking",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "q",
    required: true,
    type: String,
    description: "Search query (searches in title, description)",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    type: Number,
    description: "Items per page (1-100, default: 20)",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    type: Number,
    description: "Number of items to skip",
  })
  @ApiQuery({
    name: "status",
    required: false,
    enum: ["draft", "published", "deprecated", "retired"],
  })
  @ApiQuery({
    name: "tags",
    required: false,
    type: String,
    description: "Filter by tags (comma-separated)",
  })
  async searchApis(@Request() req: any, @Query() query: Record<string, any>) {
    const user = this.buildUserContext(req);

    if (
      !query.q ||
      typeof query.q !== "string" ||
      query.q.trim().length === 0
    ) {
      throw new BadRequestException("Query parameter 'q' is required");
    }

    const visibility = await this.service.getVisibility(user);

    return this.service.searchApis(user.tenantId, query.q, {
      visibility,
      limit: clampNumber(parseInt(query.limit ?? "20", 10), 1, 100),
      offset: clampNumber(
        parseInt(query.offset ?? "0", 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      status: query.status as ApiLifecycleStatus | undefined,
      tags: parseTags(query.tags),
    });
  }

  @Get("search/endpoints")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Full-text search in API endpoints" })
  @ApiResponse({
    status: 200,
    description: "Search results with relevance ranking",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "q",
    required: true,
    type: String,
    description: "Search query (searches in path, summary, description)",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    type: Number,
    description: "Items per page (1-100, default: 20)",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    type: Number,
    description: "Number of items to skip",
  })
  @ApiQuery({
    name: "specificationId",
    required: false,
    type: String,
    description: "Filter by specification ID",
  })
  @ApiQuery({
    name: "method",
    required: false,
    enum: ["get", "post", "put", "patch", "delete", "options", "head"],
    description: "Filter by HTTP method",
  })
  async searchEndpoints(@Request() req: any, @Query() query: Record<string, any>) {
    const user = this.buildUserContext(req);

    if (
      !query.q ||
      typeof query.q !== "string" ||
      query.q.trim().length === 0
    ) {
      throw new BadRequestException("Query parameter 'q' is required");
    }

    const visibility = await this.service.getVisibility(user);

    return this.service.searchEndpoints(user.tenantId, query.q, {
      visibility,
      limit: clampNumber(parseInt(query.limit ?? "20", 10), 1, 100),
      offset: clampNumber(
        parseInt(query.offset ?? "0", 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      specificationId: asString(query.specificationId),
      method: asString(query.method),
    });
  }

  @Get("semantic/apis")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({
    summary: "Semantic search in API specifications using embeddings",
  })
  @ApiResponse({
    status: 200,
    description: "Search results with similarity scores",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "q",
    required: true,
    type: String,
    description: "Natural language query for semantic search",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    type: Number,
    description: "Items per page (1-100, default: 20)",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    type: Number,
    description: "Number of items to skip",
  })
  @ApiQuery({
    name: "threshold",
    required: false,
    type: Number,
    description: "Minimum similarity threshold (0-1, default: 0.7)",
  })
  @ApiQuery({
    name: "status",
    required: false,
    enum: ["draft", "published", "deprecated", "retired"],
  })
  @ApiQuery({
    name: "tags",
    required: false,
    type: String,
    description: "Filter by tags (comma-separated)",
  })
  async semanticSearchApis(@Request() req: any, @Query() query: Record<string, any>) {
    const user = this.buildUserContext(req);

    if (
      !query.q ||
      typeof query.q !== "string" ||
      query.q.trim().length === 0
    ) {
      throw new BadRequestException("Query parameter 'q' is required");
    }

    const threshold = query.threshold
      ? clampNumber(parseFloat(query.threshold), 0, 1)
      : undefined;

    const visibility = await this.service.getVisibility(user);

    return this.service.semanticSearchApis(user.tenantId, query.q, {
      visibility,
      limit: clampNumber(parseInt(query.limit ?? "20", 10), 1, 100),
      offset: clampNumber(
        parseInt(query.offset ?? "0", 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      threshold,
      status: query.status as ApiLifecycleStatus | undefined,
      tags: parseTags(query.tags),
    }, user.userId);
  }

  @Get("semantic/endpoints")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({
    summary: "Semantic search in API endpoints using embeddings",
  })
  @ApiResponse({
    status: 200,
    description: "Search results with similarity scores",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "q",
    required: true,
    type: String,
    description: "Natural language query for semantic search",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    type: Number,
    description: "Items per page (1-100, default: 20)",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    type: Number,
    description: "Number of items to skip",
  })
  @ApiQuery({
    name: "threshold",
    required: false,
    type: Number,
    description: "Minimum similarity threshold (0-1, default: 0.7)",
  })
  @ApiQuery({
    name: "specificationId",
    required: false,
    type: String,
    description: "Filter by specification ID",
  })
  @ApiQuery({
    name: "method",
    required: false,
    enum: ["get", "post", "put", "patch", "delete", "options", "head"],
    description: "Filter by HTTP method",
  })
  async semanticSearchEndpoints(
    @Request() req: any,
    @Query() query: Record<string, any>,
  ) {
    const user = this.buildUserContext(req);

    if (
      !query.q ||
      typeof query.q !== "string" ||
      query.q.trim().length === 0
    ) {
      throw new BadRequestException("Query parameter 'q' is required");
    }

    const threshold = query.threshold
      ? clampNumber(parseFloat(query.threshold), 0, 1)
      : undefined;

    const visibility = await this.service.getVisibility(user);

    return this.service.semanticSearchEndpoints(user.tenantId, query.q, {
      visibility,
      limit: clampNumber(parseInt(query.limit ?? "20", 10), 1, 100),
      offset: clampNumber(
        parseInt(query.offset ?? "0", 10),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      threshold,
      specificationId: asString(query.specificationId),
      method: asString(query.method),
    }, user.userId);
  }

  @Get(":id")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Get specification details by ID" })
  @ApiResponse({
    status: 200,
    description: "Specification with full details, endpoints, and permissions",
  })
  @ApiResponse({ status: 404, description: "Specification not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  get(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.get(id, user);
  }

  @Get(":id/openapi")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Get OpenAPI specification for rendering (Scalar)" })
  @ApiResponse({
    status: 200,
    description: "OpenAPI specification in JSON or YAML",
  })
  @ApiResponse({ status: 404, description: "Specification not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiQuery({
    name: "versionId",
    required: false,
    description: "Specific version ID (defaults to current)",
  })
  @ApiQuery({
    name: "format",
    required: false,
    enum: ["json", "yaml"],
    description: "Output format",
  })
  getOpenApiSpec(
    @Request() req: any,
    @Param("id") id: string,
    @Query("versionId") versionId?: string,
    @Query("format") format?: "json" | "yaml",
  ) {
    const user = this.buildUserContext(req);
    return this.service.getOpenApiSpec(id, user, versionId, format);
  }

  @Post("import/file")
  @RequireWrite(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Import OpenAPI specification from file" })
  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      properties: {
        file: { type: "string", format: "binary" },
        slug: { type: "string" },
        mode: { type: "string", enum: ["create", "new_version", "update"] },
        existingSpecificationId: { type: "string" },
        changelog: { type: "string" },
      },
      required: ["file"],
    },
  })
  @ApiResponse({
    status: 201,
    description: "Specification imported successfully",
  })
  @ApiResponse({ status: 400, description: "Invalid specification" })
  @ApiResponse({
    status: 409,
    description: "Specification with slug already exists",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowed = [
          "application/json",
          "text/yaml",
          "application/x-yaml",
          "text/plain",
        ];
        if (
          allowed.includes(file.mimetype) ||
          file.originalname.match(/\.(json|yaml|yml)$/)
        ) {
          cb(null, true);
        } else {
          cb(
            new BadRequestException("Formato não suportado. Use JSON ou YAML."),
            false,
          );
        }
      },
    }),
  )
  importFile(
    @Request() req: any,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: ImportFileDto,
  ) {
    if (!file) {
      throw new BadRequestException("Arquivo não enviado");
    }

    const user = this.buildUserContext(req);
    const content = file.buffer.toString("utf-8");

    return this.service.importFromFile(content, dto, user);
  }

  @Post("import/url")
  @RequireWrite(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Import OpenAPI specification from URL" })
  @ApiResponse({
    status: 201,
    description: "Specification imported successfully",
  })
  @ApiResponse({ status: 400, description: "Invalid URL or specification" })
  @ApiResponse({ status: 408, description: "Request timeout" })
  @ApiResponse({
    status: 409,
    description: "Specification with slug already exists",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  importUrl(@Request() req: any, @Body() dto: ImportUrlDto) {
    const user = this.buildUserContext(req);
    return this.service.importFromUrl(dto, user);
  }

  @Patch(":id")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Update specification metadata" })
  @ApiResponse({
    status: 200,
    description: "Specification updated successfully",
  })
  @ApiResponse({ status: 404, description: "Specification not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  update(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: UpdateSpecificationDto,
  ) {
    const user = this.buildUserContext(req);
    return this.service.update(id, user, dto);
  }

  @Patch(":id/endpoints/:method/{*path}")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Update a specific endpoint in the OpenAPI spec" })
  @ApiResponse({ status: 200, description: "Endpoint updated successfully" })
  @ApiResponse({
    status: 404,
    description: "Specification or endpoint not found",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  updateEndpoint(
    @Request() req: any,
    @Param("id") id: string,
    @Param("method") method: string,
    @Param("path") path: string[] | undefined,
    @Body() dto: UpdateEndpointDto,
  ) {
    const user = this.buildUserContext(req);
    // One item per segment, already decoded; absent for the endpoint "/"
    const fullPath = "/" + (path ?? []).join("/");
    return this.service.updateEndpoint(id, fullPath, method, user, dto);
  }

  @Delete(":id")
  @RequireSudo()
  @RequireDelete(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Delete specification (soft delete)" })
  @ApiResponse({
    status: 200,
    description: "Specification deleted successfully",
  })
  @ApiResponse({ status: 404, description: "Specification not found" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  delete(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.delete(id, user);
  }

  @Patch(":id/restore")
  @RequireManage(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Restore a deleted specification (admin)" })
  @ApiResponse({ status: 200, description: "Specification restored" })
  @ApiResponse({
    status: 404,
    description: "Specification not found or not deleted",
  })
  @ApiResponse({ status: 409, description: "Slug already in use" })
  restore(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.restore(id, user);
  }

  @Get(":id/environments")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "List environments for a specification" })
  @ApiResponse({ status: 200, description: "List of environments" })
  @ApiResponse({ status: 404, description: "Specification not found" })
  listEnvironments(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.listEnvironments(id, user);
  }

  @Post(":id/environments")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Create a new environment" })
  @ApiResponse({ status: 201, description: "Environment created" })
  @ApiResponse({ status: 404, description: "Specification not found" })
  createEnvironment(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: CreateEnvironmentDto,
  ) {
    const user = this.buildUserContext(req);
    return this.service.createEnvironment(id, user, dto);
  }

  @Patch(":id/environments/reorder")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Reorder environments" })
  @ApiResponse({ status: 200, description: "Environments reordered" })
  @ApiResponse({ status: 404, description: "Specification not found" })
  reorderEnvironments(
    @Request() req: any,
    @Param("id") id: string,
    @Body() dto: ReorderEnvironmentsDto,
  ) {
    const user = this.buildUserContext(req);
    return this.service.reorderEnvironments(id, user, dto.environmentIds);
  }

  @Patch("environments/:envId")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Update an environment" })
  @ApiResponse({ status: 200, description: "Environment updated" })
  @ApiResponse({ status: 404, description: "Environment not found" })
  updateEnvironment(
    @Request() req: any,
    @Param("envId") envId: string,
    @Body() dto: UpdateEnvironmentDto,
  ) {
    const user = this.buildUserContext(req);
    return this.service.updateEnvironment(envId, user, dto);
  }

  @Delete("environments/:envId")
  @RequireSudo()
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Delete an environment" })
  @ApiResponse({ status: 200, description: "Environment deleted" })
  @ApiResponse({ status: 404, description: "Environment not found" })
  deleteEnvironment(@Request() req: any, @Param("envId") envId: string) {
    const user = this.buildUserContext(req);
    return this.service.deleteEnvironment(envId, user);
  }

  @Get(":id/versions")
  @RequireRead(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "List versions of a specification" })
  @ApiResponse({
    status: 200,
    description: "List of versions with isCurrent flag",
  })
  @ApiResponse({ status: 404, description: "Specification not found" })
  listVersions(@Request() req: any, @Param("id") id: string) {
    const user = this.buildUserContext(req);
    return this.service.listVersions(id, user);
  }

  @Post(":id/versions")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Create a new version from uploaded spec file" })
  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      properties: {
        file: { type: "string", format: "binary" },
        version: {
          type: "string",
          description: "Version string (auto-detected if not provided)",
        },
        changelog: { type: "string", description: "Description of changes" },
        activate: {
          type: "boolean",
          description: "Set as current version (default: true)",
        },
      },
      required: ["file"],
    },
  })
  @ApiResponse({ status: 201, description: "Version created" })
  @ApiResponse({ status: 400, description: "Invalid spec" })
  @ApiResponse({ status: 409, description: "Version already exists" })
  @ApiResponse({ status: 404, description: "Specification not found" })
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const allowed = [
          "application/json",
          "text/yaml",
          "application/x-yaml",
          "text/plain",
        ];
        if (
          allowed.includes(file.mimetype) ||
          file.originalname.match(/\.(json|yaml|yml)$/)
        ) {
          cb(null, true);
        } else {
          cb(
            new BadRequestException("Formato não suportado. Use JSON ou YAML."),
            false,
          );
        }
      },
    }),
  )
  createVersion(
    @Request() req: any,
    @Param("id") id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: CreateVersionDto,
  ) {
    if (!file) {
      throw new BadRequestException("Arquivo não enviado");
    }

    const user = this.buildUserContext(req);
    const content = file.buffer.toString("utf-8");

    return this.service.createVersion(id, content, user, dto);
  }

  @Patch(":id/versions/:versionId/activate")
  @RequireUpdate(ClientModule.API_CATALOG)
  @ApiOperation({ summary: "Activate a specific version as current" })
  @ApiResponse({ status: 200, description: "Version activated" })
  @ApiResponse({
    status: 404,
    description: "Specification or version not found",
  })
  activateVersion(
    @Request() req: any,
    @Param("id") id: string,
    @Param("versionId") versionId: string,
  ) {
    const user = this.buildUserContext(req);
    return this.service.activateVersion(id, versionId, user);
  }

  private buildUserContext(req: any): UserContext {
    return {
      userId: req.user.userId,
      tenantId: req.user.tenantId,
      teamId: req.user.teamId,
      teamIds: req.user.teamIds ?? [],
    };
  }
}

function clampNumber(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, value));
}

function parseTags(raw: unknown): string[] | undefined {
  if (!raw) {
    return undefined;
  }

  const values = Array.isArray(raw) ? raw : String(raw).split(",");
  const tags = values.map((tag) => tag.trim()).filter((tag) => tag.length > 0);

  return tags.length > 0 ? tags : undefined;
}

// team_id of GET /api-catalog: absent or "" means no filter; anything else must
// be a UUID string (arrays and objects included), returned lowercased.
function parseTeamFilter(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string" || !isUUID(raw)) {
    throw new BadRequestException("team_id must be a UUID");
  }
  return raw.toLowerCase();
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}

function parseArrayParam(raw: unknown): string[] | undefined {
  if (!raw) {
    return undefined;
  }

  const values = Array.isArray(raw) ? raw : [raw];
  const result = values
    .map((v) => String(v).trim())
    .filter((v) => v.length > 0);

  return result.length > 0 ? result : undefined;
}

function parseDate(value: unknown): Date | undefined {
  if (!value || typeof value !== "string") {
    return undefined;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }

  return date;
}

function parseBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }

  return undefined;
}
