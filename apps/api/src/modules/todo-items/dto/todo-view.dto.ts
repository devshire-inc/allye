import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { SPEC_KEY_PATTERN, TodoPriority } from './create-todo-item.dto.js';
import { NoNul } from './no-nul.validator.js';
import { TODAY_MESSAGE, VIEW_SORTS } from '../todo-view-query.js';

/**
 * Query DTOs of the todo views (ALY-145 D-04). Every value must arrive as ONE string: `?limit[]=1` or
 * `?q[a]=b` reach the validators as arrays/objects and fail them (VALIDATION_FAILED), and numbers are only
 * converted from plain integer text (class-transformer's Number() would turn `['1']` into 1).
 */
const toInt = ({ value }: { value: unknown }) => (typeof value === 'string' && /^-?\d{1,6}$/.test(value) ? Number(value) : value);

/** KEY-NN as in the specs (project key, dash, number). */
export const SPEC_FILTER_PATTERN = SPEC_KEY_PATTERN;

export class TodoViewCountsQueryDto {
  @ApiProperty({ description: 'Client local date, YYYY-MM-DD, within 2 days of the UTC date', example: '2026-10-18' })
  @IsString({ message: TODAY_MESSAGE })
  today!: string;

  @ApiPropertyOptional({
    description: 'Minutes EAST of UTC (UTC-3 is -180; the opposite sign of JavaScript getTimezoneOffset). Without it closed_today is null.',
    minimum: -840,
    maximum: 840,
  })
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(-840)
  @Max(840)
  utc_offset?: number;
}

export class TodoViewQueryDto {
  @ApiProperty({ description: 'Client local date, YYYY-MM-DD, within 2 days of the UTC date', example: '2026-10-18' })
  @IsString({ message: TODAY_MESSAGE })
  today!: string;

  @ApiPropertyOptional({ description: 'Page size (default 50; 1-200, Logbook 1-100)', minimum: 1, maximum: 200 })
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({ description: 'Opaque cursor from the previous page (next_cursor); bound to the same view and sort' })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  cursor?: string;

  @ApiPropertyOptional({
    description: 'manual (default), priority, date, created, title for open views; closed_at only for the Logbook',
    enum: VIEW_SORTS,
  })
  @IsOptional()
  @IsString()
  @IsIn([...VIEW_SORTS])
  sort?: string;

  @ApiPropertyOptional({ description: 'Text in title or content (2-100 characters); % and _ are literal', minLength: 2, maxLength: 100 })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @NoNul()
  q?: string;

  @ApiPropertyOptional({ description: 'Priority', enum: TodoPriority })
  @IsOptional()
  @IsEnum(TodoPriority)
  priority?: TodoPriority;

  @ApiPropertyOptional({ description: 'One tag, matched case-insensitively', maxLength: 50 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @NoNul()
  tag?: string;

  @ApiPropertyOptional({ description: 'Category', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @NoNul()
  category?: string;
}

/** The view query plus the `spec` filter (an unreadable spec answers like a missing one: 404). */
export class TodoViewQueryWithSpecDto extends TodoViewQueryDto {
  @ApiPropertyOptional({ description: 'Spec key, KEY-NN', example: 'ALY-145' })
  @IsOptional()
  @IsString()
  @Matches(SPEC_FILTER_PATTERN, { message: 'spec must be a spec key such as ALY-145' })
  spec?: string;
}
