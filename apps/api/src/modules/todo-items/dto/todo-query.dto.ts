import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { NoNul } from './no-nul.validator.js';
import { Type } from 'class-transformer';

/** Query of GET /todo-items/search. `q` stays optional here so the service keeps its "at least 2 characters" 400. */
export class TodoSearchQueryDto {
  @ApiPropertyOptional({ description: 'Search query (minimum 2 characters)', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @NoNul()
  q?: string;
}

/** Query of GET /todo-items/upcoming. */
export class TodoUpcomingQueryDto {
  @ApiPropertyOptional({ description: 'Number of days ahead (default: 7)', minimum: 1, maximum: 365 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}
