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
import { buildProjectsContext } from "../projects/shared/projects-request-context.js";
import { EpicsService } from "./epics.service.js";
import { CreateEpicDto } from "./dto/create-epic.dto.js";
import { UpdateEpicDto } from "./dto/update-epic.dto.js";
import { EpicFilterDto } from "./dto/epic-filter.dto.js";
import { EpicReasonDto } from "./dto/epic-reason.dto.js";

/** Epics (API plan §6.2). `:id` accepts a UUID or the epic key (e.g. ALY-3). No DELETE (D-21). */
@Controller("epics")
@ApiTags("epics")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class EpicsController {
  constructor(private readonly epicsService: EpicsService) {}

  @Get()
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "List the epics of a project (project_id is required)" })
  @ApiResponse({ status: 200, description: "Epic[]" })
  async list(@Query() filter: EpicFilterDto, @Request() req: any) {
    const result = await this.epicsService.list(buildProjectsContext(req), filter);
    return {
      statusCode: HttpStatus.OK,
      message: "Epics retrieved successfully",
      data: result.items,
      pagination: { limit: result.limit, offset: result.offset, total: result.total },
    };
  }

  @Post()
  @RequireWrite(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create an epic (key from the project's shared counter)" })
  @ApiResponse({ status: 201, description: "Epic" })
  async create(@Body() dto: CreateEpicDto, @Request() req: any) {
    const data = await this.epicsService.create(buildProjectsContext(req), dto);
    return { statusCode: HttpStatus.CREATED, message: "Epic created successfully", data };
  }

  @Get(":id")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Get an epic with its specs and progress" })
  @ApiResponse({ status: 200, description: "Epic + specs" })
  async get(@Param("id") id: string, @Request() req: any) {
    const data = await this.epicsService.get(buildProjectsContext(req), id);
    return { statusCode: HttpStatus.OK, message: "Epic retrieved successfully", data };
  }

  @Patch(":id")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update an epic" })
  @ApiResponse({ status: 200, description: "Epic" })
  async update(@Param("id") id: string, @Body() dto: UpdateEpicDto, @Request() req: any) {
    const data = await this.epicsService.update(buildProjectsContext(req), id, dto);
    return { statusCode: HttpStatus.OK, message: "Epic updated successfully", data };
  }

  @Post(":id/cancel")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Cancel an epic (specs are not cancelled; open ones are returned as a warning)" })
  @ApiResponse({ status: 200, description: "{ epic, warnings: { open_specs } }" })
  async cancel(@Param("id") id: string, @Body() dto: EpicReasonDto, @Request() req: any) {
    const data = await this.epicsService.cancel(buildProjectsContext(req), id, dto);
    return { statusCode: HttpStatus.OK, message: "Epic cancelled successfully", data };
  }

  @Post(":id/reopen")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Reopen a cancelled epic (status recalculated from its specs)" })
  @ApiResponse({ status: 200, description: "Epic" })
  async reopen(@Param("id") id: string, @Body() dto: EpicReasonDto, @Request() req: any) {
    const data = await this.epicsService.reopen(buildProjectsContext(req), id, dto);
    return { statusCode: HttpStatus.OK, message: "Epic reopened successfully", data };
  }
}
