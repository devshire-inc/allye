import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
} from "class-validator";
import {
  MEMORY_CONTENT_CAP,
  MEMORY_MAX_TAGS,
  MEMORY_TAG_MAX_CODE_POINTS,
  MEMORY_TITLE_MAX_CODE_POINTS,
} from "../domain/limits.js";
import { SAVE_WARNINGS, SaveWarningCode } from "../domain/save-warnings.js";
import { MEMORY_SECTORS, MemorySector } from "../sector-heuristics.js";
import {
  MaxCodePoints,
  NoNulCharacter,
} from "./validators/code-point-length.validator.js";

/**
 * Relation types recognized by the memory graph. The DB stores the raw
 * string so the classifier can normalize or extend this set without a
 * migration; this list is the app-layer source of truth for validation.
 */
export const MEMORY_RELATION_TYPES = [
  "similar",
  "extends",
  "caused_by",
  "supersedes",
  "contradicts",
  "depends_on",
] as const;

export type MemoryRelationType = (typeof MEMORY_RELATION_TYPES)[number];

export class SaveMemoryDto {
  @ApiProperty({ description: "Memory title", maxLength: MEMORY_TITLE_MAX_CODE_POINTS })
  @IsString()
  @MaxCodePoints(MEMORY_TITLE_MAX_CODE_POINTS)
  @NoNulCharacter()
  title!: string;

  @ApiProperty({ description: "Memory content", maxLength: MEMORY_CONTENT_CAP })
  @IsString()
  @MaxCodePoints(MEMORY_CONTENT_CAP)
  @NoNulCharacter()
  content!: string;

  @ApiProperty({
    description: "Tags for categorization (helps AI with semantic search)",
    example: ["auth", "security", "backend"],
    minItems: 1,
  })
  @IsArray()
  @ArrayMaxSize(MEMORY_MAX_TAGS)
  @IsString({ each: true })
  @MaxCodePoints(MEMORY_TAG_MAX_CODE_POINTS, { each: true })
  @NoNulCharacter({ each: true })
  @ArrayMinSize(1, { message: "At least one tag is required" })
  tags!: string[];

  @ApiPropertyOptional({
    description:
      "Memory sector. When absent, inferred from tags (fallback: knowledge). Scope is derived from the sector server-side and is never accepted from the client.",
    enum: MEMORY_SECTORS,
  })
  @IsOptional()
  @IsIn(MEMORY_SECTORS)
  sector?: MemorySector;
}

/**
 * A single edge returned in the `links[]` of a save response.
 */
export class MemoryLinkDto {
  @ApiProperty({ description: "UUID of the memory this relation points to" })
  targetMemoryId!: string;

  @ApiProperty({ description: "Title of the target memory" })
  targetTitle!: string;

  @ApiProperty({
    description: "Type of the relation",
    enum: MEMORY_RELATION_TYPES,
  })
  relationType!: MemoryRelationType;

  @ApiProperty({
    description: "Relation strength (0.0–1.0)",
    minimum: 0,
    maximum: 1,
  })
  strength!: number;

  @ApiPropertyOptional({ description: "Short rationale (from LLM or fallback)" })
  reason?: string;
}

/**
 * Actions a save can resolve to (TEMA-2060). `created` is the ADD outcome.
 * `rejected` predates the conflict resolver and is kept only for schema
 * compatibility — save() no longer emits it automatically (TEMA-2062: the
 * former >=0.95 "reject-cego" band is now arbitrated by the resolver like
 * everything else). The resolver adds `updated` (non-destructive
 * aggregation), `superseded` (new memory created, old one invalidated) and
 * `noop` (nothing new — no write, the response points at the existing
 * memory).
 */
export const SAVE_MEMORY_ACTIONS = [
  "created",
  "rejected",
  "updated",
  "superseded",
  "noop",
] as const;

export type SaveMemoryAction = (typeof SAVE_MEMORY_ACTIONS)[number];

export class SaveWarningDto {
  @ApiProperty({ enum: Object.keys(SAVE_WARNINGS) })
  code!: SaveWarningCode;

  @ApiProperty({ description: "Fixed English message for the code" })
  message!: string;
}

export class SaveMemoryResponseDto {
  @ApiProperty({
    description: "Action taken for this save",
    enum: SAVE_MEMORY_ACTIONS,
  })
  action!: SaveMemoryAction;

  @ApiProperty({ description: "Short rationale for the action" })
  reason!: string;

  @ApiPropertyOptional({
    description:
      "Additive warnings (TEAM_SCOPE_DOWNGRADED, TEAM_HEADER_IGNORED, SAVE_SKIPPED_RESOLVER, SAVE_SKIPPED_SECTOR, SAVE_SKIPPED_RELATIONS); omitted when empty",
    type: [SaveWarningDto],
  })
  warnings?: SaveWarningDto[];

  // created branch

  @ApiPropertyOptional({ description: "UUID of the newly created memory" })
  memoryId?: string;

  @ApiPropertyOptional({ description: "Title of the newly created memory" })
  title?: string;

  @ApiPropertyOptional({
    description: "Tags of the newly created memory",
    type: [String],
  })
  tags?: string[];

  @ApiPropertyOptional({
    description: "Sector the memory was stored under",
    enum: MEMORY_SECTORS,
  })
  sector?: string;

  @ApiPropertyOptional({
    description: "Scope derived from the sector (personal | team)",
  })
  scope?: string;

  @ApiPropertyOptional({
    description: "Relations created automatically alongside this memory",
    type: [MemoryLinkDto],
  })
  links?: MemoryLinkDto[];

  @ApiPropertyOptional({
    description: "ISO 8601 creation timestamp (created branch only)",
    example: "2026-05-10T22:30:00.000Z",
  })
  createdAt?: string;

  @ApiPropertyOptional({
    description: "ISO 8601 last-update timestamp (created branch only)",
    example: "2026-05-10T22:30:00.000Z",
  })
  updatedAt?: string;

  // superseded branch (in addition to the created-branch fields)

  @ApiPropertyOptional({
    description:
      "UUID of the memory invalidated by this save (superseded branch only)",
  })
  supersededMemoryId?: string;

  @ApiPropertyOptional({
    description:
      "Title of the memory invalidated by this save (superseded branch only)",
  })
  supersededTitle?: string;

  // rejected branch

  @ApiPropertyOptional({
    description: "UUID of the existing memory that caused the rejection",
  })
  existingMemoryId?: string;

  @ApiPropertyOptional({
    description: "Title of the existing memory that caused the rejection",
  })
  existingTitle?: string;

  @ApiPropertyOptional({
    description:
      "Similarity score of the closest existing memory (0.0–1.0). Present on the rejected and noop branches (on noop, memoryId/title point at the existing memory).",
  })
  similarity?: number;
}
