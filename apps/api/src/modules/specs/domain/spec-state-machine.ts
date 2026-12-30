import { SpecStatus, TaskStatus } from "@prisma/client";
import { domainError, invalidTransition } from "../../projects/shared/projects-errors.js";
import { describeOpenItems, OpenItem } from "./spec-anchor-parser.js";

/**
 * Spec actions, named exactly as the API routes (`POST /specs/:id/<action>`). These names are
 * used in `*_INVALID_TRANSITION.details.allowed_actions`, in activity metadata and in SSE payloads.
 */
export type SpecAction = "submit" | "back-to-draft" | "approve" | "remove-approval" | "cancel" | "reopen";

export const SPEC_ACTIONS: readonly SpecAction[] = [
  "submit",
  "back-to-draft",
  "approve",
  "remove-approval",
  "cancel",
  "reopen",
];

/** D-28: exactly one approval on the current version moves in_review → approved. Not configurable. */
export const MIN_APPROVALS = 1;

const ALLOWED_ACTIONS: Record<SpecStatus, readonly SpecAction[]> = {
  draft: ["submit", "cancel"],
  in_review: ["back-to-draft", "approve", "remove-approval", "cancel"],
  approved: ["remove-approval", "cancel"],
  in_progress: ["remove-approval", "cancel"],
  done: ["reopen"],
  cancelled: ["reopen"],
};

/** Manual actions allowed from a status (design §7.1). */
export function allowedSpecActions(status: SpecStatus): SpecAction[] {
  return [...ALLOWED_ACTIONS[status]];
}

export interface SpecTransitionGuards {
  /** submit: current content (after trim) must not be empty. */
  content?: string;
  /** submit: open items of the current version (Q anchors, [NEEDS CLARIFICATION]). */
  openItems?: readonly OpenItem[];
  /** approve: approvals on the current version once the caller's approval is counted. */
  approvalsOnCurrentAfter?: number;
  /** remove-approval: approvals left on the current version after removing the caller's. */
  remainingOnCurrent?: number;
}

export interface SpecTransitionOutcome {
  /** Resulting status; equal to `from` when the action does not change the status. */
  to: SpecStatus;
  changed: boolean;
}

/**
 * Validates a manual spec action and returns the resulting status. Throws
 * 409 SPEC_INVALID_TRANSITION (with allowed_actions), 422 SPEC_EMPTY_CONTENT or
 * 422 SPEC_HAS_OPEN_ITEMS. Coverage of ACs is never a guard (D-29).
 */
export function assertSpecTransition(
  spec: { key: string; status: SpecStatus },
  action: SpecAction,
  guards: SpecTransitionGuards = {},
): SpecTransitionOutcome {
  const from = spec.status;
  const allowed = allowedSpecActions(from);
  if (!allowed.includes(action)) throw invalidTransition("spec", spec.key, from, action, allowed);

  const result = (to: SpecStatus): SpecTransitionOutcome => ({ to, changed: to !== from });

  switch (action) {
    case "submit": {
      if ((guards.content ?? "").trim() === "") {
        throw domainError("SPEC_EMPTY_CONTENT", `spec ${spec.key} has no content; write it before submitting`, {});
      }
      const openItems = guards.openItems ?? [];
      if (openItems.length > 0) {
        throw domainError(
          "SPEC_HAS_OPEN_ITEMS",
          `spec ${spec.key} has open items: ${describeOpenItems(openItems)}`,
          { open_items: openItems },
        );
      }
      return result(SpecStatus.in_review);
    }
    case "back-to-draft":
      return result(SpecStatus.draft);
    case "approve":
      return result((guards.approvalsOnCurrentAfter ?? 0) >= MIN_APPROVALS ? SpecStatus.approved : from);
    case "remove-approval":
      return result(
        from === SpecStatus.approved && (guards.remainingOnCurrent ?? 0) < MIN_APPROVALS ? SpecStatus.in_review : from,
      );
    case "cancel":
      return result(SpecStatus.cancelled);
    case "reopen":
      return result(from === SpecStatus.done ? SpecStatus.in_progress : SpecStatus.draft);
  }
}

export interface SpecEditEffect {
  /** A new SpecVersion is created (title or content changed). */
  createsVersion: boolean;
  /** Status after the edit. */
  nextStatus: SpecStatus;
  /** in_progress amendment (D-27): the version is highlighted in history/activity. */
  highlight: boolean;
}

/** done/cancelled specs are read-only (any PATCH, including metadata): reopen first. */
export function assertSpecEditable(spec: { key: string; status: SpecStatus }): void {
  if (spec.status === SpecStatus.done || spec.status === SpecStatus.cancelled) {
    throw domainError("SPEC_READ_ONLY", `spec ${spec.key} is ${spec.status} and read-only; reopen it first`, {
      status: spec.status,
      allowed_actions: allowedSpecActions(spec.status),
    });
  }
}

/**
 * Effect of editing a spec in a given status (design §7.1 "Edição × status"):
 * - draft / in_review: new version, same status (old approvals stop counting: they are on an older version)
 * - approved: new version and back to in_review (approvals invalidated)
 * - in_progress: requires change_note (422 SPEC_CHANGE_NOTE_REQUIRED), new highlighted version,
 *   same status, no re-approval (D-27)
 * - done / cancelled: 409 SPEC_READ_ONLY
 */
export function resolveEditEffect(
  spec: { key: string; status: SpecStatus },
  edit: { contentOrTitleChanged: boolean; hasChangeNote: boolean },
): SpecEditEffect {
  assertSpecEditable(spec);
  if (!edit.contentOrTitleChanged) return { createsVersion: false, nextStatus: spec.status, highlight: false };
  switch (spec.status) {
    case SpecStatus.approved:
      return { createsVersion: true, nextStatus: SpecStatus.in_review, highlight: false };
    case SpecStatus.in_progress:
      if (!edit.hasChangeNote) {
        throw domainError(
          "SPEC_CHANGE_NOTE_REQUIRED",
          `spec ${spec.key} is in_progress: a change_note is required to amend its title or content`,
          {},
        );
      }
      return { createsVersion: true, nextStatus: SpecStatus.in_progress, highlight: true };
    default:
      return { createsVersion: true, nextStatus: spec.status, highlight: false };
  }
}

/**
 * Automatic spec status from its tasks (used by task transitions, phase F3):
 * - approved + any task in_progress/in_review/done → in_progress
 * - in_progress + ≥ 1 non-cancelled task and all non-cancelled tasks done → done
 * - done + any non-cancelled task not done → in_progress (reopen)
 * - otherwise unchanged
 */
export function resolveAutoStatusFromTasks(specStatus: SpecStatus, taskStatuses: readonly TaskStatus[]): SpecStatus {
  const active = taskStatuses.filter((s) => s !== TaskStatus.cancelled);
  const allDone = active.length > 0 && active.every((s) => s === TaskStatus.done);
  switch (specStatus) {
    case SpecStatus.approved: {
      const started = active.some(
        (s) => s === TaskStatus.in_progress || s === TaskStatus.in_review || s === TaskStatus.done,
      );
      if (!started) return specStatus;
      return allDone ? SpecStatus.done : SpecStatus.in_progress;
    }
    case SpecStatus.in_progress:
      return allDone ? SpecStatus.done : specStatus;
    case SpecStatus.done:
      return allDone || active.length === 0 ? specStatus : SpecStatus.in_progress;
    default:
      return specStatus;
  }
}

/** Tasks can be created while the spec is draft, in_review, approved or in_progress. */
export function canCreateTasks(status: SpecStatus): boolean {
  return (
    status === SpecStatus.draft ||
    status === SpecStatus.in_review ||
    status === SpecStatus.approved ||
    status === SpecStatus.in_progress
  );
}

/** Tasks can only be started while the spec is approved or in_progress. */
export function canStartTasks(status: SpecStatus): boolean {
  return status === SpecStatus.approved || status === SpecStatus.in_progress;
}
