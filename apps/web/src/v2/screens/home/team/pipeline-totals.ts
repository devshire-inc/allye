import type { LaneId, LaneView } from "../lane-views";

/** One group of the lede and the brackets: a total and the per-lane parts, as head-style strings (`N` or `N+`). */
export interface PipelineGroup {
  total: string;
  parts: Record<string, string>;
}

export interface PipelineTotals {
  /** Discovery + Blueprint + Review (before approval); null while a lane is pending or failed. */
  notConcluded: PipelineGroup | null;
  /** Queue + Building + Shipped (approved to done); null while a lane is pending or failed. */
  moving: PipelineGroup | null;
}

const NOT_CONCLUDED: readonly LaneId[] = ["discovery", "blueprint", "review"];
const MOVING: readonly LaneId[] = ["queue", "building", "shipped"];

const text = (view: LaneView) => `${view.count}${view.approximate ? "+" : ""}`;

function group(views: readonly LaneView[], ids: readonly LaneId[]): PipelineGroup | null {
  const picked = ids.map((id) => views.find((view) => view.id === id));
  if (picked.some((view) => !view || view.status !== "success")) return null;
  const lanes = picked as LaneView[];
  const sum = lanes.reduce((acc, view) => acc + view.count, 0);
  const approximate = lanes.some((view) => view.approximate);
  return {
    total: `${sum}${approximate ? "+" : ""}`,
    parts: Object.fromEntries(lanes.map((view) => [view.id, text(view)])),
  };
}

/** Sums of the lane counts for the lede and the brackets (BR-10): never a number for a lane that did not load. */
export function pipelineTotals(views: readonly LaneView[]): PipelineTotals {
  return { notConcluded: group(views, NOT_CONCLUDED), moving: group(views, MOVING) };
}

/** Specs per week as the lede shows it: one decimal at most (27.5), `N+` when projects beyond the page were not read. */
export function formatVelocity(perWeek: number, approximate: boolean): string {
  return `${Number(perWeek.toFixed(1))}${approximate ? "+" : ""}`;
}
