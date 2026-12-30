import { Type } from "class-transformer";
import { IsInt, IsOptional, Max, Min } from "class-validator";

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;
/** Deep offsets scan and discard rows (ALY-180 BR-08): past this the caller narrows the filter instead. */
export const MAX_PAGE_OFFSET = 10_000;

/** `limit` (default 50, max 200) and `offset` (API plan §6). */
export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_LIMIT)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_PAGE_OFFSET, { message: `offset must not exceed ${MAX_PAGE_OFFSET}` })
  offset?: number;
}

export interface PageRequest {
  limit: number;
  offset: number;
}

export function pageOf(query: PaginationQueryDto): PageRequest {
  return { limit: query.limit ?? DEFAULT_PAGE_LIMIT, offset: query.offset ?? 0 };
}

export interface Paginated<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

/** A page whose total may be omitted (`include_total=false`, ALY-180 BR-07): never a guessed or unfiltered total. */
export interface PaginatedPage<T> {
  items: T[];
  total?: number;
  limit: number;
  offset: number;
}

/** The `pagination` object of a list response: `{ limit, offset, total }`, without `total` when it was not counted. */
export function paginationOf(page: { limit: number; offset: number; total?: number }): { limit: number; offset: number; total?: number } {
  return page.total === undefined
    ? { limit: page.limit, offset: page.offset }
    : { limit: page.limit, offset: page.offset, total: page.total };
}
