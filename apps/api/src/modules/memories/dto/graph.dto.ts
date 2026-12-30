import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from "class-validator";
import {
  MEMORY_GRAPH_MAX_DEPTH,
  MEMORY_GRAPH_MAX_NODES,
} from "../domain/limits.js";
import { MEMORY_SECTORS, MemorySector } from "../sector-heuristics.js";

/**
 * Query params for GET /memories/:id/graph. Every field is optional; the
 * defaults match the design doc (depth=2, limit=50, invalidated=false).
 * Booleans and CSV arrays come in as strings from the HTTP layer and are
 * coerced here so the controller can trust the types.
 */
export class GraphQueryDto {
  @ApiPropertyOptional({
    description: "BFS maximum depth (1-3).",
    minimum: 1,
    maximum: MEMORY_GRAPH_MAX_DEPTH,
    default: 2,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MEMORY_GRAPH_MAX_DEPTH)
  depth?: number = 2;

  @ApiPropertyOptional({
    description: "Filter edges by relation type. Accepts CSV or array.",
    type: [String],
    example: ["extends", "supersedes"],
  })
  @IsOptional()
  @Transform(({ value }) =>
    Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(",").map((v) => v.trim()).filter(Boolean)
        : value,
  )
  @IsArray()
  @IsString({ each: true })
  relation_types?: string[];

  @ApiPropertyOptional({
    description:
      "Include memories and edges marked invalidated_at (historical view).",
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === "true" || value === true)
  @IsBoolean()
  include_invalidated?: boolean = false;

  @ApiPropertyOptional({
    description: "Maximum number of nodes returned.",
    minimum: 1,
    maximum: MEMORY_GRAPH_MAX_NODES,
    default: 50,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MEMORY_GRAPH_MAX_NODES)
  limit?: number = 50;

  @ApiPropertyOptional({
    description: "Minimum relation strength [0,1]. Filters out weak edges.",
    minimum: 0,
    maximum: 1,
    default: 0,
  })
  @IsOptional()
  @Type(() => Number)
  @Min(0)
  @Max(1)
  min_strength?: number = 0;
}

export class GraphNodeDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ nullable: true })
  title!: string | null;

  @ApiProperty({ type: [String] })
  tags!: string[];

  @ApiProperty({ description: "Priority score [0,1]." })
  priorityScore!: number;

  @ApiProperty({ enum: MEMORY_SECTORS, description: "Sector of the memory (visible nodes only)." })
  sector!: string;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty({ nullable: true })
  invalidatedAt!: Date | null;

  @ApiProperty({ description: "BFS distance from the root memory." })
  depth!: number;
}

export class GraphEdgeDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  sourceId!: string;

  @ApiProperty()
  targetId!: string;

  @ApiProperty({
    description:
      "similar | extends | caused_by | supersedes | contradicts | depends_on",
  })
  relationType!: string;

  @ApiProperty({ description: "Relation strength [0,1]." })
  strength!: number;

  @ApiProperty({
    description: "Provenance: system:embedding | system:llm | user:manual.",
  })
  createdBy!: string;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty({ nullable: true })
  invalidatedAt!: Date | null;
}

export class GraphStatsDto {
  @ApiProperty()
  totalNodes!: number;

  @ApiProperty()
  totalEdges!: number;

  @ApiProperty()
  maxDepthReached!: number;
}

export class GraphResponseDto {
  @ApiProperty()
  rootMemoryId!: string;

  @ApiProperty({ type: [GraphNodeDto] })
  nodes!: GraphNodeDto[];

  @ApiProperty({ type: [GraphEdgeDto] })
  edges!: GraphEdgeDto[];

  @ApiProperty({ type: GraphStatsDto })
  stats!: GraphStatsDto;
}

/**
 * Query params for GET /memories/graph — the FULL graph visible to the
 * caller (personal + active-team union), as opposed to the BFS subgraph
 * of a single memory above (TEMA-2012). No depth: this is not a
 * traversal. Absent scope means the whole union; scope narrows to one
 * branch only (tenant scope is out of the F1 visualization).
 */
export class FullGraphQueryDto {
  @ApiPropertyOptional({
    description: "Filter nodes by sector. Accepts CSV or array.",
    enum: MEMORY_SECTORS,
    isArray: true,
  })
  @IsOptional()
  @Transform(({ value }) =>
    Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(",").map((v) => v.trim()).filter(Boolean)
        : value,
  )
  @IsArray()
  @IsIn(MEMORY_SECTORS, { each: true })
  sectors?: MemorySector[];

  @ApiPropertyOptional({
    description: "Restrict to one visibility branch. Absent = union.",
    enum: ["personal", "team"],
  })
  @IsOptional()
  @IsIn(["personal", "team"])
  scope?: "personal" | "team";

  @ApiPropertyOptional({
    description: "Minimum relation strength [0,1]. Filters out weak edges.",
    minimum: 0,
    maximum: 1,
    default: 0,
  })
  @IsOptional()
  @Type(() => Number)
  @Min(0)
  @Max(1)
  min_strength?: number = 0;

  @ApiPropertyOptional({
    description:
      "Maximum number of nodes returned (ordered by priority, then recency). Omit to return everything visible to the caller.",
    minimum: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  @ApiPropertyOptional({
    description:
      "Include memories and edges marked invalidated_at (historical view).",
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === "true" || value === true)
  @IsBoolean()
  include_invalidated?: boolean = false;
}

/**
 * Lean node for visualization — deliberately WITHOUT content. The
 * client fetches content on click via GET /memories/:id.
 */
export class FullGraphNodeDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ nullable: true })
  title!: string | null;

  @ApiProperty({ enum: MEMORY_SECTORS })
  sector!: string;

  @ApiProperty({ description: "personal | team" })
  scope!: string;

  @ApiProperty({ description: "Priority score [0,1]." })
  importance!: number;

  @ApiProperty()
  accessCount!: number;

  @ApiProperty()
  pinned!: boolean;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty({
    description: "Count of active edges touching this node.",
  })
  neighborCount!: number;
}

export class FullGraphEdgeDto {
  @ApiProperty()
  source!: string;

  @ApiProperty()
  target!: string;

  @ApiProperty({
    description:
      "similar | extends | caused_by | supersedes | contradicts | depends_on",
  })
  type!: string;

  @ApiProperty({ description: "Relation strength [0,1]." })
  strength!: number;
}

export class FullGraphStatsDto {
  @ApiProperty()
  totalNodes!: number;

  @ApiProperty()
  totalEdges!: number;
}

export class FullGraphResponseDto {
  @ApiProperty({ type: [FullGraphNodeDto] })
  nodes!: FullGraphNodeDto[];

  @ApiProperty({ type: [FullGraphEdgeDto] })
  edges!: FullGraphEdgeDto[];

  @ApiProperty({ type: FullGraphStatsDto })
  stats!: FullGraphStatsDto;
}

/**
 * Query params for GET /memories/:id/relations (1-hop lookup).
 */
export class RelationsQueryDto {
  @ApiPropertyOptional({
    description: "Which side(s) to include.",
    enum: ["outgoing", "incoming", "both"],
    default: "both",
  })
  @IsOptional()
  @IsString()
  direction?: "outgoing" | "incoming" | "both" = "both";

  @ApiPropertyOptional({
    description: "Filter by relation type. Accepts CSV or array.",
    type: [String],
  })
  @IsOptional()
  @Transform(({ value }) =>
    Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(",").map((v) => v.trim()).filter(Boolean)
        : value,
  )
  @IsArray()
  @IsString({ each: true })
  relation_types?: string[];

  @ApiPropertyOptional({
    description: "Include relations marked invalidated_at.",
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === "true" || value === true)
  @IsBoolean()
  include_invalidated?: boolean = false;

  @ApiPropertyOptional({
    description: "Minimum relation strength [0,1]. Filters out weak edges.",
    minimum: 0,
    maximum: 1,
    default: 0,
  })
  @IsOptional()
  @Type(() => Number)
  @Min(0)
  @Max(1)
  min_strength?: number = 0;
}

export class RelationPeerDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ nullable: true })
  title!: string | null;

  @ApiProperty({ nullable: true })
  invalidatedAt!: Date | null;
}

export class RelationEdgeDto {
  @ApiProperty()
  relationId!: string;

  @ApiProperty()
  relationType!: string;

  @ApiProperty()
  strength!: number;

  @ApiProperty({ nullable: true })
  invalidatedAt!: Date | null;

  @ApiProperty({ type: RelationPeerDto })
  peer!: RelationPeerDto;
}

export class RelationsResponseDto {
  @ApiProperty()
  memoryId!: string;

  @ApiProperty({ type: [RelationEdgeDto] })
  outgoing!: RelationEdgeDto[];

  @ApiProperty({ type: [RelationEdgeDto] })
  incoming!: RelationEdgeDto[];
}
