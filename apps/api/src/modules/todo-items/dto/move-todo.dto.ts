import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsUUID, ValidateIf } from 'class-validator';

/**
 * Body of POST /todo-items/:id/move (ALY-145 D-05). Both fields are optional UUIDs here; "at least one, not the
 * todo itself, not the same id twice" is checked by the position service (400 VALIDATION_FAILED). Unknown fields
 * (user_id, id, position...) are rejected by the global ValidationPipe, and an explicit null or an array is not a UUID.
 */
export class MoveTodoDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Place the todo right before this todo (its true predecessor is looked up server-side)' })
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID()
  beforeId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Place the todo right after this todo (its true successor is looked up server-side)' })
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID()
  afterId?: string;
}
