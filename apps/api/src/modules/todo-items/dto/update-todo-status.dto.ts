import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { TodoStatus } from './create-todo-item.dto.js';

/** Body of PATCH /todo-items/:id/status. Unknown fields are rejected by the global ValidationPipe. */
export class UpdateTodoStatusDto {
  @ApiProperty({ description: 'New status', enum: TodoStatus })
  @IsEnum(TodoStatus)
  status!: TodoStatus;
}
