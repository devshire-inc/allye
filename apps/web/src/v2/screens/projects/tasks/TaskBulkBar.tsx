// Bulk bar of the tasks list (ALY-72.7, TT-23..TT-26): Assign (Unassigned or a member), Priority and
// Change status limited to the transitions that apply to the selection, plus Clear selection. Presentational:
// the list runs the mutation and the partial-failure handling.
import { useState, type ReactNode } from "react";

import { PRIORITIES, PRIORITY_LABELS } from "@/lib/projects/constants";
import { TASK_ACTION_LABELS } from "@/lib/projects/labels";
import type { BulkUpdateTasksDto, ProjectPriority, TaskAction } from "@/types/projects.types";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@v2/ui";

import type { AssigneeMember } from "./AssigneeSelect";

export type BulkBody = Omit<BulkUpdateTasksDto, "task_ids">;

export interface TaskBulkBarProps {
  count: number;
  members: readonly AssigneeMember[];
  /** Transitions that apply to at least one selected task. */
  transitions: readonly TaskAction[];
  pending: boolean;
  onRun: (body: BulkBody, label: string) => void;
  onClear: () => void;
}

function BulkMenu({ label, disabled, title, children }: { label: string; disabled?: boolean; title?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="secondary" disabled={disabled} title={title}>
          {label} ▾
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex min-w-ay-listbox max-h-ay-listbox-max flex-col gap-ay-2 overflow-y-auto">
        {children(() => setOpen(false))}
      </PopoverContent>
    </Popover>
  );
}

export function TaskBulkBar({ count, members, transitions, pending, onRun, onClear }: TaskBulkBarProps) {
  return (
    <div role="toolbar" aria-label="Bulk actions" className="flex flex-wrap items-center gap-ay-8 border-b border-ay-b2 bg-ay-as px-ay-16 py-ay-10 text-ay-md">
      <span className="font-semibold">{count} selected</span>
      <BulkMenu label="Assign" disabled={pending}>
        {(close) => (
          <>
            <Button size="sm" variant="ghost" className="justify-start" onClick={() => { close(); onRun({ set: { assignee_id: null } }, "Unassigned"); }}>
              Unassigned
            </Button>
            {members.map((member) => (
              <Button
                key={member.id}
                size="sm"
                variant="ghost"
                className="justify-start"
                onClick={() => {
                  close();
                  onRun({ set: { assignee_id: member.id } }, `Assigned to ${member.name}`);
                }}
              >
                {member.name}
              </Button>
            ))}
          </>
        )}
      </BulkMenu>
      <BulkMenu label="Priority" disabled={pending}>
        {(close) =>
          PRIORITIES.map((priority: ProjectPriority) => (
            <Button
              key={priority}
              size="sm"
              variant="ghost"
              className="justify-start"
              onClick={() => {
                close();
                onRun({ set: { priority } }, `Priority ${PRIORITY_LABELS[priority]}`);
              }}
            >
              {PRIORITY_LABELS[priority]}
            </Button>
          ))
        }
      </BulkMenu>
      <BulkMenu
        label="Change status"
        disabled={pending || transitions.length === 0}
        title={transitions.length === 0 ? "No status change applies to the selected tasks" : undefined}
      >
        {(close) => (
          <>
            <span className="px-ay-10 py-ay-4 text-ay-2xs text-ay-m">Tasks where it doesn't apply are reported</span>
            {transitions.map((action) => (
              <Button
                key={action}
                size="sm"
                variant="ghost"
                className={action === "cancel" ? "justify-start text-ay-red" : "justify-start"}
                onClick={() => {
                  close();
                  onRun({ transition: action }, TASK_ACTION_LABELS[action]);
                }}
              >
                {TASK_ACTION_LABELS[action]}
              </Button>
            ))}
          </>
        )}
      </BulkMenu>
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onClear}>
        Clear selection
      </Button>
    </div>
  );
}
