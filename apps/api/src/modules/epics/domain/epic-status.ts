import { EpicStatus, SpecStatus } from "@prisma/client";

/** Epic actions exposed by the API (status itself is calculated, except "cancelled"). */
export type EpicAction = "cancel" | "reopen";

export interface EpicProgress {
  done: number;
  /** Specs that are not cancelled. */
  total: number;
  percent: number;
}

/**
 * Calculated epic status from its specs (design §7.3), ignoring the manual "cancelled":
 * - no specs, or none in_progress/done → planned
 * - every spec done or cancelled with at least one done → done
 * - otherwise, at least one in_progress or done → in_progress
 */
export function deriveEpicStatus(specStatuses: readonly SpecStatus[]): EpicStatus {
  const started = specStatuses.some((s) => s === SpecStatus.in_progress || s === SpecStatus.done);
  if (!started) return EpicStatus.planned;
  const allConcluded = specStatuses.every((s) => s === SpecStatus.done || s === SpecStatus.cancelled);
  const anyDone = specStatuses.some((s) => s === SpecStatus.done);
  if (allConcluded && anyDone) return EpicStatus.done;
  return EpicStatus.in_progress;
}

/** "cancelled" is sticky: only an explicit reopen leaves it. */
export function computeEpicStatus(current: EpicStatus, specStatuses: readonly SpecStatus[]): EpicStatus {
  if (current === EpicStatus.cancelled) return EpicStatus.cancelled;
  return deriveEpicStatus(specStatuses);
}

/** Progress = done specs / non-cancelled specs. */
export function computeEpicProgress(specStatuses: readonly SpecStatus[]): EpicProgress {
  const total = specStatuses.filter((s) => s !== SpecStatus.cancelled).length;
  const done = specStatuses.filter((s) => s === SpecStatus.done).length;
  return { done, total, percent: total > 0 ? Math.round((done * 100) / total) : 0 };
}

/** Manual actions allowed from a status (cancel from planned/in_progress; reopen from cancelled). */
export function allowedEpicActions(status: EpicStatus): EpicAction[] {
  switch (status) {
    case EpicStatus.planned:
    case EpicStatus.in_progress:
      return ["cancel"];
    case EpicStatus.cancelled:
      return ["reopen"];
    default:
      return [];
  }
}
