import { ApiProperty } from "@nestjs/swagger";

/**
 * A single pinned preference in the briefing (TEMA-2107). Preferences are
 * meant to be read in full, so `content` is always present — unlike
 * SearchMemoryResultDto's content, which is only populated on request.
 */
export class PreferenceMemoryDto {
  @ApiProperty({ description: "Memory ID" })
  id!: string;

  @ApiProperty({ description: "Memory title", nullable: true })
  title!: string | null;

  @ApiProperty({ description: "Memory content (verbatim)" })
  content!: string;

  @ApiProperty({ description: "Memory tags", type: [String] })
  tags!: string[];

  @ApiProperty({ description: "Created at timestamp" })
  createdAt!: Date;

  @ApiProperty({ description: "Updated at timestamp" })
  updatedAt!: Date;
}

export class PreferencesBriefingResponseDto {
  @ApiProperty({
    description:
      "Pinned preferences for the caller, within a small deterministic budget (item count and total content chars) — no semantic search involved.",
    type: [PreferenceMemoryDto],
  })
  items!: PreferenceMemoryDto[];
}
