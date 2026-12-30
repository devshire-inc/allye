import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import {
  RequireRead,
  RequireUpdate,
  RequireWrite,
} from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { ProjectAppsService } from "./project-apps.service.js";
import { buildProjectsContext } from "./shared/projects-request-context.js";
import { CreateProjectAppDto } from "./dto/create-project-app.dto.js";
import { UpdateProjectAppDto } from "./dto/update-project-app.dto.js";
import { ProjectAppsFilterDto } from "./dto/project-filter.dto.js";

/** Project apps (API plan §6.1). `:appId` accepts the app UUID or its name. No DELETE (D-21, D-32). */
@Controller("projects")
@ApiTags("projects")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class ProjectAppsController {
  constructor(private readonly appsService: ProjectAppsService) {}

  @Get(":id/apps")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "List project apps (archived only with include_archived=true)" })
  @ApiResponse({ status: 200, description: "ProjectApp[]" })
  async list(@Param("id") id: string, @Query() filter: ProjectAppsFilterDto, @Request() req: any) {
    const data = await this.appsService.list(buildProjectsContext(req), id, filter.include_archived === true);
    return { statusCode: HttpStatus.OK, message: "Project apps retrieved successfully", data };
  }

  @Post(":id/apps")
  @RequireWrite(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a project app" })
  @ApiResponse({ status: 201, description: "ProjectApp" })
  async create(@Param("id") id: string, @Body() dto: CreateProjectAppDto, @Request() req: any) {
    const data = await this.appsService.create(buildProjectsContext(req), id, dto);
    return { statusCode: HttpStatus.CREATED, message: "Project app created successfully", data };
  }

  @Patch(":id/apps/:appId")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update a project app" })
  @ApiResponse({ status: 200, description: "ProjectApp" })
  async update(
    @Param("id") id: string,
    @Param("appId") appId: string,
    @Body() dto: UpdateProjectAppDto,
    @Request() req: any,
  ) {
    const data = await this.appsService.update(buildProjectsContext(req), id, appId, dto);
    return { statusCode: HttpStatus.OK, message: "Project app updated successfully", data };
  }

  @Post(":id/apps/:appId/archive")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Archive a project app (idempotent; spec links are kept)" })
  @ApiResponse({ status: 200, description: "ProjectApp" })
  async archive(@Param("id") id: string, @Param("appId") appId: string, @Request() req: any) {
    const data = await this.appsService.archive(buildProjectsContext(req), id, appId);
    return { statusCode: HttpStatus.OK, message: "Project app archived successfully", data };
  }

  @Post(":id/apps/:appId/unarchive")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Unarchive a project app (idempotent)" })
  @ApiResponse({ status: 200, description: "ProjectApp" })
  async unarchive(@Param("id") id: string, @Param("appId") appId: string, @Request() req: any) {
    const data = await this.appsService.unarchive(buildProjectsContext(req), id, appId);
    return { statusCode: HttpStatus.OK, message: "Project app unarchived successfully", data };
  }
}
