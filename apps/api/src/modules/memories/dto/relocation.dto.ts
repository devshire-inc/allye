import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from "class-validator";
import { RELOCATION_MAX_ITEMS } from "../domain/limits.js";
import { MEMORY_SECTORS, MemorySector } from "../sector-heuristics.js";

/**
 * Query params for GET /memories/relocation-candidates (TEMA-2071).
 */
export class RelocationCandidatesQueryDto {
  @ApiPropertyOptional({ description: "Page size", minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ description: "Pagination offset", minimum: 0, default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}

/**
 * A single personal/knowledge memory left over by the F1 backfill, with a
 * non-persisted sector/scope suggestion attached (TEMA-2072). Nothing here
 * is written until the user approves it via POST .../apply.
 */
export class RelocationCandidateDto {
  @ApiProperty({ description: "Memory UUID" })
  id!: string;

  @ApiProperty({ description: "Memory title" })
  title!: string;

  @ApiProperty({ description: "First 280 chars of content, for review UIs" })
  contentPreview!: string;

  @ApiProperty({ description: "Tags", type: [String] })
  tags!: string[];

  @ApiProperty({ description: "Suggested sector", enum: MEMORY_SECTORS })
  suggestedSector!: MemorySector;

  @ApiProperty({
    description:
      "Scope the suggested sector would resolve to if approved as-is ('team' requires an active team; degrades to 'personal' otherwise, matching resolveMemoryPlacement)",
  })
  suggestedScope!: "personal" | "team";

  @ApiProperty({ description: "Classifier confidence (0 for the tag-heuristic fallback)" })
  confidence!: number;

  @ApiProperty({ description: "Which path produced the suggestion", enum: ["llm", "fallback"] })
  source!: "llm" | "fallback";

  @ApiProperty({ description: "ISO 8601 creation timestamp" })
  createdAt!: string;

  @ApiProperty({ description: "ISO 8601 last-update timestamp" })
  updatedAt!: string;
}

export class RelocationCandidatesResponseDto {
  @ApiProperty({ type: [RelocationCandidateDto] })
  candidates!: RelocationCandidateDto[];

  @ApiProperty({ description: "Total candidates matching the filter (ignores pagination)" })
  total!: number;

  @ApiProperty()
  limit!: number;

  @ApiProperty()
  offset!: number;

  @ApiProperty({
    description:
      "One-time guard: true once the user has completed or dismissed the relocation flow — callers (skill/MCP) should not offer it again",
  })
  alreadyPrompted!: boolean;
}

/**
 * One user-approved relocation (TEMA-2073). `sector` is the user's final
 * choice — it may differ from the suggestion. `teamId` defaults to the
 * caller's active team when omitted; a team-scoped sector without a
 * resolvable team degrades to personal, same rule as resolveMemoryPlacement.
 */
export class ApplyRelocationItemDto {
  @ApiProperty({ description: "UUID of the candidate memory to relocate" })
  @IsUUID()
  memoryId!: string;

  @ApiProperty({ description: "Approved destination sector", enum: MEMORY_SECTORS })
  @IsIn(MEMORY_SECTORS)
  sector!: MemorySector;

  @ApiPropertyOptional({ description: "Destination team UUID; defaults to the caller's active team" })
  @IsOptional()
  @IsUUID()
  teamId?: string;
}

export class ApplyRelocationsDto {
  @ApiProperty({
    type: [ApplyRelocationItemDto],
    minItems: 1,
    maxItems: RELOCATION_MAX_ITEMS,
    description: `1 to ${RELOCATION_MAX_ITEMS} items per request (400 above, AC-29)`,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(RELOCATION_MAX_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => ApplyRelocationItemDto)
  relocations!: ApplyRelocationItemDto[];
}

export const RELOCATION_RESULT_ACTIONS = [
  "relocated",
  "merged",
  "superseded",
  "noop",
  "skipped",
] as const;

export type RelocationResultAction = (typeof RELOCATION_RESULT_ACTIONS)[number];

export class ApplyRelocationResultDto {
  @ApiProperty()
  memoryId!: string;

  @ApiProperty({ enum: RELOCATION_RESULT_ACTIONS })
  action!: RelocationResultAction;

  @ApiProperty()
  reason!: string;

  @ApiPropertyOptional({
    description:
      "For merged/superseded/noop — the pre-existing team memory this relocation resolved against",
  })
  targetMemoryId?: string;
}

export class ApplyRelocationsResponseDto {
  @ApiProperty({ type: [ApplyRelocationResultDto] })
  results!: ApplyRelocationResultDto[];
}

/**
 * Body for POST /memories/relocation-candidates/dismiss (TEMA-2076) — sets
 * the one-time marker without applying any relocation, for the "not now,
 * don't ask again" path.
 */
export class DismissRelocationResponseDto {
  @ApiProperty()
  dismissed!: boolean;
}
