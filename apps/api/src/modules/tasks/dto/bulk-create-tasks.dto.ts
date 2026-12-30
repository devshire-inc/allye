import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";
import { OptionalNotNull, TASK_DEPENDENCIES_MAX, TASK_TITLE_MAX, TaskFieldsDto } from "./create-task.dto.js";

/** API plan §6.4 `BulkTaskItem`. */
export class BulkTaskItemDto extends TaskFieldsDto {
  @ApiProperty({ description: "Client id of the item, unique in the request (used by depends_on_temp_ids)" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  temp_id!: string;

  @ApiProperty({ maxLength: TASK_TITLE_MAX, description: "Idempotency key together with the spec" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TASK_TITLE_MAX)
  title!: string;

  @ApiPropertyOptional({ type: [String], description: "temp_ids of other items of this request" })
  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(TASK_DEPENDENCIES_MAX)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  depends_on_temp_ids?: string[];

  @ApiPropertyOptional({ type: [String], description: "Existing task UUIDs or keys of the same project" })
  @OptionalNotNull()
  @IsArray()
  @ArrayMaxSize(TASK_DEPENDENCIES_MAX)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  depends_on_task_ids?: string[];
}

/**
 * POST /specs/:id/tasks/bulk. The 1..50 size limit is a business rule (422 BULK_INVALID with
 * details.items), so it is not enforced here; the array cap below only bounds the payload.
 */
export class BulkCreateTasksDto {
  @ApiProperty({ type: [BulkTaskItemDto], minItems: 1, maxItems: 50 })
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => BulkTaskItemDto)
  tasks!: BulkTaskItemDto[];
}
