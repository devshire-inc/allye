import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";

import { useTeamScope } from "@/hooks/use-active-team-id";
import { queryKeys } from "@/lib/query-keys";
import { scopeEnabled, withActiveTeam } from "@/lib/team-scope";
import { epicService } from "@/services/epic.service";
import { projectService } from "@/services/project.service";
import { specService } from "@/services/spec.service";
import { taskService } from "@/services/task.service";
import { todoService, type TodoItem } from "@/services/todo.service";
import type {
  Epic,
  Paginated,
  ProjectOverview,
  ProjectSummary,
  SpecFilterDto,
  Task,
  TaskFilterDto,
} from "@/types/projects.types";

import { dedupeById, LANE_LIMIT, type LaneSpec } from "./lane-model";
import { laneFromPage, makeLane, type LaneQuery } from "./lane-types";

/**
 * Building blocks of the Home lanes. Every lane is ONE request for ONE page (no `offset`, never
 * `fetchAllPages`), keyed through `queryKeys` (home variants)/shared keys with the team inside the filters, so a team
 * change is a new key and the superseded request is dropped. No polling: only the realtime invalidation.
 */

/** Team-scoped filters (`team_id` when a team is selected) and whether the query may run (D-16). */
export function useLaneScope() {
  const scope = useTeamScope();
  return {
    enabled: scopeEnabled(scope),
    scoped: <F extends object>(filters: F) => withActiveTeam(filters, scope),
    teamId: scope.status === "ready" ? scope.teamId : null,
  };
}

export function useProjectsLane(): { lane: LaneQuery<ProjectSummary>; ids: string[] } {
  const { enabled, scoped } = useLaneScope();
  const filters = scoped({ status: "active" as const, limit: LANE_LIMIT });
  const query = useQuery({
    queryKey: queryKeys.projects.homeList(filters),
    queryFn: () => projectService.listPage(filters),
    enabled,
  });
  const lane = laneFromPage(query);
  const ids = useMemo(() => lane.rows.map((project) => project.id), [lane.rows]);
  return { lane, ids };
}

/** One overview per project (addressed by project: the shared `projects.overview` key, shared by Team and Me). */
export function useOverviews(ids: string[]) {
  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: queryKeys.projects.overview(id),
      queryFn: (): Promise<ProjectOverview> => projectService.overview(id),
    })),
  });
  const overviews = results.map((result) => result.data);
  const failed = results.find((result) => result.status === "error");
  const loading = results.some((result) => result.status === "pending");
  return {
    ids,
    overviews,
    status: (failed ? "error" : loading ? "pending" : "success") as LaneQuery<never>["status"],
    error: failed?.error ?? null,
    refetch: () => results.forEach((result) => void result.refetch()),
  };
}

/** Phone lane-by-lane loading (ALY-188): `enabled` gates the request, `abortable` cancels it when the lane is left. */
export interface LaneRequestOptions {
  enabled?: boolean;
  abortable?: boolean;
}

export function useSpecLane(
  lane: string,
  filters: SpecFilterDto,
  reshape?: (page: Paginated<LaneSpec>) => { rows: LaneSpec[]; total: number },
  options: LaneRequestOptions = {},
) {
  const { enabled, scoped } = useLaneScope();
  const full = scoped(filters);
  const query = useQuery({
    queryKey: queryKeys.specs.homeLane(lane, full as Record<string, unknown>),
    // Reading `signal` makes the query cancel its request when no observer is left (the lane was switched away).
    queryFn: ({ signal }): Promise<Paginated<LaneSpec>> => specService.listPage(full, options.abortable ? { signal } : undefined),
    enabled: enabled && (options.enabled ?? true),
  });
  return laneFromPage(query, reshape);
}

export function useTaskLane(lane: string, filters: TaskFilterDto, options: LaneRequestOptions = {}): LaneQuery<Task> {
  const { enabled, scoped } = useLaneScope();
  const full = scoped(filters);
  const query = useQuery({
    queryKey: queryKeys.tasks.homeLane(lane, full as Record<string, unknown>),
    queryFn: () => taskService.listPage(full),
    enabled: enabled && (options.enabled ?? true),
  });
  return laneFromPage(query);
}

/**
 * Todos are per user (no team). Same key and request as `useTodos()` with no filters, so Home never
 * issues it twice; the list has no `total`, the lane count is its length.
 */
export function useTodosLane(): LaneQuery<TodoItem> {
  const query = useQuery({
    queryKey: queryKeys.todos.list({}),
    queryFn: () => todoService.getTodos(),
  });
  const refetch = () => void query.refetch();
  if (!query.data) return makeLane(query.status === "error" ? "error" : "pending", [], 0, query.error, refetch);
  const rows = dedupeById(query.data);
  return makeLane("success", rows, rows.length, null, refetch);
}

/** One epics page per project (Me view); aggregated into a single lane. */
export function useEpicsByProject(ids: string[]): LaneQuery<Epic> {
  const results = useQueries({
    queries: ids.map((id) => {
      const filters = { project_id: id, limit: LANE_LIMIT };
      return { queryKey: queryKeys.epics.homeList(filters), queryFn: () => epicService.listPage(filters) };
    }),
  });
  const refetch = () => results.forEach((result) => void result.refetch());
  const failed = results.find((result) => result.status === "error");
  const loading = results.some((result) => result.status === "pending");
  const rows = dedupeById(results.flatMap((result) => result.data?.items ?? []));
  const total = results.reduce((sum, result) => sum + (result.data?.pagination.total ?? 0), 0);
  return makeLane(failed ? "error" : loading ? "pending" : "success", rows, Math.max(total, rows.length), failed?.error ?? null, refetch);
}

/**
 * "My open tasks" expanded (ALY-187 BR-03, D-03): ONE page of `limit` rows with `mine=true`, requested only once the
 * strip is opened (`open`), and never followed by another page. Its own lane key, so the load-time MY TASKS NOW
 * request is not reused and collapsing keeps the data.
 */
export function useMyOpenTasksPage(open: boolean, filters: TaskFilterDto): LaneQuery<Task> {
  const { enabled, scoped } = useLaneScope();
  const full = scoped(filters);
  const query = useQuery({
    queryKey: queryKeys.tasks.homeLane("myOpen", full as Record<string, unknown>),
    queryFn: () => taskService.listPage(full),
    enabled: enabled && open,
  });
  return laneFromPage(query);
}
