import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, IsUrl, MaxLength } from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";
import { OptionalNotNull, TASK_TITLE_MAX, TaskFieldsDto } from "./create-task.dto.js";

/**
 * PATCH /tasks/:id. On done/cancelled tasks only branch_name and pr_url are accepted
 * (409 TASK_READ_ONLY otherwise, D-20). `null` clears a nullable field (assignee, verify, notes,
 * branch_name, pr_url).
 */
export class UpdateTaskDto extends TaskFieldsDto {
  @ApiPropertyOptional({ maxLength: TASK_TITLE_MAX })
  @OptionalNotNull()
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TASK_TITLE_MAX)
  title?: string;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(255)
  branch_name?: string | null;

  @ApiPropertyOptional({ description: "Pull request URL" })
  @IsOptional()
  @IsUrl({ require_protocol: true })
  @MaxLength(2000)
  pr_url?: string | null;
}
