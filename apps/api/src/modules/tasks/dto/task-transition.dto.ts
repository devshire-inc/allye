import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";

/** Body of every task transition (`{ comment? }`, stored in activity metadata.comment). */
export class TaskTransitionDto {
  @ApiPropertyOptional({ maxLength: 2000, description: "E.g. the reason of request-changes" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

/** POST /tasks/:id/dependencies (idempotent). */
export class AddTaskDependencyDto {
  @ApiProperty({ description: "UUID or key of a task of the same project" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  depends_on_task_id!: string;
}
