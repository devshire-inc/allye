import { SpecStatus, TaskStatus, WorkPriority } from "@prisma/client";
import { SpecWarnings, UserRef } from "../specs/specs.mappers.js";
import { blockersOf, TaskAction } from "./domain/task-state-machine.js";
import { TaskDetailRecord, TaskListRecord } from "./infrastructure/tasks.repository.js";
import { TeamLabel, toTeamLabel } from "../projects/projects.mappers.js";

/** API plan §6.4 `TaskRef`. */
export interface TaskRef {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
}

/** API plan §6.4 `Task`. */
export interface TaskResponse {
  id: string;
  key: string;
  project_id: string;
  /** Team of the task's project (ALY-15 BR-05). */
  team: TeamLabel;
  spec: { id: string; key: string; title: string; status: SpecStatus };
  title: string;
  status: TaskStatus;
  priority: WorkPriority;
  assignee: UserRef | null;
  refs: string[];
  files: string[];
  verify: string | null;
  notes: string | null;
  position: number;
  branch_name: string | null;
  pr_url: string | null;
  blocked: boolean;
  blocked_by: { key: string; status: TaskStatus }[];
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** `refs_detail` item: `text` is null when the anchor does not exist (it then counts as deprecated). */
export interface TaskRefDetail {
  anchor: string;
  text: string | null;
  deprecated: boolean;
}

/** API plan §6.4 `TaskDetail`. */
export interface TaskDetailResponse extends TaskResponse {
  depends_on: TaskRef[];
  blocks: TaskRef[];
  refs_detail: TaskRefDetail[];
}

export interface TaskStatusChange {
  key: string;
  from: string;
  to: string;
}

/** API plan §6.4 `TaskTransitionResult`. */
export interface TaskTransitionResponse {
  task: TaskDetailResponse;
  transition: { action: TaskAction; from: TaskStatus; to: TaskStatus };
  spec_transition?: TaskStatusChange;
  epic_transition?: TaskStatusChange;
  warnings: SpecWarnings;
  /**
   * `complete` and `cancel` only: dependents that became READY because this task resolved
   * (todo, all dependencies done/cancelled, spec approved|in_progress). Empty when none.
   */
  unblocked?: UnblockedTaskRef[];
}

export interface UnblockedTaskRef {
  id: string;
  key: string;
  title: string;
}

const byKey = <T extends { key: string }>(list: T[]) => list.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));

export function toTaskRef(task: { id: string; key: string; title: string; status: TaskStatus }): TaskRef {
  return { id: task.id, key: task.key, title: task.title, status: task.status };
}

export function toTaskResponse(task: TaskListRecord): TaskResponse {
  const blockers = byKey(blockersOf(task.depends_on.map((d) => d.depends_on)));
  return {
    id: task.id,
    key: task.key,
    project_id: task.project_id,
    team: toTeamLabel(task.project.team),
    spec: { id: task.spec.id, key: task.spec.key, title: task.spec.title, status: task.spec.status },
    title: task.title,
    status: task.status,
    priority: task.priority,
    assignee: task.assignee ? { id: task.assignee.id, name: task.assignee.name } : null,
    refs: task.refs,
    files: task.files,
    verify: task.verify,
    notes: task.notes,
    position: task.position,
    branch_name: task.branch_name,
    pr_url: task.pr_url,
    blocked: blockers.length > 0,
    blocked_by: blockers.map((b) => ({ key: b.key, status: b.status })),
    started_at: task.started_at,
    completed_at: task.completed_at,
    created_at: task.created_at,
    updated_at: task.updated_at,
  };
}

export function toTaskDetailResponse(
  task: TaskDetailRecord,
  anchors: ReadonlyArray<{ anchor: string; text: string; deprecated: boolean }>,
): TaskDetailResponse {
  const byAnchor = new Map(anchors.map((a) => [a.anchor, a]));
  return {
    ...toTaskResponse(task),
    depends_on: byKey(task.depends_on.map((d) => toTaskRef(d.depends_on))),
    blocks: byKey(task.blocks.map((b) => toTaskRef(b.task))),
    refs_detail: task.refs.map((ref) => {
      const anchor = byAnchor.get(ref);
      return anchor
        ? { anchor: ref, text: anchor.text, deprecated: anchor.deprecated }
        : { anchor: ref, text: null, deprecated: true };
    }),
  };
}
