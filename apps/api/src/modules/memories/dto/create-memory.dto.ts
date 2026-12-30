import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from "class-validator";
import {
  MEMORY_CONTENT_CAP,
  MEMORY_MAX_TAGS,
  MEMORY_TAG_MAX_CODE_POINTS,
  MEMORY_TITLE_MAX_CODE_POINTS,
} from "../domain/limits.js";
import { MEMORY_SECTORS, MemorySector } from "../sector-heuristics.js";
import {
  MaxCodePoints,
  NoNulCharacter,
} from "./validators/code-point-length.validator.js";

export class CreateMemoryDto {
  @ApiPropertyOptional({ description: "Memory title", maxLength: MEMORY_TITLE_MAX_CODE_POINTS })
  @IsOptional()
  @IsString()
  @MaxCodePoints(MEMORY_TITLE_MAX_CODE_POINTS)
  @NoNulCharacter()
  title?: string;

  @ApiProperty({ description: "Memory content", maxLength: MEMORY_CONTENT_CAP })
  @IsString()
  @MaxCodePoints(MEMORY_CONTENT_CAP)
  @NoNulCharacter()
  content!: string;

  @ApiPropertyOptional({ description: "Array of tags for categorization" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MEMORY_MAX_TAGS)
  @IsString({ each: true })
  @MaxCodePoints(MEMORY_TAG_MAX_CODE_POINTS, { each: true })
  @NoNulCharacter({ each: true })
  tags?: string[] = [];

  @ApiPropertyOptional({
    description: "Priority score (0.0 to 1.0)",
    minimum: 0,
    maximum: 1,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  priority_score?: number;

  @ApiPropertyOptional({
    description:
      "Memory sector. Scope is derived server-side and never accepted from the client.",
    enum: MEMORY_SECTORS,
  })
  @IsOptional()
  @IsIn(MEMORY_SECTORS)
  sector?: MemorySector;
}

export class UpdateMemoryDto {
  @ApiPropertyOptional({ description: "Memory title", maxLength: MEMORY_TITLE_MAX_CODE_POINTS })
  @IsOptional()
  @IsString()
  @MaxCodePoints(MEMORY_TITLE_MAX_CODE_POINTS)
  @NoNulCharacter()
  title?: string;

  @ApiPropertyOptional({ description: "Memory content", maxLength: MEMORY_CONTENT_CAP })
  @IsOptional()
  @IsString()
  @MaxCodePoints(MEMORY_CONTENT_CAP)
  @NoNulCharacter()
  content?: string;

  @ApiPropertyOptional({ description: "Array of tags for categorization" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MEMORY_MAX_TAGS)
  @IsString({ each: true })
  @MaxCodePoints(MEMORY_TAG_MAX_CODE_POINTS, { each: true })
  @NoNulCharacter({ each: true })
  tags?: string[];

  @ApiPropertyOptional({
    description: "Priority score (0.0 to 1.0)",
    minimum: 0,
    maximum: 1,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  priority_score?: number;

  @ApiPropertyOptional({
    description:
      "New sector for the memory. Changing sector does NOT change scope (scope promotion is governed, Phase 4); pinned is re-derived server-side.",
    enum: MEMORY_SECTORS,
  })
  @IsOptional()
  @IsIn(MEMORY_SECTORS)
  sector?: MemorySector;
}
