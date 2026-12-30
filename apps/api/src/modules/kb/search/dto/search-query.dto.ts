import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional } from "class-validator";

/**
 * Query of `GET /api/kb/search` (KbSearchQuery). Plain values on purpose: the service interprets
 * them (a specific 422 per rule, KB_NOT_FOUND for a scope the caller cannot read) and the query text
 * is never echoed back.
 */
export class KbSearchQueryDto {
  @ApiPropertyOptional({ description: "Free text, at most 500 characters. Quotes, `or` and a leading `-` are operators." })
  @IsOptional()
  q?: unknown;

  @ApiPropertyOptional({ description: "Space UUID, `_company`, a project key or `~me`" })
  @IsOptional()
  space?: unknown;

  @ApiPropertyOptional({ description: "`company`, `project` or `personal` (personal is the caller's own notes only)" })
  @IsOptional()
  space_kind?: unknown;

  @ApiPropertyOptional({ description: "Project key or UUID, resolved to its space" })
  @IsOptional()
  project?: unknown;

  @ApiPropertyOptional({ description: "Page UUID or short id: that page and its live descendants" })
  @IsOptional()
  under_page?: unknown;

  @ApiPropertyOptional({ description: "`true` to include the caller's own personal pages" })
  @IsOptional()
  include_personal?: unknown;

  @ApiPropertyOptional({ description: "1 to 20, default 10" })
  @IsOptional()
  limit?: unknown;

  @ApiPropertyOptional({
    type: String,
    format: "uuid",
    description:
      "Team UUID: narrows the default readable spaces to that team's project spaces (none for a team you are not in); company and personal spaces are unchanged and an explicit space, project or under_page wins",
  })
  @IsOptional()
  team_id?: unknown;
}
