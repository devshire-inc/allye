import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, IsOptional, Max, Min } from "class-validator";

/** Query of `GET /api/kb/spaces/:space/tree` (KbTreeQuery). `parent` is a plain id (UUID or short id). */
export class TreeQueryDto {
  @ApiPropertyOptional({ description: "Page (UUID or short id) whose descendants are listed; omitted lists from the space root" })
  @IsOptional()
  parent?: unknown;

  @ApiPropertyOptional({ minimum: 1, maximum: 64, description: "Levels returned below the parent (at most the effective depth cap, 8 by default)" })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(64)
  depth?: number;
}
