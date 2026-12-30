import { ApiPropertyOptional } from "@nestjs/swagger";
import { plainToInstance, Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  validateSync,
} from "class-validator";
import {
  flattenValidationErrors,
  validationFailed,
} from "../../../common/http/api-error.js";
import {
  MEMORY_MAX_LIMIT,
  MEMORY_MAX_TAGS,
  MEMORY_QUERY_MAX_CODE_POINTS,
  MEMORY_TAG_MAX_CODE_POINTS,
} from "../domain/limits.js";
import { MEMORY_SECTORS, MemorySector } from "../sector-heuristics.js";
import {
  MaxCodePoints,
  NoNulCharacter,
} from "./validators/code-point-length.validator.js";

/** Largest accepted `offset` (ALY-126 BR-05): deeper pages are a 400 naming `offset`. */
export const MEMORY_MAX_OFFSET = 10000;

export const MEMORY_LIST_SORTS = ["updatedAt", "createdAt", "priority"] as const;
export type MemoryListSort = (typeof MEMORY_LIST_SORTS)[number];
export const MEMORY_LIST_ORDERS = ["asc", "desc"] as const;
export type MemoryListOrder = (typeof MEMORY_LIST_ORDERS)[number];
export const MEMORY_LIST_SCOPES = ["personal", "team"] as const;
export type MemoryListScope = (typeof MEMORY_LIST_SCOPES)[number];

/** An empty query-string value (`?limit=`) means "not sent". */
const blankToUndefined = ({ value }: { value: unknown }) =>
  value === "" ? undefined : value;

/**
 * Validated part of the query of GET /memories (ALY-36 AC-23). The route keeps
 * accepting any other query key (the auth guard reads `teamId`, `tenantId`,
 * `token`; clients send cache busters), so this class is applied by
 * `parseListMemoriesQuery` without the whitelist, and the lenient flags
 * (`content`, `orphans`, `include_team`, ...) keep their existing parsing.
 */
export class ListMemoriesQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: MEMORY_MAX_LIMIT, default: MEMORY_MAX_LIMIT })
  @IsOptional()
  @Transform(blankToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MEMORY_MAX_LIMIT)
  limit: number = MEMORY_MAX_LIMIT;

  @ApiPropertyOptional({ minimum: 0, maximum: MEMORY_MAX_OFFSET, default: 0 })
  @IsOptional()
  @Transform(blankToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MEMORY_MAX_OFFSET)
  offset: number = 0;

  @ApiPropertyOptional({ description: "Substring filter on title and content" })
  @IsOptional()
  @IsString()
  @MaxCodePoints(MEMORY_QUERY_MAX_CODE_POINTS)
  @NoNulCharacter()
  query?: string;

  @ApiPropertyOptional({ description: "Filter by sector", enum: MEMORY_SECTORS })
  @IsOptional()
  @IsIn(MEMORY_SECTORS)
  sector?: MemorySector;

  @ApiPropertyOptional({
    description:
      "Sort key. Omitted or an unknown string sorts by updatedAt (newest first by default); an array or object is a 400",
    enum: MEMORY_LIST_SORTS,
  })
  @IsOptional()
  @Transform(({ value }) => {
    if (typeof value !== "string") return value === "" ? undefined : value;
    const trimmed = value.trim();
    // Legacy callers sent values such as `relevance`: unknown strings stay lenient.
    return (MEMORY_LIST_SORTS as readonly string[]).includes(trimmed) ? trimmed : undefined;
  })
  @IsIn(MEMORY_LIST_SORTS)
  sort?: MemoryListSort;

  @ApiPropertyOptional({ description: "Sort direction", enum: MEMORY_LIST_ORDERS, default: "desc" })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(MEMORY_LIST_ORDERS)
  order: MemoryListOrder = "desc";

  @ApiPropertyOptional({
    description: "Only memories of this scope (within the visible union)",
    enum: MEMORY_LIST_SCOPES,
  })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(MEMORY_LIST_SCOPES)
  scope?: MemoryListScope;

  @ApiPropertyOptional({
    description: "Sectors, CSV or repeated; any-match, at most 7 distinct (ANDed with `sector`)",
    enum: MEMORY_SECTORS,
    isArray: true,
  })
  @IsOptional()
  @Transform(({ value }) => {
    if (!value) return undefined;
    // Only a string (CSV) or a repeated key (array) is a list; anything else
    // (a qs object) is left as is so @IsArray answers 400 naming sectors.
    if (!Array.isArray(value) && typeof value !== "string") return value;
    const values: unknown[] = Array.isArray(value) ? value : [value];
    const sectors: unknown[] = [];
    for (const entry of values) {
      const parts: unknown[] = typeof entry === "string" ? entry.split(",") : [entry];
      for (const part of parts) {
        const item = typeof part === "string" ? part.trim() : part;
        if (item !== "" && !sectors.includes(item)) sectors.push(item);
      }
    }
    return sectors.length > 0 ? sectors : undefined;
  })
  @IsArray()
  @ArrayMaxSize(MEMORY_SECTORS.length)
  @IsIn(MEMORY_SECTORS, { each: true })
  sectors?: MemorySector[];

  @ApiPropertyOptional({ description: "Tags, CSV or repeated; any-match", type: [String] })
  @IsOptional()
  @Transform(({ value }) => {
    if (!value) return undefined;
    // Only a string (CSV) or a repeated key (array) is a tag list; anything
    // else (a qs object) is left as is so @IsArray answers 400 naming tags.
    if (!Array.isArray(value) && typeof value !== "string") return value;
    const values: unknown[] = Array.isArray(value) ? value : value.split(",");
    const tags = values
      .map((tag) => (typeof tag === "string" ? tag.trim() : tag))
      .filter((tag) => tag !== "");
    return tags.length > 0 ? tags : undefined;
  })
  @IsArray()
  @ArrayMaxSize(MEMORY_MAX_TAGS)
  @IsString({ each: true })
  @MaxCodePoints(MEMORY_TAG_MAX_CODE_POINTS, { each: true })
  @NoNulCharacter({ each: true })
  tags?: string[];
}

/**
 * Validates the list query and returns the typed values. A bad value is a 400
 * VALIDATION_FAILED whose `details.fields[].field` names the parameter, the
 * same body the global pipe produces for the other routes. A blank `query` is
 * "no query" (as before) and is returned trimmed.
 */
export function parseListMemoriesQuery(raw: Record<string, unknown>): ListMemoriesQueryDto {
  const dto = plainToInstance(
    ListMemoriesQueryDto,
    {
      limit: raw.limit,
      offset: raw.offset,
      query: raw.query,
      tags: raw.tags,
      sector: raw.sector,
      sort: raw.sort,
      order: raw.order,
      scope: raw.scope,
      sectors: raw.sectors,
    },
    { exposeUnsetFields: false },
  );
  const errors = validateSync(dto);
  if (errors.length > 0) {
    throw validationFailed(flattenValidationErrors(errors));
  }
  const trimmed = typeof dto.query === "string" ? dto.query.trim() : undefined;
  dto.query = trimmed && trimmed.length > 0 ? trimmed : undefined;
  return dto;
}
