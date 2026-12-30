// Menu entries of a task (ALY-72.7, TT-12, TT-22): Open, View spec (card) or Open in full page and Copy link
// (list row), then exactly the `resolveTaskActions` of the task, disabled ones with their reason.
import { PixelIcon } from "@v2/assets";
import type { RowMenuEntry } from "@v2/ui";

import { TASK_ACTION_LABELS } from "@/lib/projects/labels";
import { resolveTaskActions } from "@/lib/projects/task-transitions";
import type { Task, TaskAction } from "@/types/projects.types";

import { ICON_SM } from "../group/icon-sizes";

const ACTION_ICON: Record<TaskAction, string> = {
  start: "play",
  stop: "pause",
  submit: "send",
  "request-changes": "undo",
  complete: "check",
  cancel: "ban",
  reopen: "refresh",
};

export interface TaskMenuOptions {
  canUpdate: boolean;
  /** Entries before the state actions (Open, View spec, Copy link...). */
  lead: RowMenuEntry[];
  onAction: (task: Task, action: TaskAction) => void;
}

export function taskMenuEntries(task: Task, { canUpdate, lead, onAction }: TaskMenuOptions): RowMenuEntry[] {
  const entries: RowMenuEntry[] = [...lead];
  const actions = resolveTaskActions(task, { canUpdate });
  if (actions.length > 0) entries.push({ type: "separator" });
  for (const action of actions) {
    entries.push({
      id: action.id,
      label: TASK_ACTION_LABELS[action.id],
      icon: <PixelIcon name={ACTION_ICON[action.id] as never} size={ICON_SM} />,
      danger: action.id === "cancel",
      disabled: action.disabled,
      disabledReason: action.reason,
      onSelect: () => onAction(task, action.id),
    });
  }
  return entries;
}
