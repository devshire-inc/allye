// Pure model of the tasks tab (ALY-72.7): API filter, client-side filters, visible columns and the lanes,
// all derived from the URL state with the same lib helpers v1 ProjectTasksTab / TaskBoard / TaskList use.
import { filterTasks, groupTasksByStatus, groupTasksIntoLanes, listFlagsFromToggles, taskColumns, type TaskLane } from "@/lib/projects/board";
import type { Task, TaskFilterDto, TaskStatus } from "@/types/projects.types";

import type { ProjectSearch } from "../search-params";

/** The `GET /tasks` filter of the tab (v1 ProjectTasksTab.tsx:61-69). `spec`, `epic` and `assignee` go as written in the URL. */
export function buildTaskFilter(projectId: string, state: ProjectSearch): TaskFilterDto {
  return {
    project_id: projectId,
    ...(state.spec ? { spec_id: state.spec } : {}),
    ...(state.epic ? { epic_id: state.epic } : {}),
    ...(state.assignee ? { assignee_id: state.assignee } : {}),
    ...(state.mine ? { mine: true } : {}),
    ...(state.priority ? { priority: state.priority } : {}),
    ...listFlagsFromToggles({ showDone: state.showDone, showCancelled: state.showCancelled }),
    ...(state.view === "list" && state.sort ? { sort: state.sort } : {}),
  };
}

/** Priority is also applied client-side (older APIs ignore it); search is client-side on key and title. */
export function applyClientFilters(tasks: Task[], state: ProjectSearch): Task[] {
  const byPriority = state.priority ? tasks.filter((t) => t.priority === state.priority) : tasks;
  return state.q ? filterTasks(byPriority, { q: state.q }) : byPriority;
}

export function visibleTaskColumns(state: ProjectSearch): TaskStatus[] {
  return taskColumns({ showDone: state.showDone, showCancelled: state.showCancelled });
}

export interface TaskBoardLane {
  id: string;
  title: string;
  specKey?: string;
  specStatus?: TaskLane["specStatus"];
  items: Task[];
}

/** Swimlanes by spec or assignee; one untitled lane holding everything when not grouped. */
export function taskLanes(tasks: Task[], by: "none" | "spec" | "assignee"): TaskBoardLane[] {
  if (by === "none") return [{ id: "all", title: "", items: tasks }];
  return groupTasksIntoLanes(tasks, by);
}

export function tasksByStatus(tasks: Task[]): Record<TaskStatus, Task[]> {
  return groupTasksByStatus(tasks);
}

/** True when no filter narrows the list (the "No tasks yet" empty state). */
export function hasNoFilters(state: ProjectSearch): boolean {
  return !state.spec && !state.epic && !state.assignee && !state.mine && !state.priority && !state.q;
}
