// Node of the task graph (ALY-72.8, TG-03/TG-04; P-Tasks `.gnode`): status bar on the left, key, status, title,
// assignee; red border when blocked. One button: click or Enter opens the task (the caller sets ?task=).
import { cva } from "class-variance-authority";

import { TASK_STATUS_CONFIG } from "@/lib/projects/constants";
import type { TaskGraphNode, TaskStatus } from "@/types/projects.types";
import { Avatar, StatusChip } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

const bar = cva("absolute inset-y-ay-0 left-ay-0 w-ay-4", {
  variants: {
    status: {
      todo: "bg-ay-m",
      in_progress: "bg-ay-blue",
      in_review: "bg-ay-cyan",
      done: "bg-ay-g",
      cancelled: "bg-ay-m",
    } satisfies Record<TaskStatus, string>,
  },
});

const card = cva(
  [
    "relative flex size-full flex-col justify-center gap-ay-4 overflow-hidden rounded-ay-8 border bg-ay-r py-ay-0 pl-ay-14 pr-ay-10 text-left text-ay-t",
    "transition-colors duration-ay-pop hover:border-ay-a motion-reduce:transition-none",
    FOCUS_RING,
  ],
  { variants: { blocked: { true: "border-ay-red", false: "border-ay-b2" } }, defaultVariants: { blocked: false } },
);

export interface TaskGraphCardProps {
  task: TaskGraphNode;
  /** Display name of the assignee, when the member list knows them. */
  assigneeName?: string;
  onOpen: (key: string) => void;
}

export function TaskGraphCard({ task, assigneeName, onOpen }: TaskGraphCardProps) {
  const status = TASK_STATUS_CONFIG[task.status]?.label ?? task.status;
  const label = `${task.key} ${task.title}, ${status}${task.blocked ? ", blocked" : ""}${assigneeName ? `, ${assigneeName}` : ""}`;
  return (
    <button type="button" aria-label={label} onClick={() => onOpen(task.key)} className={card({ blocked: task.blocked })}>
      <span aria-hidden className={bar({ status: task.status })} />
      <span className="flex items-center gap-ay-6">
        <span className="font-mono text-ay-2xs text-ay-m">{task.key}</span>
        {task.blocked ? <span className="text-ay-2xs font-bold text-ay-red">blocked</span> : null}
        <span className="flex-1" />
        <StatusChip entity="task" status={task.status} appearance="text" />
      </span>
      <span className="flex items-center gap-ay-6">
        <span className={cn("min-w-ay-0 flex-1 truncate text-ay-sm", task.status === "cancelled" && "line-through")}>{task.title}</span>
        {task.assignee_id ? <Avatar name={assigneeName ?? ""} size="sm" /> : null}
      </span>
    </button>
  );
}
