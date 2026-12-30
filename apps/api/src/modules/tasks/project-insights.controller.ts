import { Controller, Get, HttpStatus, Param, Query, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { RequireRead } from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { buildProjectsContext } from "../projects/shared/projects-request-context.js";
import { ProjectInsightsService } from "./project-insights.service.js";
import { TaskGraphQueryDto } from "./dto/task-filter.dto.js";

/** Project-level task reads (`/projects/:id/overview`, `/projects/:id/task-graph`); `:id` = UUID or key. */
@Controller("projects")
@ApiTags("projects")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class ProjectInsightsController {
  constructor(private readonly insights: ProjectInsightsService) {}

  @Get(":id/overview")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Project KPIs: specs by status, % done, velocity, approved→done time, tasks by status, epics" })
  @ApiResponse({ status: 200, description: "ProjectOverview" })
  async overview(@Param("id") id: string, @Request() req: any) {
    const data = await this.insights.overview(buildProjectsContext(req), id);
    return { statusCode: HttpStatus.OK, message: "Project overview retrieved successfully", data };
  }

  @Get(":id/task-graph")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Task dependency graph (edge from = dependency, to = dependent)" })
  @ApiResponse({ status: 200, description: "{ nodes: TaskGraphNode[], edges: { from, to }[] }" })
  async taskGraph(@Param("id") id: string, @Query() query: TaskGraphQueryDto, @Request() req: any) {
    const data = await this.insights.taskGraph(buildProjectsContext(req), id, query);
    return { statusCode: HttpStatus.OK, message: "Task graph retrieved successfully", data };
  }
}
