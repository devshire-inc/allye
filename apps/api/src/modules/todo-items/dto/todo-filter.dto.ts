import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsEnum, IsArray, IsString, IsDateString, IsInt, IsIn, Matches, Min, Max, MaxLength, ArrayMaxSize } from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { NoNul } from './no-nul.validator.js';
import { TodoStatus, TodoPriority, SPEC_KEY_PATTERN } from './create-todo-item.dto';

/** Closed set of `order` values of the legacy list; absent keeps the v1 ordering exactly. */
export const LEGACY_ORDERS = ['position'] as const;

export class TodoFilterDto {
  @ApiPropertyOptional({ description: 'Filter by status (single value or array)' })
  @IsOptional()
  @Transform(({ value }) => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') return [value];
    return value;
  })
  @IsArray()
  @ArrayMaxSize(4)
  @IsEnum(TodoStatus, { each: true })
  status?: TodoStatus[];

  @ApiPropertyOptional({ description: 'Filter by priority' })
  @IsOptional()
  @IsEnum(TodoPriority)
  priority?: TodoPriority;

  @ApiPropertyOptional({ description: 'Filter by category' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @NoNul()
  category?: string;

  @ApiPropertyOptional({ description: 'Filter by tags (any of the provided tags)' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? [value] : value))
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  @NoNul({ each: true })
  tags?: string[];

  @ApiPropertyOptional({ description: 'Filter by due date (from)' })
  @IsOptional()
  @IsDateString()
  dueDateFrom?: string;

  @ApiPropertyOptional({ description: 'Filter by due date (to)' })
  @IsOptional()
  @IsDateString()
  dueDateTo?: string;

  @ApiPropertyOptional({ description: 'Search in title and content' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @NoNul()
  search?: string;

  @ApiPropertyOptional({ description: 'Show only completed items' })
  @IsOptional()
  @IsIn(['true', 'false'])
  completed?: 'true' | 'false';

  @ApiPropertyOptional({ description: 'Show only overdue items' })
  @IsOptional()
  @IsIn(['true', 'false'])
  overdue?: 'true' | 'false';

  @ApiPropertyOptional({ description: 'Number of items to return (default: 100)', minimum: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({ description: 'Number of items to skip (default: 0)', minimum: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1000000)
  offset?: number;

  @ApiPropertyOptional({
    description: 'Ordering: position = manual order (position ascending, not numbered last, then id). Absent keeps the legacy ordering.',
    enum: LEGACY_ORDERS,
  })
  @IsOptional()
  @IsString()
  @IsIn([...LEGACY_ORDERS])
  order?: (typeof LEGACY_ORDERS)[number];

  @ApiPropertyOptional({
    description: 'Spec key KEY-NN: returns only your OPEN (pending, in_progress) todos linked to that spec; it is ANDed with the other filters (for example status=completed gives an empty list). Unknown and unreadable specs answer the same 404.',
    example: 'ALY-145',
  })
  @IsOptional()
  @IsString()
  @Matches(SPEC_KEY_PATTERN, { message: 'spec must be a spec key such as ALY-145' })
  spec?: string;
}
