import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { WorkPriority } from "@prisma/client";
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";

export const TASK_TITLE_MAX = 300;
export const TASK_NOTES_MAX = 2000;
export const TASK_VERIFY_MAX = 2000;
export const TASK_FILES_MAX = 100;
export const TASK_FILE_MAX_LENGTH = 500;
export const TASK_REFS_MAX = 50;
export const TASK_DEPENDENCIES_MAX = 50;
/** Spec anchor reference, e.g. AC-03 (design §6). */
export const TASK_REF_REGEX = /^(BR|AC|D|NFR|Q)-\d{2,}$/;

/**
 * Optional, but `null` is rejected (400) — for non-nullable fields. `@IsOptional()` would let
 * `null` through to the service.
 */
export const OptionalNotNull = () => ValidateIf((_object: unknown, value: unknown) => value !== undefined);

/**
 * Fields shared by `POST /tasks`, bulk items and `PATCH /tasks/:id`. Business rules (refs exist and
 * are not deprecated, assignee in the team) are checked by the services.
 */
export class TaskFieldsDto {
  @ApiPropertyOptional({ type: [String], description: "Spec anchors, e.g. AC-03 (must exist and not be deprecated)" })
  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(TASK_REFS_MAX)
  @IsString({ each: true })
  @Matches(TASK_REF_REGEX, { each: true, message: "each ref must look like AC-01 (BR|AC|D|NFR|Q followed by 2+ digits)" })
  refs?: string[];

  @ApiPropertyOptional({ type: [String], description: "Paths to create/change, optionally `app:path`" })
  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(TASK_FILES_MAX)
  @IsString({ each: true })
  @MaxLength(TASK_FILE_MAX_LENGTH, { each: true })
  files?: string[];

  @ApiPropertyOptional({ description: "Command or test that proves the task", maxLength: TASK_VERIFY_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(TASK_VERIFY_MAX)
  verify?: string | null;

  @ApiPropertyOptional({ description: "Implementation hints (never business rules)", maxLength: TASK_NOTES_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(TASK_NOTES_MAX)
  notes?: string | null;

  @ApiPropertyOptional({ enum: WorkPriority, default: WorkPriority.medium })
  @OptionalNotNull()
  @IsEnum(WorkPriority)
  priority?: WorkPriority;

  @ApiPropertyOptional({ description: "Single assignee (D-30); member of the project's team. Through MCP delegation, OMITTING it assigns the caller (when the caller belongs to the project's team); an explicit null keeps the task unassigned" })
  @IsOptional()
  @IsUUID()
  assignee_id?: string | null;

  @ApiPropertyOptional({ description: "Order inside the spec (default: after the last task)" })
  @OptionalNotNull()
  @IsInt()
  @Min(0)
  position?: number;
}

/** POST /tasks. */
export class CreateTaskDto extends TaskFieldsDto {
  @ApiProperty({ description: "Spec UUID or key" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  spec_id!: string;

  @ApiProperty({ maxLength: TASK_TITLE_MAX, description: "Imperative title; unique per spec for bulk idempotency" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TASK_TITLE_MAX)
  title!: string;

  @ApiPropertyOptional({ type: [String], description: "Task UUIDs or keys of the same project" })
  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(TASK_DEPENDENCIES_MAX)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  depends_on_task_ids?: string[];
}
