import type { LaneSpec } from "../lanes/lane-model";
import { openTaskCount } from "./format";

export interface DraftGroup {
  /** Group id: the epic id, or `none`. */
  id: string;
  epic: { key: string; title: string } | null;
  specs: LaneSpec[];
  /** Drafts with no non-cancelled task (`task_stats.total - cancelled = 0`). */
  zeroTasks: number;
}

/**
 * Blueprint groups (BR-03): the loaded drafts grouped by `spec.epic`, in first-seen order (the lane is sorted
 * newest first), the "No epic" group always last. Pure; never mutates the input.
 */
export function groupDrafts(specs: readonly LaneSpec[]): DraftGroup[] {
  const groups = new Map<string, DraftGroup>();
  for (const spec of specs) {
    const id = spec.epic?.id ?? "none";
    let group = groups.get(id);
    if (!group) {
      group = { id, epic: spec.epic ? { key: spec.epic.key, title: spec.epic.title } : null, specs: [], zeroTasks: 0 };
      groups.set(id, group);
    }
    group.specs.push(spec);
    if (openTaskCount(spec.task_stats) === 0) group.zeroTasks += 1;
  }
  const all = [...groups.values()];
  return [...all.filter((g) => g.epic), ...all.filter((g) => !g.epic)];
}
