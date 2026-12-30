import type { UseQueryResult } from "@tanstack/react-query";

import type { Paginated } from "@/types/projects.types";

export type LaneStatus = "pending" | "success" | "error";

/**
 * Uniform lane shape (AC-05). A lane paints on its own: `rows` are what is shown, `total` is the
 * response `total` (D-06), `truncated` says "showing {shown} of {total}" applies. A failure stays in the lane.
 */
export interface LaneQuery<T> {
  status: LaneStatus;
  rows: T[];
  total: number;
  shown: number;
  truncated: boolean;
  /** `total` is a lower bound (the page was cut, or a source list was capped): the head shows `N+`. */
  approximate: boolean;
  error: unknown;
  refetch: () => void;
}

export function makeLane<T>(
  status: LaneStatus,
  rows: T[],
  total: number,
  error: unknown,
  refetch: () => void,
  approximate = false,
): LaneQuery<T> {
  return { status, rows, total, shown: rows.length, truncated: total > rows.length, approximate, error, refetch };
}

type PageResult<T> = Pick<UseQueryResult<Paginated<T>>, "status" | "data" | "error" | "refetch">;

/** A lane from one list query; `reshape` can post-process the page (dedupe, window, sort). */
export function laneFromPage<T extends { id: string }>(
  query: PageResult<T>,
  reshape?: (page: Paginated<T>) => { rows: T[]; total: number; approximate?: boolean },
): LaneQuery<T> {
  const refetch = () => void query.refetch();
  if (!query.data) return makeLane(query.status === "error" ? "error" : "pending", [], 0, query.error, refetch);
  const shaped = reshape ? reshape(query.data) : undefined;
  const seen = new Set<string>();
  const rows = (shaped?.rows ?? query.data.items).filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  const total = shaped?.total ?? query.data.pagination.total;
  return makeLane("success", rows, Math.max(total, rows.length), null, refetch, shaped?.approximate ?? false);
}
