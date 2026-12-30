// Phone rows of the Tasks list (ALY-177.2: BR-02, AC-03, D-02). Below md the table gives way to
// one row per task: key, the full title (two-line clamp, never an ellipsis placeholder) and the status chip. Tapping
// the row opens the drawer; the ⋯ button and the context menu carry the same row actions as the table. The checkbox
// column exists only in bulk mode (the "Select" toggle of the list), so a phone row is not crushed by a tick box.
import type { ReactNode } from "react";

import { blockedReason } from "@/lib/projects/task-transitions";
import type { Task } from "@/types/projects.types";
import { RowMenu, StatusChip, type RowMenuEntry } from "@v2/ui";
import { FOCUS_RING } from "@v2/ui/focus";

import { SpecCancelledBadge } from "./SpecCancelledBadge";

export interface TasksPhoneListProps {
  tasks: readonly Task[];
  label: string;
  menuFor: (task: Task) => RowMenuEntry[];
  onOpen: (task: Task) => void;
  /** Bulk mode: a checkbox before each row. */
  selecting: boolean;
  selected: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
}

export function TasksPhoneList({ tasks, label, menuFor, onOpen, selecting, selected, onToggle }: TasksPhoneListProps): ReactNode {
  return (
    <ul aria-label={label} className="m-ay-0 flex list-none flex-col overflow-hidden rounded-ay-12 border border-ay-b bg-ay-p p-ay-0">
      {tasks.map((task) => (
        <li key={task.id} data-testid={`task-row-${task.key}`} className="flex items-start gap-ay-8 border-b border-ay-b px-ay-12 py-ay-8 last:border-b-0">
          {selecting ? (
            <input
              type="checkbox"
              aria-label={`Select ${task.key}`}
              checked={selected.has(task.id)}
              onChange={(e) => onToggle(task.id, e.target.checked)}
              className="mt-ay-12 shrink-0"
            />
          ) : null}
          <RowMenu label={`${task.key} actions`} items={menuFor(task)} className="min-w-ay-0 flex-1 items-start">
            <button
              type="button"
              onClick={() => onOpen(task)}
              className={`flex min-h-ay-52 w-full min-w-ay-0 flex-col items-start justify-center gap-ay-4 rounded-ay-8 text-left ${FOCUS_RING}`}
            >
              <span className="flex w-full min-w-ay-0 items-center gap-ay-8">
                <span className="shrink-0 font-mono text-ay-xs text-ay-m">{task.key}</span>
                <span className="ml-auto shrink-0">
                  <StatusChip entity="task" status={task.status} />
                </span>
              </span>
              <span className={`line-clamp-2 break-words text-ay-md text-ay-t${task.status === "cancelled" ? " text-ay-m line-through" : ""}`}>
                {task.title || task.key}
              </span>
              {task.blocked || task.spec?.status === "cancelled" ? (
                <span className="flex flex-wrap items-center gap-ay-6">
                  {task.blocked ? (
                    <span title={blockedReason(task)} className="rounded-ay-pill bg-ay-rs px-ay-6 text-ay-2xs font-bold text-ay-red">
                      blocked
                    </span>
                  ) : null}
                  {task.spec?.status === "cancelled" ? <SpecCancelledBadge specKey={task.spec.key} /> : null}
                </span>
              ) : null}
            </button>
          </RowMenu>
        </li>
      ))}
    </ul>
  );
}
