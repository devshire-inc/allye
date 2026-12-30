import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  ArrayMaxSize,
  IsString,
  IsNotEmpty,
  IsOptional,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  Min,
  Max,
} from "class-validator";
import {
  MEMORY_GRAPH_MAX_DEPTH,
  MEMORY_MAX_TAGS,
  MEMORY_QUERY_MAX_CODE_POINTS,
  MEMORY_TAG_MAX_CODE_POINTS,
} from "../domain/limits.js";
import { MEMORY_SECTORS, MemorySector } from "../sector-heuristics.js";
import {
  MaxCodePoints,
  NoNulCharacter,
} from "./validators/code-point-length.validator.js";

export class SearchMemoryDto {
  @ApiProperty({
    description: "Natural language search query",
    example: "How does the authentication system work?",
  })
  @IsString()
  @IsNotEmpty()
  @MaxCodePoints(MEMORY_QUERY_MAX_CODE_POINTS)
  @NoNulCharacter()
  query!: string;

  @ApiPropertyOptional({
    description: "Maximum number of results to return",
    default: 5,
    minimum: 1,
    maximum: 20,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  // Stricter than the API-wide ceiling MEMORY_MAX_LIMIT (100, AC-23); raising
  // it is additive but unneeded, lowering it would break callers: it stays 20.
  @Max(20)
  limit?: number;

  @ApiPropertyOptional({
    description: "Filter results by tags",
    example: ["authentication", "security"],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MEMORY_MAX_TAGS)
  @IsString({ each: true })
  @MaxCodePoints(MEMORY_TAG_MAX_CODE_POINTS, { each: true })
  @NoNulCharacter({ each: true })
  tags?: string[];

  @ApiPropertyOptional({
    description:
      "Returns full content (verbatim) when true. Default false uses the MemPalace-style 2-phase retrieval: metadata only; caller hydrates content on demand.",
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === "true" || value === true)
  @IsBoolean()
  return_content?: boolean = false;

  @ApiPropertyOptional({
    description:
      "When true, each hit includes its direct neighbors in relatedMemories.",
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === "true" || value === true)
  @IsBoolean()
  enrich_with_graph?: boolean = false;

  @ApiPropertyOptional({
    description:
      "Depth for enrichment. Currently the service clamps execution to 1 — multi-hop enrichment is deferred until cost is measured. The DTO accepts 1-3 (AC-23) for forward-compat so existing clients don't need to resubmit when multi-hop lands.",
    minimum: 1,
    maximum: MEMORY_GRAPH_MAX_DEPTH,
    default: 1,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MEMORY_GRAPH_MAX_DEPTH)
  graph_depth?: number = 1;

  @ApiPropertyOptional({
    description: "Filter results by sector",
    enum: MEMORY_SECTORS,
  })
  @IsOptional()
  @IsIn(MEMORY_SECTORS)
  sector?: MemorySector;

  @ApiPropertyOptional({
    description:
      "Filter results by scope. Absent = union of personal + active team.",
    enum: ["personal", "team"],
  })
  @IsOptional()
  @IsIn(["personal", "team"])
  scope?: "personal" | "team";
}

export class RelatedMemoryHitDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ nullable: true })
  title!: string | null;

  @ApiProperty({
    description:
      "Edge type: similar | extends | caused_by | supersedes | contradicts | depends_on",
  })
  relationType!: string;

  @ApiProperty({ description: "outgoing or incoming relative to the hit" })
  direction!: "outgoing" | "incoming";

  @ApiProperty({ description: "Relation strength [0,1]." })
  strength!: number;
}

export class SearchMemoryResultDto {
  @ApiProperty({ description: "Memory ID" })
  id!: string;

  @ApiProperty({ description: "Memory title" })
  title!: string;

  @ApiPropertyOptional({
    description:
      "Memory content (verbatim). Only populated when return_content=true.",
  })
  content?: string;

  @ApiProperty({ description: "Memory tags", type: [String] })
  tags!: string[];

  @ApiProperty({
    description:
      "Similarity score. When RERANK_ENABLED is on and the cross-encoder " +
      "answered, this is the Cohere relevance score for this " +
      "result (0-1, not comparable to cosine/RRF, and not comparable " +
      "across queries) — reranking replaces the phase-1 ranking score with " +
      "this one. Otherwise: when HYBRID_SEARCH_ENABLED is on, " +
      "this is the fused Reciprocal Rank Fusion score across the " +
      "vector/FTS/graph streams (not a 0-1 cosine similarity). When both " +
      "flags are off, this stays the plain vector cosine similarity (0-1).",
    example: 0.85,
  })
  similarity!: number;

  @ApiProperty({
    description: "Priority score (0-1) — useful for triage in light search",
  })
  priorityScore!: number;

  @ApiPropertyOptional({
    description: "Sector the memory is stored under",
    enum: MEMORY_SECTORS,
  })
  sector?: string;

  @ApiPropertyOptional({ description: "Memory scope (personal | team)" })
  scope?: string;

  @ApiPropertyOptional({
    description:
      "True when the caller authored this memory; false for teammates' team memories.",
  })
  owned?: boolean;

  @ApiPropertyOptional({ description: "Created at timestamp" })
  createdAt?: Date;

  @ApiPropertyOptional({ description: "Updated at timestamp" })
  updatedAt?: Date;

  @ApiPropertyOptional({
    type: [RelatedMemoryHitDto],
    description:
      "Direct neighbors in the memory graph. Populated only when enrich_with_graph=true.",
  })
  relatedMemories?: RelatedMemoryHitDto[];
}
