import { IsIn, IsNotEmpty, IsString, IsUUID } from "class-validator";
import {
  COMMENTABLE_ENTITY_TYPES,
  CommentableEntityType,
} from "../../activity-events/domain/activity-entity-types.js";

export class CreateCommentDto {
  @IsIn(COMMENTABLE_ENTITY_TYPES)
  entity_type!: CommentableEntityType;

  @IsUUID()
  entity_id!: string;

  @IsString()
  @IsNotEmpty()
  content!: string;
}
