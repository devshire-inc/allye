import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from "class-validator";
import { Type } from "class-transformer";
import {
  COMMENTABLE_ENTITY_TYPES,
  CommentableEntityType,
} from "../../activity-events/domain/activity-entity-types.js";

export class CommentFilterDto {
  @IsIn(COMMENTABLE_ENTITY_TYPES)
  entity_type!: CommentableEntityType;

  @IsUUID()
  entity_id!: string;

  /** D-16: open (unresolved), resolved or all (default, previous behavior). */
  @IsOptional()
  @IsIn(["open", "resolved", "all"])
  status?: "open" | "resolved" | "all" = "all";

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number = 30;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  offset?: number = 0;
}
