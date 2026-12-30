import { ApiPropertyOptional } from "@nestjs/swagger";
import { SpecStatus, SpecType } from "@prisma/client";
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from "class-validator";
import { Type } from "class-transformer";
import { PaginationQueryDto } from "../../projects/shared/pagination.dto.js";
import { ToBoolean, ToCsvArray, Trim } from "../../projects/shared/query-transforms.js";
import { SPEC_SORT_FIELDS, sortPattern } from "../../projects/shared/list-sort.js";

/** GET /specs (D-34: done shown and cancelled hidden by default; explicit `status` wins). */
export class SpecFilterDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: "Project UUID or key" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  project_id?: string;

  @ApiPropertyOptional({ description: "Epic UUID or key, or `none` for loose specs" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(64)
  epic_id?: string;

  @ApiPropertyOptional({ description: "Only specs of projects of this team (UUID). A team the caller is not in yields an empty result." })
  @IsOptional()
  @IsUUID()
  team_id?: string;

  @ApiPropertyOptional({ description: "Status or comma-separated statuses (overrides include_done/include_cancelled)", enum: SpecStatus })
  @IsOptional()
  @ToCsvArray()
  @IsEnum(SpecStatus, { each: true })
  status?: SpecStatus[];

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_done?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_cancelled?: boolean;

  @ApiPropertyOptional({
    default: true,
    description: "false: skip the count and omit `pagination.total` (a client that pages until a short page does not need it).",
  })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_total?: boolean;

  @ApiPropertyOptional({ description: "Type or comma-separated types", enum: SpecType })
  @IsOptional()
  @ToCsvArray()
  @IsEnum(SpecType, { each: true })
  type?: SpecType[];

  @ApiPropertyOptional({ description: "Owner UUID or `me`" })
  @IsOptional()
  @Trim()
  @Matches(/^(me|[0-9a-fA-F-]{36})$/, { message: "owner_id must be a UUID or `me`" })
  owner_id?: string;

  @ApiPropertyOptional({ description: "Linked app UUID" })
  @IsOptional()
  @IsUUID()
  app_id?: string;

  @ApiPropertyOptional({ description: "Case-insensitive search on title, key and content" })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(200)
  q?: string;

  @ApiPropertyOptional({ description: "Only in_progress specs without activity for N days (spec_stale)" })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3650)
  stale_days?: number;

  @ApiPropertyOptional({
    description:
      "One of priority|key|title|status|updated_at|submitted_at|approved_at|done_at, `-` prefix for descending. priority = critical first, status = workflow order, key = natural; submitted_at, approved_at and done_at put specs without that timestamp last in both directions. Ties fall back to the default order. Default: -updated_at (stale_days: updated_at).",
    example: "priority",
  })
  @IsOptional()
  @Trim()
  @Matches(sortPattern(SPEC_SORT_FIELDS), { message: `sort must be one of ${SPEC_SORT_FIELDS.join(", ")} (optionally prefixed with -)` })
  sort?: string;
}

export class SpecAnchorsQueryDto {
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  include_deprecated?: boolean;
}
