import {
  Controller,
  Get,
  Query,
  Request,
  HttpStatus,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { ActivityEventsService } from "./activity-events.service.js";
import { ActivityEventFilterDto } from "./dto/activity-event-filter.dto.js";
import { RecentActivityFilterDto } from "./dto/recent-activity-filter.dto.js";
import { buildProjectsContext } from "../projects/shared/projects-request-context.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { RequirePermissions } from "../../access/permissions/decorators/permissions.decorator.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import {
  ClientModule,
  ModuleAction,
} from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";

/**
 * Activity serves the Projects module (projects, epics, specs, tasks): projects:select.
 * On project targets the service also requires read access to the project (ALY-15 BR-03).
 */
const RequireActivityRead = () =>
  RequirePermissions({ module: ClientModule.PROJECTS, action: ModuleAction.SELECT });

@Controller("activity-events")
@ApiTags("activity-events")
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class ActivityEventsController {
  constructor(
    private readonly activityEventsService: ActivityEventsService,
  ) {}

  /**
   * Get activity events for an entity
   */
  @Get()
  @RequireActivityRead()
  @SecureByTenantId()
  async getActivity(
    @Query() filter: ActivityEventFilterDto,
    @Request() req: any,
  ) {
    const events = await this.activityEventsService.getActivity(
      filter,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Activity events retrieved successfully",
      data: events,
      pagination: {
        limit: filter.limit || 50,
        offset: filter.offset || 0,
      },
    };
  }

  /**
   * Get the most recent team-wide Projects activity (epics, specs, tasks)
   */
  @Get("recent")
  @RequireActivityRead()
  @SecureByTenantId()
  async getRecentTeamActivity(
    @Query() filter: RecentActivityFilterDto,
    @Request() req: any,
  ) {
    const limit = filter.limit ?? 15;

    const data = await this.activityEventsService.getRecentTeamActivity(
      filter.team_id,
      req.user.tenantId,
      limit,
      buildProjectsContext(req).teamIds,
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Recent team activity retrieved successfully",
      data,
      pagination: { limit },
    };
  }
}
