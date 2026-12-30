// Body of a task card on the board (ALY-72.7, P-Tasks / PM-Tasks card, TT-11..TT-13): key, blocked pill
// (reason as title), spec-cancelled badge, priority glyph and the card menu; title; spec link and up to
// three refs plus the count; assignee. The Board draws the frame and opens the card on click (`onOpen`).
import { Link, useNavigate } from "react-router-dom";

import { blockedReason, taskEditableFields } from "@/lib/projects/task-transitions";
import { specPath } from "@/lib/projects/routes";
import type { Task, TaskAction } from "@/types/projects.types";
import { RowMenu } from "@v2/ui";
import { PixelIcon } from "@v2/assets";

import { ICON_SM } from "../group/icon-sizes";
import { PriorityGlyph } from "../specs/spec-chips";
import { AssigneeSelect, type AssigneeMember } from "./AssigneeSelect";
import { SpecCancelledBadge } from "./SpecCancelledBadge";
import { taskMenuEntries } from "./task-menu";

const MAX_REFS = 3;

export interface TaskCardBodyProps {
  task: Task;
  projectKey: string;
  canUpdate: boolean;
  members: readonly AssigneeMember[];
  onOpen: (task: Task) => void;
  onAction: (task: Task, action: TaskAction) => void;
  onAssign: (task: Task, memberId: string | undefined) => void;
}

export function TaskCardBody({ task, projectKey, canUpdate, members, onOpen, onAction, onAssign }: TaskCardBodyProps) {
  const navigate = useNavigate();
  const specCancelled = task.spec?.status === "cancelled";
  const canAssign = canUpdate && taskEditableFields(task.status).includes("assignee_id");
  const reason = task.blocked ? blockedReason(task) : undefined;
  const items = taskMenuEntries(task, {
    canUpdate,
    onAction,
    lead: [
      { id: "open", label: "Open", icon: <PixelIcon name="arrowupright" size={ICON_SM} />, onSelect: () => onOpen(task) },
      { id: "view-spec", label: `View spec ${task.spec.key}`, onSelect: () => navigate(specPath(projectKey, task.spec.key)) },
    ],
  });
  return (
    <div className="flex flex-col gap-ay-8">
      <div className="flex items-center gap-ay-6">
        <span className="font-mono text-ay-xs text-ay-m">{task.key}</span>
        {task.blocked ? (
          <span title={reason} className="rounded-ay-pill bg-ay-rs px-ay-6 text-ay-2xs font-bold text-ay-red">
            blocked
          </span>
        ) : null}
        {specCancelled ? <SpecCancelledBadge specKey={task.spec.key} /> : null}
        <span className="flex-1" />
        <PriorityGlyph priority={task.priority} withLabel />
        <RowMenu items={items} label={`Actions for ${task.key}`} />
      </div>
      <span className={`text-ay-md font-medium text-ay-t${task.status === "cancelled" ? " line-through" : ""}`}>{task.title}</span>
      <div className="flex flex-wrap items-center gap-ay-4">
        <Link
          to={specPath(projectKey, task.spec.key)}
          className="rounded-ay-4 border border-ay-b bg-ay-p px-ay-6 font-mono text-ay-2xs text-ay-blue"
        >
          {task.spec.key}
        </Link>
        {task.refs.slice(0, MAX_REFS).map((ref) => (
          <Link
            key={ref}
            to={specPath(projectKey, task.spec.key, ref)}
            className="rounded-ay-4 border border-ay-b bg-ay-p px-ay-6 font-mono text-ay-2xs text-ay-t2"
          >
            {ref}
          </Link>
        ))}
        {task.refs.length > MAX_REFS ? (
          <span className="font-mono text-ay-2xs text-ay-m">+{task.refs.length - MAX_REFS}</span>
        ) : null}
      </div>
      <AssigneeSelect
        taskKey={task.key}
        assignee={task.assignee ? { id: task.assignee.id, name: task.assignee.name } : null}
        members={members}
        editable={canAssign}
        onChange={(memberId) => onAssign(task, memberId)}
      />
    </div>
  );
}
