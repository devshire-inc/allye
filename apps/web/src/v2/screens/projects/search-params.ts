// Typed read/write of the Projects URL contract (ALY-72.1). The keys are the v1 ones: ProjectSpecsTab.tsx
// (view, group, epic, type, owner, app, q, status, priority, sort, done, cancelled), ProjectTasksTab.tsx
// (view, spec, epic, assignee, priority, group, q, sort, mine, done, cancelled), TaskDrawer (task) and
// SpecPage (edit). Existing links and bookmarks keep working, so nothing here renames a param.
import { applyPageTogglesToSearch, pageTogglesFromSearch } from "@/lib/projects/board";
import { PRIORITIES, SPEC_STATUSES } from "@/lib/projects/constants";
import { parseSortParam } from "@/lib/projects/sort";
import type { ProjectPriority, SpecStatus } from "@/types/projects.types";

export type ProjectView = "board" | "list" | "graph";
export type ProjectGroupBy = "none" | "epic" | "status" | "spec" | "assignee";

export interface ProjectSearch {
  view: ProjectView;
  /** As written in the URL; `resolveSpecsGroup` / `resolveTasksGroup` apply each tab's v1 defaults. */
  group?: ProjectGroupBy;
  epic?: string;
  type?: string;
  owner?: string;
  app?: string;
  q?: string;
  status?: SpecStatus;
  priority?: ProjectPriority;
  sort?: string;
  /** `done=1` shows done items (hidden by default so the first page holds open work only, ALY-179). */
  showDone: boolean;
  /** `cancelled=1` shows cancelled items (hidden by default). */
  showCancelled: boolean;
  /** `mine=1` (tasks tab). */
  mine: boolean;
  spec?: string;
  assignee?: string;
  /** `?task=KEY` opens the task drawer. */
  task?: string;
  /** `?edit=1` opens the spec editor. */
  edit: boolean;
}

const VIEWS: readonly ProjectView[] = ["board", "list", "graph"];
const GROUPS: readonly ProjectGroupBy[] = ["none", "epic", "status", "spec", "assignee"];
const STRING_KEYS = ["epic", "type", "owner", "app", "q", "spec", "assignee", "task"] as const;

export function parseProjectSearch(params: URLSearchParams): ProjectSearch {
  const view = params.get("view");
  const group = params.get("group");
  const status = params.get("status");
  const priority = params.get("priority");
  const sort = params.get("sort");
  const toggles = pageTogglesFromSearch(params);
  const state: ProjectSearch = {
    view: VIEWS.includes(view as ProjectView) ? (view as ProjectView) : "board",
    showDone: toggles.showDone,
    showCancelled: toggles.showCancelled,
    mine: params.get("mine") === "1",
    edit: params.get("edit") === "1",
  };
  if (GROUPS.includes(group as ProjectGroupBy)) state.group = group as ProjectGroupBy;
  for (const key of STRING_KEYS) {
    const value = params.get(key);
    if (value) state[key] = value;
  }
  if (status && SPEC_STATUSES.includes(status as SpecStatus)) state.status = status as SpecStatus;
  if (priority && PRIORITIES.includes(priority as ProjectPriority)) state.priority = priority as ProjectPriority;
  if (sort && parseSortParam(sort)) state.sort = sort;
  return state;
}

/** Specs tab view: there is no graph there. */
export function resolveSpecsView(state: ProjectSearch): "board" | "list" {
  return state.view === "list" ? "list" : "board";
}

/** Specs tab grouping (ProjectSpecsTab.tsx:25-36): lists default to epic, boards to none, boards never group by status. */
export function resolveSpecsGroup(state: ProjectSearch): "none" | "epic" | "status" {
  const view = resolveSpecsView(state);
  const raw = state.group === "epic" || state.group === "status" || state.group === "none" ? state.group : undefined;
  const group = raw ?? (view === "list" ? "epic" : "none");
  return view === "board" && group === "status" ? "none" : group;
}

/** Tasks tab grouping (ProjectTasksTab.tsx:35): spec or assignee, else none. */
export function resolveTasksGroup(state: ProjectSearch): "none" | "spec" | "assignee" {
  return state.group === "spec" || state.group === "assignee" ? state.group : "none";
}

/**
 * Applies `patch` over `base` (never mutated) and returns the new params. Defaults are omitted (group=none is not: it differs from the list default), a key in
 * the patch with an undefined or empty value is removed, and params the patch does not mention are kept.
 */
export function serializeProjectSearch(patch: Partial<ProjectSearch>, base: URLSearchParams = new URLSearchParams()): URLSearchParams {
  let next = new URLSearchParams(base);
  const has = (key: keyof ProjectSearch) => key in patch;

  if (has("view")) {
    if (patch.view && patch.view !== "board") next.set("view", patch.view);
    else next.delete("view");
  }
  if (has("group")) {
    // "none" is written: the specs list defaults to epic grouping, so v1 keeps group=none explicit.
    if (patch.group) next.set("group", patch.group);
    else next.delete("group");
  }
  for (const key of [...STRING_KEYS, "status", "priority", "sort"] as const) {
    if (!has(key)) continue;
    const value = patch[key];
    if (value) next.set(key, value);
    else next.delete(key);
  }
  for (const key of ["mine", "edit"] as const) {
    if (!has(key)) continue;
    if (patch[key]) next.set(key, "1");
    else next.delete(key);
  }
  if (has("showDone") || has("showCancelled")) {
    const current = pageTogglesFromSearch(next);
    next = applyPageTogglesToSearch(next, {
      showDone: patch.showDone ?? current.showDone,
      showCancelled: patch.showCancelled ?? current.showCancelled,
    });
  }
  return next;
}
