import type { TaskDetail as TaskDetailModel } from "@/types/projects.types";

// Panels of the task page's floating sidebar card and its dock (ALY-164.3; D-03): Deps (depends on plus
// blocks) and Activity (the combined comments and activity panel). Refs, Files, Verify, Notes, Branch / PR
// and Attachments stay in the document. The drawer and phone layouts keep every section inline.

export const TASK_PANEL_IDS = ["deps", "activity"] as const;

export type TaskPanelId = (typeof TASK_PANEL_IDS)[number];

export const DEFAULT_TASK_PANEL: TaskPanelId = "deps";

export const TASK_PANEL_LABEL: Record<TaskPanelId, string> = {
  deps: "Deps",
  activity: "Activity",
};

export const TASK_PANEL_TITLE: Record<TaskPanelId, string> = {
  deps: "DEPENDENCIES",
  activity: "ACTIVITY",
};

/** Dock counts from data the page already has: depends on plus blocks. */
export function taskPanelCounts(task: Pick<TaskDetailModel, "depends_on" | "blocks">): { deps: number } {
  return { deps: (task.depends_on?.length ?? 0) + (task.blocks?.length ?? 0) };
}
