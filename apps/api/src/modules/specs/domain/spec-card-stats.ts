import { TaskStatus } from "@prisma/client";
import { parseSpecAnchors } from "./spec-anchor-parser.js";

/**
 * API plan §6.3 `SpecCardStats` (spec cards of lists and boards):
 * - `ac_total` / `ac_covered`: non-deprecated AC anchors / those referenced by ≥ 1 non-cancelled task;
 * - `open_items`: unresolved `[Q-NN]` + `[NEEDS CLARIFICATION]` markers of the current content;
 * - `comments_open`: unresolved comments on the spec;
 * - `tasks_total` / `tasks_done`: non-cancelled tasks / done tasks;
 * - `has_content`: content is non-empty after trim (lets clients block invalid drops without the detail).
 */
export interface SpecCardStats {
  ac_total: number;
  ac_covered: number;
  open_items: number;
  comments_open: number;
  tasks_total: number;
  tasks_done: number;
  has_content: boolean;
}

export const EMPTY_SPEC_CARD_STATS: SpecCardStats = {
  ac_total: 0,
  ac_covered: 0,
  open_items: 0,
  comments_open: 0,
  tasks_total: 0,
  tasks_done: 0,
  has_content: false,
};

export interface SpecCardStatsInput {
  content: string;
  /** Non-deprecated AC anchors (e.g. `AC-01`). */
  acAnchors: readonly string[];
  tasks: ReadonlyArray<{ status: TaskStatus; refs: readonly string[] }>;
  commentsOpen: number;
}

/** Pure computation of one spec's card stats (inputs are loaded in batch by the repository). */
export function computeSpecCardStats(input: SpecCardStatsInput): SpecCardStats {
  const active = input.tasks.filter((t) => t.status !== TaskStatus.cancelled);
  const referenced = new Set(active.flatMap((t) => t.refs));
  const acs = new Set(input.acAnchors);
  return {
    ac_total: acs.size,
    ac_covered: [...acs].filter((ac) => referenced.has(ac)).length,
    open_items: parseSpecAnchors(input.content).openItems.length,
    comments_open: input.commentsOpen,
    tasks_total: active.length,
    tasks_done: active.filter((t) => t.status === TaskStatus.done).length,
    has_content: (input.content ?? "").trim().length > 0,
  };
}
