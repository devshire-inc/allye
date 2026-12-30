import { ApiPropertyOptional } from "@nestjs/swagger";
import { TaskStatus, WorkPriority } from "@prisma/client";
import { IsBoolean, IsEnum, IsOptional, IsString, IsUUID, Matches, MaxLength } from "class-validator";
import { PaginationQueryDto } from "../../projects/shared/pagination.dto.js";
import { ToBoolean, ToCsvArray, Trim } from "../../projects/shared/query-transforms.js";
import { sortPattern, TASK_SORT_FIELDS } from "../../projects/shared/list-sort.js";

const USER_OR_ME = /^(me|[0-9a-fA-F-]{36})$/;

/** GET /tasks (D-34: done shown and cancelled hidden by default; explicit `status` wins). */
export class TaskFilterDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: "Project UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  project_id?: string;

  @ApiPropertyOptional({ description: "Spec UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  spec_id?: string;

  @ApiPropertyOptional({ description: "Epic UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  epic_id?: string;

  @ApiPropertyOptional({ description: "Only tasks of projects of this team (UUID). A team the caller is not in yields an empty result." })
  @IsOptional()
  @IsUUID()
  team_id?: string;

  @ApiPropertyOptional({ description: "Status or comma-separated statuses (overrides include_done/include_cancelled)", enum: TaskStatus })
  @IsOptional()
  @ToCsvArray()
  @IsEnum(TaskStatus, { each: true })
  status?: TaskStatus[];

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_done?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_cancelled?: boolean;

  @ApiPropertyOptional({
    default: true,
    description: "false: skip the count and omit `pagination.total` (a client that pages until a short page does not need it).",
  })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_total?: boolean;

  @ApiPropertyOptional({ description: "Assignee UUID or `me`" })
  @IsOptional()
  @Trim()
  @Matches(USER_OR_ME, { message: "assignee_id must be a UUID or `me`" })
  assignee_id?: string;

  @ApiPropertyOptional({ description: "Only tasks assigned to the caller (same as assignee_id=me)" })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  mine?: boolean;

  @ApiPropertyOptional({ description: "true: only blocked tasks; false: only unblocked tasks" })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  blocked?: boolean;

  @ApiPropertyOptional({ description: "Priority or comma-separated priorities", enum: WorkPriority })
  @IsOptional()
  @ToCsvArray()
  @IsEnum(WorkPriority, { each: true })
  priority?: WorkPriority[];

  @ApiPropertyOptional({
    description:
      "One of priority|key|title|status|updated_at|created_at, `-` prefix for descending. priority = critical first, status = workflow order, key = natural. Default: spec, position.",
    example: "-updated_at",
  })
  @IsOptional()
  @Trim()
  @Matches(sortPattern(TASK_SORT_FIELDS), { message: `sort must be one of ${TASK_SORT_FIELDS.join(", ")} (optionally prefixed with -)` })
  sort?: string;
}

/** GET /tasks/next. */
export class TaskNextFilterDto {
  @ApiPropertyOptional({ description: "Project UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  project_id?: string;

  @ApiPropertyOptional({ description: "Spec UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  spec_id?: string;

  @ApiPropertyOptional({ description: "UUID or `me`: tasks assigned to this user or unassigned" })
  @IsOptional()
  @Trim()
  @Matches(USER_OR_ME, { message: "assignee_id must be a UUID or `me`" })
  assignee_id?: string;

  @ApiPropertyOptional({ description: "Only tasks of projects of this team (UUID). A team the caller is not in yields an empty result." })
  @IsOptional()
  @IsUUID()
  team_id?: string;
}

/** GET /projects/:id/task-graph. */
export class TaskGraphQueryDto {
  @ApiPropertyOptional({ description: "Spec UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  spec_id?: string;

  @ApiPropertyOptional({ description: "Epic UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  epic_id?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_done?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_cancelled?: boolean;
}
