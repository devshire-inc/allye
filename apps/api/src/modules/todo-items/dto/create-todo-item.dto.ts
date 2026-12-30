import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsEnum, IsArray, IsDateString, MaxLength, Matches } from 'class-validator';
import { NoNul } from './no-nul.validator.js';
import { IsCalendarDate } from './calendar-date.validator.js';

/** Spec key as in the specs: project key, dash, number (ALY-145 D-06). */
export const SPEC_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;

export enum TodoStatus {
  PENDING = 'pending',
  IN_PROGRESS = 'in_progress',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled'
}

export enum TodoPriority {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high',
  URGENT = 'urgent'
}

export class CreateTodoItemDto {
  @ApiProperty({ description: 'Todo item title', maxLength: 200 })
  @IsString()
  @MaxLength(200)
  @NoNul()
  title!: string;

  @ApiProperty({ description: 'Todo item content in Markdown format', maxLength: 10000 })
  @IsString()
  @MaxLength(10000)
  @NoNul()
  content!: string;

  // NOTE: no field initializers below. UpdateTodoItemDto extends
  // PartialType(CreateTodoItemDto); a default here would be applied during
  // PATCH deserialization (ValidationPipe transform:true) and clobber
  // existing values on partial updates. Create defaults come from Prisma
  // (@default(pending) / @default(medium)).
  @ApiPropertyOptional({ description: 'Todo item status', enum: TodoStatus, default: TodoStatus.PENDING })
  @IsOptional()
  @IsEnum(TodoStatus)
  status?: TodoStatus;

  @ApiPropertyOptional({ description: 'Todo item priority', enum: TodoPriority, default: TodoPriority.MEDIUM })
  @IsOptional()
  @IsEnum(TodoPriority)
  priority?: TodoPriority;

  @ApiPropertyOptional({ description: 'Todo item category', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @NoNul()
  category?: string;

  @ApiPropertyOptional({ description: 'Array of tags for organization' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  @ApiPropertyOptional({
    description:
      'Legacy due date (ISO timestamp), stored as sent; scheduledFor is derived from it. null clears the date. Prefer scheduledFor.',
    nullable: true,
  })
  @IsOptional()
  @IsDateString()
  dueDate?: string | null;

  @ApiPropertyOptional({
    description:
      'Planning day, a calendar date YYYY-MM-DD without time or timezone. Also sets the legacy due date to that day at 00:00:00Z. null clears the date.',
    example: '2026-10-20',
    nullable: true,
  })
  @IsOptional()
  @IsCalendarDate()
  scheduledFor?: string | null;

  @ApiPropertyOptional({
    description:
      'Key of the spec to link, KEY-NN. The caller must be able to read the spec now. null removes the link; absent leaves it unchanged on update.',
    example: 'ALY-145',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @Matches(SPEC_KEY_PATTERN, { message: 'specKey must be a spec key such as ALY-145, or null' })
  specKey?: string | null;
}
