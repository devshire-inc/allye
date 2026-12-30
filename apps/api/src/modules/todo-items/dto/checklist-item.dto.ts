import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { NoNul } from './no-nul.validator.js';
import { IsBoolean, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

/** Trims strings only: a non-string stays as sent so `@IsString` rejects it. */
const trimmed = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/**
 * Body of POST /todo-items/:id/checklist (ALY-145 BR-04). The text is trimmed, then 1-200 characters; an empty or
 * whitespace-only text is rejected. Unknown fields (user_id, todo_id, id, position, done_at...) are rejected by the
 * global ValidationPipe (whitelist + forbidNonWhitelisted), so nothing is written.
 */
export class CreateChecklistItemDto {
  @ApiProperty({ minLength: 1, maxLength: 200, description: 'Item text (trimmed)' })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @NoNul()
  text!: string;
}

/**
 * Body of PATCH /todo-items/:id/checklist/:itemId. Both fields are optional here; "at least one" is checked by the
 * checklist service (400 VALIDATION_FAILED). An explicit `done` value makes the call retry-safe.
 */
export class UpdateChecklistItemDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 200, description: 'New item text (trimmed)' })
  @ValidateIf((_o, value) => value !== undefined)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @NoNul()
  text?: string;

  @ApiPropertyOptional({ description: 'true sets done_at, false clears it' })
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean()
  done?: boolean;
}
