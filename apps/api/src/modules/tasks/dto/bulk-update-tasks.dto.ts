import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { WorkPriority } from "@prisma/client";
import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsEnum, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from "class-validator";
import { TASK_ACTIONS, TaskAction } from "../domain/task-state-machine.js";
import { OptionalNotNull } from "./create-task.dto.js";

export const BULK_UPDATE_MAX = 100;

/** Fields `POST /tasks/bulk-update` may set (same rules as PATCH /tasks/:id). */
export class BulkTaskSetDto {
  @ApiPropertyOptional({ description: "Member of the project's team; null unassigns", nullable: true })
  @IsOptional()
  @IsUUID()
  assignee_id?: string | null;

  @ApiPropertyOptional({ enum: WorkPriority })
  @OptionalNotNull()
  @IsEnum(WorkPriority)
  priority?: WorkPriority;
}

/**
 * POST /tasks/bulk-update (API plan §6.4). Exactly one of `set` / `transition`; 1..100 tasks of the
 * same project. Business rules (sizes, exactly-one, same project) answer 422 BULK_INVALID; the
 * array cap below only bounds the payload.
 */
export class BulkUpdateTasksDto {
  @ApiProperty({ type: [String], minItems: 1, maxItems: BULK_UPDATE_MAX, description: "Task UUIDs or keys" })
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  task_ids!: string[];

  @ApiPropertyOptional({ type: BulkTaskSetDto })
  @OptionalNotNull()
  @ValidateNested()
  @Type(() => BulkTaskSetDto)
  set?: BulkTaskSetDto;

  @ApiPropertyOptional({ enum: TASK_ACTIONS })
  @OptionalNotNull()
  @IsIn(TASK_ACTIONS as unknown as string[])
  transition?: TaskAction;
}
