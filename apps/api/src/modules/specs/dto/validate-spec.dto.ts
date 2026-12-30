import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { SpecType } from "@prisma/client";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";
import { TASK_REF_REGEX, TASK_REFS_MAX, TASK_TITLE_MAX } from "../../tasks/dto/create-task.dto.js";
import { SPEC_TITLE_MAX } from "./create-spec.dto.js";

/** Same item limit as `BulkCreateTasksDto` (D-10). */
export const VALIDATE_SPEC_TASKS_MAX = 500;

/** Proposed task of a draft; only what ref validation needs (temp_id, title, refs). */
export class ValidateSpecTaskDto {
  @ApiPropertyOptional({ description: "Client id of the item, echoed back in the report" })
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  temp_id?: string;

  @ApiProperty({ maxLength: TASK_TITLE_MAX })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TASK_TITLE_MAX)
  title!: string;

  @ApiProperty({ type: [String], description: "Spec anchors of the draft, e.g. AC-03" })
  @IsArray()
  @ArrayMaxSize(TASK_REFS_MAX)
  @IsString({ each: true })
  @Matches(TASK_REF_REGEX, { each: true, message: "each ref must look like AC-01 (BR|AC|D|NFR|Q followed by 2+ digits)" })
  refs!: string[];
}

/** `POST /specs/validate`: a spec draft (create's fields) and its proposed tasks; nothing is written. */
export class ValidateSpecDto {
  @ApiProperty({ description: "Project UUID or key" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  project_id!: string;

  @ApiPropertyOptional({ description: "Epic UUID or key (omit for a loose spec)" })
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  epic_id?: string;

  @ApiPropertyOptional({ maxLength: SPEC_TITLE_MAX })
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(SPEC_TITLE_MAX)
  title?: string;

  @ApiPropertyOptional({ enum: SpecType })
  @IsOptional()
  @IsEnum(SpecType)
  type?: SpecType;

  @ApiProperty({ description: "Markdown draft (may be empty; anchors: [BR|AC|D|NFR|Q-NN])" })
  @IsString()
  content!: string;

  @ApiPropertyOptional({ type: [String], description: "Apps of the same project" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  app_ids?: string[];

  @ApiPropertyOptional({ type: [ValidateSpecTaskDto], maxItems: VALIDATE_SPEC_TASKS_MAX })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(VALIDATE_SPEC_TASKS_MAX)
  @ValidateNested({ each: true })
  @Type(() => ValidateSpecTaskDto)
  tasks?: ValidateSpecTaskDto[];
}
