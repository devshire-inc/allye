import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useApiCatalog } from "@/hooks/use-api-catalog";
import { queryKeys } from "@/lib/query-keys";
import { teamService } from "@/services/team.service";
import type { ApiLifecycleStatus, TApiCatalogFilter } from "@/types/api-catalog.types";

export interface ApiCatalogListFilters {
  search: string;
  /** A lifecycle status, or "all". */
  status: string;
  /** A team id, or "all". */
  team: string;
}

export interface CatalogRequestOptions {
  /**
   * Request key of the team filter: `team_id` for the list screen (scoped to the selected team, ALY-156 D-09),
   * the legacy `teamId` for Manage (cross-team).
   */
  teamParam?: "teamId" | "team_id";
}

/**
 * The service reads `query`, `status[]` and `teamId` or `team_id` (v1 passed `search` and `lifecycle_status`,
 * which the service ignores, so only the team filtered). v2 sends the keys the service and the API read (the
 * request changes on purpose).
 */
export function toCatalogRequest(
  filters: ApiCatalogListFilters,
  { teamParam = "teamId" }: CatalogRequestOptions = {},
): Partial<TApiCatalogFilter> {
  const request: Partial<TApiCatalogFilter> = {};
  if (filters.search) request.query = filters.search;
  if (filters.status !== "all") request.status = [filters.status as ApiLifecycleStatus];
  if (filters.team !== "all") request[teamParam] = filters.team;
  return request;
}

/** The catalog list for the active filters (shared `useApiCatalog`, `queryKeys.apiCatalog.list`). */
export function useApiCatalogList(
  filters: ApiCatalogListFilters,
  { teamParam = "teamId", enabled = true }: CatalogRequestOptions & { enabled?: boolean } = {},
) {
  const { search, status, team } = filters;
  const request = useMemo(() => toCatalogRequest({ search, status, team }, { teamParam }), [search, status, team, teamParam]);
  const query = useApiCatalog(request, { enabled });
  return { ...query, apis: query.data?.specifications ?? [] };
}

/** Teams for the Manage filter: every team, under `queryKeys.teams.summary()` (Manage is cross-team). */
export function useCatalogTeams() {
  return useQuery({
    queryKey: queryKeys.teams.summary(),
    queryFn: () => teamService.listTeamsSummary(),
  });
}
