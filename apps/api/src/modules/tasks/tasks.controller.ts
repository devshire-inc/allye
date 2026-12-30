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
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { RequireRead, RequireUpdate, RequireWrite } from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { buildProjectsContext } from "../projects/shared/projects-request-context.js";
import { TasksService } from "./tasks.service.js";
import { TaskBulkService } from "./task-bulk.service.js";
import { TaskTransitionsService } from "./task-transitions.service.js";
import { TaskDependenciesService } from "./task-dependencies.service.js";
import { TaskBulkUpdateService } from "./task-bulk-update.service.js";
import { BulkUpdateTasksDto } from "./dto/bulk-update-tasks.dto.js";
import { CreateTaskDto } from "./dto/create-task.dto.js";
import { UpdateTaskDto } from "./dto/update-task.dto.js";
import { BulkCreateTasksDto } from "./dto/bulk-create-tasks.dto.js";
import { paginationOf } from "../projects/shared/pagination.dto.js";
import { TaskFilterDto, TaskNextFilterDto } from "./dto/task-filter.dto.js";
import { AddTaskDependencyDto, TaskTransitionDto } from "./dto/task-transition.dto.js";

const ok = (message: string, data: unknown) => ({ statusCode: HttpStatus.OK, message, data });

/**
 * Tasks (API plan §6.4). Every `:id` accepts a UUID or the task key (e.g. ALY-7.3). No DELETE of
 * tasks (D-21); the only DELETE removes a dependency link (projects:update, no sudo). Literal
 * routes (`next`) are declared before `:id`. Param names are part of the MCP allowlist (R-06).
 */
@Controller("tasks")
@ApiTags("tasks")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class TasksController {
  constructor(
    private readonly tasks: TasksService,
    private readonly transitions: TaskTransitionsService,
    private readonly dependencies: TaskDependenciesService,
    private readonly bulkUpdates: TaskBulkUpdateService,
  ) {}

  // ==================== Reads ====================

  @Get()
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "List tasks (done shown, cancelled hidden by default; mine, assignee, spec, epic, status, blocked)" })
  @ApiResponse({ status: 200, description: "Task[]" })
  async list(@Query() filter: TaskFilterDto, @Request() req: any) {
    const result = await this.tasks.list(buildProjectsContext(req), filter);
    return {
      statusCode: HttpStatus.OK,
      message: "Tasks retrieved successfully",
      data: result.items,
      pagination: paginationOf(result),
    };
  }

  @Get("next")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Next ready task: todo, spec approved/in_progress, not blocked, by priority then position" })
  @ApiResponse({ status: 200, description: "{ task: TaskDetail | null, reason?: 'no_ready_tasks' }" })
  async next(@Query() filter: TaskNextFilterDto, @Request() req: any) {
    return ok("Next task retrieved successfully", await this.tasks.next(buildProjectsContext(req), filter));
  }

  @Get(":id")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Get a task with dependencies, dependents and ref details" })
  @ApiResponse({ status: 200, description: "TaskDetail" })
  async get(@Param("id") id: string, @Request() req: any) {
    return ok("Task retrieved successfully", await this.tasks.get(buildProjectsContext(req), id));
  }

  // ==================== Writes ====================

  @Post()
  @RequireWrite(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a task (key <SPEC-KEY>.<n>; refs must be non-deprecated anchors of the spec)" })
  @ApiResponse({ status: 201, description: "TaskDetail" })
  async create(@Body() dto: CreateTaskDto, @Request() req: any) {
    const data = await this.tasks.create(buildProjectsContext(req), dto);
    return { statusCode: HttpStatus.CREATED, message: "Task created successfully", data };
  }

  @Post("bulk-update")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({
    summary:
      "Set assignee/priority or run one transition on 1..100 tasks of one project (per-task results, not all-or-nothing)",
  })
  @ApiResponse({ status: 200, description: "{ results: [{ ref, id, key, ok: true, task } | { ref, id, key, ok: false, error }] }" })
  async bulkUpdate(@Body() dto: BulkUpdateTasksDto, @Request() req: any) {
    const data = await this.bulkUpdates.bulkUpdate(buildProjectsContext(req), dto);
    const failed = data.results.filter((r) => !r.ok).length;
    return ok(`${data.results.length - failed} task(s) updated, ${failed} failed`, data);
  }

  @Patch(":id")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update a task (done/cancelled: only branch_name and pr_url)" })
  @ApiResponse({ status: 200, description: "TaskDetail" })
  async update(@Param("id") id: string, @Body() dto: UpdateTaskDto, @Request() req: any) {
    return ok("Task updated successfully", await this.tasks.update(buildProjectsContext(req), id, dto));
  }

  // ==================== Transitions ====================

  @Post(":id/start")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "todo → in_progress (spec approved/in_progress, dependencies done or cancelled)" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async start(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Task started", await this.transitions.start(buildProjectsContext(req), id, dto));
  }

  @Post(":id/stop")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "in_progress → todo" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async stop(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Task stopped", await this.transitions.stop(buildProjectsContext(req), id, dto));
  }

  @Post(":id/submit")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "in_progress → in_review" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async submit(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Task submitted for review", await this.transitions.submit(buildProjectsContext(req), id, dto));
  }

  @Post(":id/request-changes")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "in_review → in_progress" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async requestChanges(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Changes requested", await this.transitions.requestChanges(buildProjectsContext(req), id, dto));
  }

  @Post(":id/complete")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "in_review → done (no shortcut from in_progress)" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async complete(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Task completed", await this.transitions.complete(buildProjectsContext(req), id, dto));
  }

  @Post(":id/cancel")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "todo/in_progress/in_review → cancelled" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async cancel(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Task cancelled", await this.transitions.cancel(buildProjectsContext(req), id, dto));
  }

  @Post(":id/reopen")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Reopen: done → in_progress (reopens a done spec), cancelled → todo" })
  @ApiResponse({ status: 200, description: "TaskTransitionResult" })
  async reopen(@Param("id") id: string, @Body() dto: TaskTransitionDto, @Request() req: any) {
    return ok("Task reopened", await this.transitions.reopen(buildProjectsContext(req), id, dto));
  }

  // ==================== Dependencies ====================

  @Get(":id/dependencies")
  @RequireRead(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Depends on / blocks" })
  async listDependencies(@Param("id") id: string, @Request() req: any) {
    return ok("Task dependencies retrieved successfully", await this.dependencies.list(buildProjectsContext(req), id));
  }

  @Post(":id/dependencies")
  @HttpCode(HttpStatus.OK)
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Add a dependency (same project, no cycles, idempotent)" })
  async addDependency(@Param("id") id: string, @Body() dto: AddTaskDependencyDto, @Request() req: any) {
    const data = await this.dependencies.add(buildProjectsContext(req), id, dto.depends_on_task_id);
    return ok("Task dependencies updated", data);
  }

  @Delete(":id/dependencies/:dependsOnTaskId")
  @RequireUpdate(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Remove a dependency (link only, idempotent); returns the updated lists" })
  async removeDependency(@Param("id") id: string, @Param("dependsOnTaskId") dependsOnTaskId: string, @Request() req: any) {
    const data = await this.dependencies.remove(buildProjectsContext(req), id, dependsOnTaskId);
    return ok("Task dependencies updated", data);
  }
}

/** `POST /specs/:id/tasks/bulk` lives under the specs path so the MCP allowlist key is `/api/specs/:id/tasks/bulk`. */
@Controller("specs")
@ApiTags("tasks")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class SpecTasksController {
  constructor(private readonly bulk: TaskBulkService) {}

  @Post(":id/tasks/bulk")
  @RequireWrite(ClientModule.PROJECTS)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create up to 50 tasks with temp_id/depends_on_temp_ids (idempotent by spec + title)" })
  @ApiResponse({ status: 201, description: "{ created, existing, temp_id_map, coverage, warnings }" })
  async bulkCreate(@Param("id") id: string, @Body() dto: BulkCreateTasksDto, @Request() req: any) {
    const data = await this.bulk.bulkCreate(buildProjectsContext(req), id, dto);
    return { statusCode: HttpStatus.CREATED, message: `${data.created.length} task(s) created`, data };
  }
}
