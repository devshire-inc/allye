// Archive / Unarchive of the open project behind one confirmation (v1 ArchiveProjectDialog, no delete).
// Mutation failures are toasted once here (notifyProjectsError), the one surface of a rejected mutation.
//
// ALY-118.5: the shared `useArchiveProject` invalidates `projects.all` on success (a full refetch), which would
// supersede any cache write of a wrapper, so the v2 flow runs its own mutation on `projectService`: the detail
// entries (route key and id variants that are cached) and every cached list are patched at once, confirmed from
// the returned project, and rolled back per touched project on failure. Nothing is refetched.
import type { Query, QueryClient } from "@tanstack/react-query";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { queryKeys } from "@/lib/query-keys";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { notifyProjectsError } from "@/lib/projects/notify-error";
import { projectService } from "@/services/project.service";
import type { Project, ProjectFilterDto, ProjectSummary } from "@/types/projects.types";
import { toast, useConfirm } from "@v2/ui";

type StatusAction = "archive" | "unarchive";

type Entry =
  | { kind: "detail"; query: Query; prev: Project }
  | { kind: "list"; query: Query; prevItem: ProjectSummary | null; prevIndex: number };

interface Context {
  entries: Entry[];
}

const matches = (item: { id: string; key: string }, idOrKey: string) => item.key === idOrKey || item.id === idOrKey;
const live = (queryClient: QueryClient, query: Query) => queryClient.getQueryCache().get(query.queryHash) === query;

/** Whether a list loaded with `filters` holds a project of this status/team (search filters never insert). */
function listHolds(filters: ProjectFilterDto, project: ProjectSummary): boolean {
  if (filters.q) return false;
  if (filters.team_id && filters.team_id !== project.team?.id) return false;
  return !filters.status || filters.status === project.status;
}

function patchList(list: ProjectSummary[], filters: ProjectFilterDto, project: ProjectSummary, idOrKey: string): ProjectSummary[] {
  const index = list.findIndex((p) => matches(p, idOrKey));
  if (index >= 0) {
    if (filters.status && filters.status !== project.status) return list.filter((_, i) => i !== index);
    const next = list.slice();
    next[index] = { ...list[index], status: project.status, updated_at: project.updated_at || list[index].updated_at };
    return next;
  }
  // A page of a paged list (limit/offset) cannot be extended locally: the caller refetches it instead.
  return listHolds(filters, project) && filters.status && filters.limit === undefined && filters.offset === undefined
    ? [...list, toSummary(project)]
    : list;
}

function toSummary(project: ProjectSummary): ProjectSummary {
  const { apps: _apps, created_by: _by, ...summary } = project as Project;
  return summary;
}

const filtersOf = (query: Query): ProjectFilterDto => (query.queryKey[2] ?? {}) as ProjectFilterDto;

/** Archive/unarchive mutation with the instant cache update (exported for tests; screens use the flow below). */
export function useProjectStatusChange(action: StatusAction) {
  const queryClient = useQueryClient();
  const target = action === "archive" ? "archived" : "active";

  const applyLists = (entries: Entry[], project: ProjectSummary, idOrKey: string) => {
    const gained: Query["queryKey"][] = [];
    for (const e of entries) {
      if (e.kind !== "list") continue;
      const list = queryClient.getQueryData<ProjectSummary[]>(e.query.queryKey);
      if (!Array.isArray(list)) continue;
      const filters = filtersOf(e.query);
      const next = patchList(list, filters, project, idOrKey);
      if (next !== list) queryClient.setQueryData(e.query.queryKey, next);
      // Status-filtered lists that now hold the project (search lists excluded) must show server order/page.
      if (!e.prevItem && filters.status && listHolds(filters, project)) gained.push(e.query.queryKey);
    }
    return gained;
  };

  return useMutation<Project, unknown, string, Context>({
    mutationFn: (idOrKey) => (action === "archive" ? projectService.archive(idOrKey) : projectService.unarchive(idOrKey)),
    onMutate: async (idOrKey) => {
      const cache = queryClient.getQueryCache();
      const details = cache
        .findAll({ queryKey: queryKeys.projects.details() })
        .filter((q) => {
          const data = q.state.data as Project | undefined;
          return q.queryKey[2] === idOrKey || (!!data && matches(data, idOrKey));
        });
      const lists = cache.findAll({ queryKey: queryKeys.projects.lists() });
      await Promise.all([...details, ...lists].map((q) => queryClient.cancelQueries({ queryKey: q.queryKey, exact: true })));

      const entries: Entry[] = [];
      let known: ProjectSummary | undefined;
      for (const query of details) {
        const prev = query.state.data as Project | undefined;
        if (!prev) continue;
        known ??= prev;
        entries.push({ kind: "detail", query, prev });
        queryClient.setQueryData(query.queryKey, { ...prev, status: target });
      }
      for (const query of lists) {
        const list = query.state.data as ProjectSummary[] | undefined;
        if (!Array.isArray(list)) continue;
        const prevIndex = list.findIndex((p) => matches(p, idOrKey));
        known ??= prevIndex >= 0 ? list[prevIndex] : undefined;
        entries.push({ kind: "list", query, prevItem: prevIndex >= 0 ? list[prevIndex] : null, prevIndex });
      }
      if (known) applyLists(entries, { ...known, status: target }, idOrKey);
      return { entries };
    },
    onError: (error, idOrKey, ctx) => {
      for (const e of ctx?.entries ?? []) {
        if (!live(queryClient, e.query)) continue; // cache cleared (team switch): nothing to restore
        if (e.kind === "detail") {
          const current = queryClient.getQueryData<Project>(e.query.queryKey);
          if (current && current.status !== e.prev.status) queryClient.setQueryData(e.query.queryKey, { ...current, status: e.prev.status });
          continue;
        }
        const list = queryClient.getQueryData<ProjectSummary[]>(e.query.queryKey);
        if (!Array.isArray(list)) continue;
        const at = list.findIndex((p) => matches(p, idOrKey));
        let next = list;
        if (!e.prevItem) next = at >= 0 ? list.filter((_, i) => i !== at) : list;
        else if (at >= 0) next = list.map((p, i) => (i === at ? (e.prevItem as ProjectSummary) : p));
        else {
          next = list.slice();
          next.splice(Math.min(Math.max(e.prevIndex, 0), next.length), 0, e.prevItem);
        }
        if (next !== list) queryClient.setQueryData(e.query.queryKey, next);
      }
      notifyProjectsError(error, { operation: "project.mutation" });
    },
    onSuccess: async (project, idOrKey, ctx) => {
      toast.success(`Project ${project?.key ?? ""} ${action === "archive" ? "archived" : "unarchived"}`);
      const entries = ctx?.entries ?? [];
      if (entries.some((e) => !live(queryClient, e.query))) {
        // The cache was cleared since the click (team switch): write nothing, settle by invalidation only.
        void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
        return;
      }
      // A refetch that started before the commit would answer the old state: drop it, then confirm from the response.
      await Promise.all(entries.map((e) => queryClient.cancelQueries({ queryKey: e.query.queryKey, exact: true })));
      if (entries.some((e) => !live(queryClient, e.query))) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all });
        return;
      }
      for (const e of entries) {
        if (e.kind === "detail") queryClient.setQueryData(e.query.queryKey, project);
      }
      // Lists that gained the project refetch (active ones now) to show the server order/page; only those.
      const gained = applyLists(entries, project, idOrKey);
      // Safety net: lists mounted mid-flight (not in the snapshot) turn stale without fetching now.
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.lists(), refetchType: "none" });
      for (const queryKey of gained) void queryClient.invalidateQueries({ queryKey, exact: true });
    },
  });
}

export function useArchiveProjectFlow(project: Pick<Project, "key" | "name" | "status">) {
  const confirm = useConfirm();
  const archive = useProjectStatusChange("archive");
  const unarchive = useProjectStatusChange("unarchive");
  const archived = project.status === "archived";
  const { key, name } = project;

  const request = useCallback(async () => {
    const description = archived ? PROJECTS_LABELS.unarchiveProjectDescription : PROJECTS_LABELS.archiveProjectDescription;
    const ok = await confirm({
      title: archived ? PROJECTS_LABELS.unarchiveProjectTitle : PROJECTS_LABELS.archiveProjectTitle,
      description: `${name} (${key}) — ${description}`,
      confirmLabel: archived ? PROJECTS_LABELS.unarchive : PROJECTS_LABELS.archive,
      tone: archived ? "default" : "danger",
    });
    if (!ok) return;
    (archived ? unarchive : archive).mutate(key);
  }, [archived, archive, confirm, key, name, unarchive]);

  return { archived, request, pending: archive.isPending || unarchive.isPending };
}
