import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  MEMORY_SCOPES,
  MEMORY_SECTORS,
  MemoryScope,
  MemorySector,
} from "../sector-heuristics.js";

export class TopConnectedMemoryDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ nullable: true })
  title!: string | null;

  @ApiProperty({ description: "Number of distinct relations this memory participates in (outgoing + incoming)." })
  relationCount!: number;
}

export class BySectorStatDto {
  @ApiProperty({ enum: MEMORY_SECTORS })
  sector!: MemorySector;

  @ApiProperty({ description: "Active (not archived, not invalidated) memories in this sector, within the personal + active-team union." })
  count!: number;

  @ApiProperty({ description: "Subset of count created within the last 30 days." })
  recentCount!: number;
}

export class ByScopeStatDto {
  @ApiProperty({ enum: MEMORY_SCOPES })
  scope!: MemoryScope;

  @ApiProperty({ description: "Active memories with this scope visible to the caller." })
  count!: number;
}

export class MemoryStatsResponseDto {
  @ApiProperty({ description: "All memories visible to the caller (personal + active-team union), including archived/invalidated." })
  total!: number;

  @ApiProperty({ description: "Memories not archived and not invalidated." })
  active!: number;

  @ApiProperty({ description: "Memories with archived_at IS NOT NULL." })
  archived!: number;

  @ApiProperty({ description: "Count of active memory_relations (invalidated_at IS NULL) whose source is visible to the caller." })
  relationsTotal!: number;

  @ApiProperty({ description: "2 * relationsTotal / active. Zero when active === 0." })
  avgRelationsPerMemory!: number;

  @ApiProperty({ description: "Active memories with zero active relations in either direction." })
  orphans!: number;

  @ApiPropertyOptional({
    description: "The active memory with the highest active-relation count. Null when the caller has no relations.",
    type: TopConnectedMemoryDto,
    nullable: true,
  })
  topConnected!: TopConnectedMemoryDto | null;

  @ApiProperty({
    description: "Active-memory distribution per sector. Always all 7 canonical sectors, zero-filled, in MEMORY_SECTORS order.",
    type: [BySectorStatDto],
  })
  bySector!: BySectorStatDto[];

  @ApiProperty({
    description: "Active-memory distribution per scope. Always both scopes (personal, team), zero-filled.",
    type: [ByScopeStatDto],
  })
  byScope!: ByScopeStatDto[];
}
