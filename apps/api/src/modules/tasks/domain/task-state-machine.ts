import { SpecStatus, TaskStatus } from "@prisma/client";
import { domainError, invalidTransition } from "../../projects/shared/projects-errors.js";
import { canStartTasks } from "../../specs/domain/spec-state-machine.js";

/**
 * Task actions, named exactly as the API routes (`POST /tasks/:id/<action>`). These names are
 * used in `TASK_INVALID_TRANSITION.details.allowed_actions`, activity metadata and SSE payloads.
 */
export type TaskAction = "start" | "stop" | "submit" | "request-changes" | "complete" | "cancel" | "reopen";

export const TASK_ACTIONS: readonly TaskAction[] = [
  "start",
  "stop",
  "submit",
  "request-changes",
  "complete",
  "cancel",
  "reopen",
];

/**
 * Design §7.2: todo → in_progress → in_review → done (+ cancelled). There is no
 * in_progress → done shortcut (D-19); reopen goes done → in_progress and cancelled → todo (D-18).
 */
const ALLOWED_ACTIONS: Record<TaskStatus, readonly TaskAction[]> = {
  todo: ["start", "cancel"],
  in_progress: ["stop", "submit", "cancel"],
  in_review: ["request-changes", "complete", "cancel"],
  done: ["reopen"],
  cancelled: ["reopen"],
};

const TARGET: Record<Exclude<TaskAction, "reopen">, TaskStatus> = {
  start: TaskStatus.in_progress,
  stop: TaskStatus.todo,
  submit: TaskStatus.in_review,
  "request-changes": TaskStatus.in_progress,
  complete: TaskStatus.done,
  cancel: TaskStatus.cancelled,
};

/** Dependencies in these statuses are resolved (a cancelled dependency does not block, D-18). */
export const RESOLVED_TASK_STATUSES: readonly TaskStatus[] = [TaskStatus.done, TaskStatus.cancelled];

export function allowedTaskActions(status: TaskStatus): TaskAction[] {
  return [...ALLOWED_ACTIONS[status]];
}

export interface TaskDependencyRef {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
}

/** Dependencies that still block (status ∉ {done, cancelled}). */
export function blockersOf<T extends { status: TaskStatus }>(dependencies: readonly T[]): T[] {
  return dependencies.filter((d) => !RESOLVED_TASK_STATUSES.includes(d.status));
}

/** `blocked = exists(depends_on.status ∉ {done, cancelled})` (design §7.2). */
export function isBlocked(dependencyStatuses: readonly TaskStatus[]): boolean {
  return dependencyStatuses.some((s) => !RESOLVED_TASK_STATUSES.includes(s));
}

export interface TaskTransitionGuards {
  /** Status of the task's spec (start: approved|in_progress; reopen: not cancelled). */
  spec?: { key: string; status: SpecStatus };
  /** start: the task's dependencies (only the unresolved ones block). */
  dependencies?: readonly TaskDependencyRef[];
}

export interface TaskTransitionOutcome {
  to: TaskStatus;
}

/**
 * Validates a task action and returns the resulting status. Throws:
 * - 409 TASK_INVALID_TRANSITION (with allowed_actions) when the action is not allowed from the status
 * - 422 TASK_SPEC_NOT_STARTABLE when starting while the spec is not approved/in_progress
 * - 422 TASK_BLOCKED (details.blocked_by: TaskRef[]) when a dependency is not done/cancelled
 * - 409 SPEC_READ_ONLY when reopening a task of a cancelled spec (reopen the spec first)
 * Coverage of ACs is never a guard (D-29).
 */
export function assertTaskTransition(
  task: { key: string; status: TaskStatus },
  action: TaskAction,
  guards: TaskTransitionGuards = {},
): TaskTransitionOutcome {
  const from = task.status;
  const allowed = allowedTaskActions(from);
  if (!allowed.includes(action)) throw invalidTransition("task", task.key, from, action, allowed);

  if (action === "start") {
    const spec = guards.spec;
    if (!spec || !canStartTasks(spec.status)) {
      const label = spec ? `spec ${spec.key} is ${spec.status}` : "its spec is unknown";
      throw domainError(
        "TASK_SPEC_NOT_STARTABLE",
        `cannot start task ${task.key}: ${label}; it must be approved or in_progress`,
        { spec_key: spec?.key ?? null, spec_status: spec?.status ?? null },
      );
    }
    const blockers = blockersOf(guards.dependencies ?? []);
    if (blockers.length > 0) {
      throw domainError(
        "TASK_BLOCKED",
        `task ${task.key} blocked by ${blockers.map((b) => `${b.key} (${b.status})`).join(", ")}`,
        { blocked_by: blockers.map((b) => ({ id: b.id, key: b.key, title: b.title, status: b.status })) },
      );
    }
    return { to: TARGET.start };
  }

  if (action === "reopen") {
    if (guards.spec?.status === SpecStatus.cancelled) {
      throw domainError(
        "SPEC_READ_ONLY",
        `cannot reopen task ${task.key}: spec ${guards.spec.key} is cancelled; reopen the spec first`,
        { status: SpecStatus.cancelled, allowed_actions: ["reopen"] },
      );
    }
    return { to: from === TaskStatus.done ? TaskStatus.in_progress : TaskStatus.todo };
  }

  return { to: TARGET[action] };
}

/** Fields of `PATCH /tasks/:id` still editable on a done/cancelled task (D-20). */
export const READ_ONLY_TASK_EDITABLE_FIELDS = ["branch_name", "pr_url"] as const;

/**
 * D-20: done and cancelled tasks are read-only except branch_name and pr_url.
 * Throws 409 TASK_READ_ONLY (details.allowed_fields) when other fields are sent.
 */
export function assertTaskEditable(task: { key: string; status: TaskStatus }, fields: readonly string[]): void {
  if (task.status !== TaskStatus.done && task.status !== TaskStatus.cancelled) return;
  const allowed: readonly string[] = READ_ONLY_TASK_EDITABLE_FIELDS;
  const rejected = fields.filter((f) => !allowed.includes(f));
  if (rejected.length === 0) return;
  throw domainError(
    "TASK_READ_ONLY",
    `task ${task.key} is ${task.status}: only branch_name and pr_url can change (reopen it to edit ${rejected.join(", ")})`,
    { status: task.status, allowed_fields: [...READ_ONLY_TASK_EDITABLE_FIELDS], rejected_fields: rejected },
  );
}
