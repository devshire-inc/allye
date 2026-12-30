// Tasks board (ALY-72.7: AC-06, BR-03, BR-05, D-03). The Board
// pattern with fixed status columns; where a card may go comes only from `lib/projects/task-transitions`
// (resolveTaskDrop, taskDropBlockedReason, invalidDropMessage). Todo -> In review chains Start then Submit and
// stops at the first failure. `useTaskTransition` owns the optimistic patch, the rollback, the error toast
// (TASK_BLOCKED with its blocking-task links, one toast) and the invalidation; a rejected move rejects `onMove`,
// so the Board returns the card.
import { useCallback, useMemo, useState } from "react";

import { useTaskTransition } from "@/hooks/use-tasks";
import { TASK_STATUS_CONFIG } from "@/lib/projects/constants";
import { specPath } from "@/lib/projects/routes";
import { invalidDropMessage, resolveTaskDrop, taskActionTarget, taskDropBlockedReason } from "@/lib/projects/task-transitions";
import type { Task, TaskAction, TaskStatus } from "@/types/projects.types";
import { Board, type BoardCanDrop, type BoardColumn, type BoardMove } from "@v2/patterns";
import { statusTone, toast } from "@v2/ui";

import { LaneHeader } from "../shared/LaneHeader";
import type { AssigneeMember } from "./AssigneeSelect";
import { SpecCancelledBadge } from "./SpecCancelledBadge";
import { TaskCardBody } from "./TaskCardBody";
import { taskLanes, tasksByStatus, type TaskBoardLane } from "./tasks-model";

export interface TasksBoardProps {
  tasks: Task[];
  projectKey: string;
  /** Visible columns in fixed order (Done / Cancelled follow the toggles). */
  columns: readonly TaskStatus[];
  /** Swimlanes by spec or assignee (desktop only: the tab passes "none" on phones). */
  group: "none" | "spec" | "assignee";
  members: readonly AssigneeMember[];
  /** `project.task.update` and an active project: cards drag only with it (v1 `draggable`). */
  canUpdate: boolean;
  onOpen: (task: Task) => void;
  onAction: (task: Task, action: TaskAction) => void;
  onAssign: (task: Task, memberId: string | undefined) => void;
}

const label = (status: TaskStatus) => TASK_STATUS_CONFIG[status]?.label ?? status;

export function TasksBoard({ tasks, projectKey, columns, group, members, canUpdate, onOpen, onAction, onAssign }: TasksBoardProps) {
  const transition = useTaskTransition();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const canDrop = useCallback<BoardCanDrop<Task>>(
    (card, column) => {
      const to = column.id as TaskStatus;
      if (!canUpdate) return invalidDropMessage(card, to);
      if (resolveTaskDrop(card, to)) return true;
      return taskDropBlockedReason(card, to) ?? invalidDropMessage(card, to);
    },
    [canUpdate],
  );

  const canDrag = useCallback((card: Task) => canUpdate && card.status !== "cancelled", [canUpdate]);

  const onMove = useCallback(
    async (move: BoardMove) => {
      const task = byId.get(move.id);
      const to = move.toColumn as TaskStatus;
      if (!task || to === task.status) return;
      const actions = resolveTaskDrop(task, to);
      if (!actions) {
        const reason = taskDropBlockedReason(task, to) ?? invalidDropMessage(task, to);
        toast.info(`${task.key} stays in ${label(task.status)}`, { description: reason });
        throw new Error(reason);
      }
      let from = task.status;
      for (const action of actions) {
        // The hook notifies a failure (one toast); rethrowing returns the card and stops the chain.
        await transition.mutateAsync({ idOrKey: task.key, action, from, projectKey, specKey: task.spec.key });
        from = taskActionTarget(from, action) ?? from;
      }
    },
    [byId, projectKey, transition],
  );

  const columnsFor = (items: Task[]): BoardColumn<Task>[] => {
    const grouped = tasksByStatus(items);
    return columns.map((status) => ({ id: status, title: label(status), tone: statusTone.task[status], cards: grouped[status] ?? [] }));
  };

  const view = (lane: TaskBoardLane, name: string) => (
    <Board<Task>
      aria-label={name}
      columns={columnsFor(lane.items)}
      renderCard={(card) => (
        <TaskCardBody task={card} projectKey={projectKey} canUpdate={canUpdate} members={members} onOpen={onOpen} onAction={onAction} onAssign={onAssign} />
      )}
      onMove={onMove}
      canDrop={canDrop}
      canDrag={canDrag}
      cardNoun="Task"
      describeCard={(card) => `${card.key} · ${card.title}`}
      onOpen={onOpen}
      cardBorder={(card) => (card.blocked ? "danger" : "default")}
      emptyLabel="Drop tasks here"
      mobileEmptyLabel="No tasks in this column"
      cardMenuLabel={(card) => `${card.key} move`}
      movedAnnouncement={(card, column) => `${card.key} moved to ${column.title}`}
    />
  );

  const lanes = taskLanes(tasks, group);
  if (lanes.length === 1 && lanes[0].id === "all") {
    return <div className="min-h-ay-0 flex-1 px-ay-16 pb-ay-16 md:px-ay-24">{view(lanes[0], "Tasks board")}</div>;
  }
  return (
    <div className="flex min-h-ay-0 flex-1 flex-col gap-ay-24 overflow-auto px-ay-24 pb-ay-24">
      {lanes.map((lane) => {
        const isCollapsed = collapsed.has(lane.id);
        return (
          <section key={lane.id} aria-label={lane.title} className="flex flex-col gap-ay-8">
            <LaneHeader
              title={lane.title}
              count={lane.items.length}
              collapsed={isCollapsed}
              muted={lane.id === "none"}
              href={lane.specKey ? specPath(projectKey, lane.specKey) : undefined}
              status={lane.specStatus === "cancelled" && lane.specKey ? <SpecCancelledBadge specKey={lane.specKey} /> : null}
              onToggle={() =>
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(lane.id)) next.delete(lane.id);
                  else next.add(lane.id);
                  return next;
                })
              }
            />
            {isCollapsed ? null : view(lane, lane.title)}
          </section>
        );
      })}
    </div>
  );
}
