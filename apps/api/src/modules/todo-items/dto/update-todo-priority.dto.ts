import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { TodoPriority } from './create-todo-item.dto.js';

/** Body of PATCH /todo-items/:id/priority. Unknown fields are rejected by the global ValidationPipe. */
export class UpdateTodoPriorityDto {
  @ApiProperty({ description: 'New priority', enum: TodoPriority })
  @IsEnum(TodoPriority)
  priority!: TodoPriority;
}
