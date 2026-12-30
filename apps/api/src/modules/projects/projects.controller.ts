import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ClientModule as PrismaClientModule } from "@prisma/client";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { TeamScoped } from "../../access/permissions/decorators/team-scope.decorator.js";
import {
  RequireRead,
  RequireUpdate,
  RequireWrite,
} from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { ProjectsService } from "./projects.service.js";
import { buildProjectsContext } from "./shared/projects-request-context.js";
import { CreateProjectDto } from "./dto/create-project.dto.js";
import { UpdateProjectDto } from "./dto/update-project.dto.js";
import { ProjectFilterDto } from "./dto/project-filter.dto.js";

/** Projects (API plan §6.1). `:id` accepts a UUID or the project key. No DELETE (D-21). */
@Controller("projects")
@ApiTags("projects")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get()
  @RequireRead(ClientModule.PROJECTS)
  @TeamScoped(PrismaClientModule.projects)
  @SecureByTenantId()
  @ApiOperation({ summary: "List projects with spec/task statistics" })
  @ApiResponse({ status: 200, description: "ProjectSummary[]" })
  async list(@Query() filter: ProjectFilterDto, @Request() req: any) {
    const result = await this.projectsService.list(buildProjectsContext(req), filter);
    return {
      statusCode: HttpStatus.OK,
      message: "Projects retrieved successfully",
      data: result.items,
      pagination: { limit: result.limit, offset: result.offset, total: result.total },
    };
  }

  @Post()
  @RequireWrite(ClientModule.PROJECTS)
  @TeamScoped(PrismaClientModule.projects)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a project" })
  @ApiResponse({ status: 201, description: "Project" })
  async create(@Body() dto: CreateProjectDto, @Request() req: any) {
    const data = await this.projectsService.create(buildProjectsContext(req), dto);
    return { statusCode: HttpStatus.CREATED, message: "Project created successfully", data };
  }

  @Get(":id")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Get a project by UUID or key (apps include archived ones)" })
  @ApiResponse({ status: 200, description: "Project" })
  async get(@Param("id") id: string, @Request() req: any) {
    const data = await this.projectsService.get(buildProjectsContext(req), id);
    return { statusCode: HttpStatus.OK, message: "Project retrieved successfully", data };
  }

  @Patch(":id")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update a project (key is immutable)" })
  @ApiResponse({ status: 200, description: "Project" })
  async update(@Param("id") id: string, @Body() dto: UpdateProjectDto, @Request() req: any) {
    const data = await this.projectsService.update(buildProjectsContext(req), id, dto);
    return { statusCode: HttpStatus.OK, message: "Project updated successfully", data };
  }

  @Post(":id/archive")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Archive a project (idempotent)" })
  @ApiResponse({ status: 200, description: "Project" })
  async archive(@Param("id") id: string, @Request() req: any) {
    const data = await this.projectsService.archive(buildProjectsContext(req), id);
    return { statusCode: HttpStatus.OK, message: "Project archived successfully", data };
  }

  @Post(":id/unarchive")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Unarchive a project (idempotent)" })
  @ApiResponse({ status: 200, description: "Project" })
  async unarchive(@Param("id") id: string, @Request() req: any) {
    const data = await this.projectsService.unarchive(buildProjectsContext(req), id);
    return { statusCode: HttpStatus.OK, message: "Project unarchived successfully", data };
  }
}
