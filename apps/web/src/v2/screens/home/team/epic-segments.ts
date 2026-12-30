import type { LaneEpic, LaneSpec } from "../lanes/lane-model";
import type { LaneQuery } from "../lanes/lane-types";

/** Spec statuses of the ribbon bar, in board order (`ORDER` in dkit.py): done, then the lanes left to right reversed. */
export const SEGMENT_ORDER = ["done", "in_progress", "approved", "in_review", "draft"] as const;
export type SegmentStatus = (typeof SEGMENT_ORDER)[number];

/** The loaded lane lists the ribbon reads (everything but Shipped: the done segment comes from the epic's `progress`). */
export interface SegmentLists {
  draft: LaneQuery<LaneSpec>;
  in_review: LaneQuery<LaneSpec>;
  approved: LaneQuery<LaneSpec>;
  in_progress: LaneQuery<LaneSpec>;
}

export interface EpicSegments {
  counts: Record<SegmentStatus, number>;
  /** "1 in progress · 1 approved" (zero statuses left out; empty when nothing of the epic is loaded). */
  line: string;
  /** A contributing lane has more rows than the loaded page, or did not load: the bar is a lower bound (BR-09). */
  partial: boolean;
}

const LABEL: Record<Exclude<SegmentStatus, "done">, string> = {
  in_progress: "in progress",
  approved: "approved",
  in_review: "in review",
  draft: "draft",
};

/**
 * Segments and derived line of one epic in flight (BR-09): the specs of the loaded lane pages grouped by
 * `spec.epic.id`; `done` is the epic's own `progress.done` (the Shipped page holds only the last 7 days). Pure.
 */
export function epicSegments(epic: Pick<LaneEpic, "id" | "progress">, lists: SegmentLists): EpicSegments {
  const mine = (lane: LaneQuery<LaneSpec>) => lane.rows.filter((spec) => spec.epic?.id === epic.id).length;
  const counts: Record<SegmentStatus, number> = {
    done: epic.progress?.done ?? 0,
    in_progress: mine(lists.in_progress),
    approved: mine(lists.approved),
    in_review: mine(lists.in_review),
    draft: mine(lists.draft),
  };
  const line = (Object.keys(LABEL) as (keyof typeof LABEL)[])
    .filter((status) => counts[status] > 0)
    .map((status) => `${counts[status]} ${LABEL[status]}`)
    .join(" · ");
  const partial = Object.values(lists).some((lane) => lane.status !== "success" || lane.truncated || lane.approximate);
  return { counts, line, partial };
}
