import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional } from "class-validator";

/**
 * Query of `GET /api/kb/pages/:page/backlinks` and `GET /api/kb/specs/:spec/pages` (KbLinkListQuery).
 * Plain values: the service interprets them AFTER the read check (D-04); a malformed cursor is
 * KB_NOT_FOUND and an unusable limit falls back to the default.
 */
export class KbLinkListQueryDto {
  @ApiPropertyOptional({ description: "1 to 50, default 25" })
  @IsOptional()
  limit?: unknown;

  @ApiPropertyOptional({ description: "`next_cursor` of the previous page" })
  @IsOptional()
  cursor?: unknown;
}
