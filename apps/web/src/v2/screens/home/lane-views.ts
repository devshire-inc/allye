import type { GlyphName } from "@v2/assets";

import type { Epic } from "@/types/projects.types";

import { sortQueue } from "./lanes/lane-model";
import type { LaneQuery, LaneStatus } from "./lanes/lane-types";
import type { MeLanes } from "./lanes/use-me-lanes";
import type { TeamLanes } from "./lanes/use-team-lanes";

/** The six pipeline lanes in board order (D2 `LANES`, BR-06). */
export const LANE_IDS = ["discovery", "blueprint", "review", "queue", "building", "shipped"] as const;
export type LaneId = (typeof LANE_IDS)[number];

interface LaneMeta {
  label: string;
  icon: GlyphName;
  /** Token text color of the lane label and icon (D2 `LANES` tone). */
  tone: string;
  teamSub: string;
  meSub: string;
}

/** Artifact `LANES` + `lane_head(me=True)` copy; the colors are `ay` text tokens. */
export const LANE_META: Record<LaneId, LaneMeta> = {
  discovery: { label: "DISCOVERY", icon: "flask", tone: "text-ay-m", teamSub: "epics with 0 specs", meSub: "epics you created, 0 specs" },
  blueprint: { label: "BLUEPRINT", icon: "edit", tone: "text-ay-warn", teamSub: "status = draft", meSub: "your drafts" },
  review: { label: "REVIEW", icon: "eye", tone: "text-ay-cyan", teamSub: "status = in_review", meSub: "in_review · you can approve" },
  queue: { label: "QUEUE", icon: "listordered", tone: "text-ay-vio", teamSub: "status = approved", meSub: "yours · approved" },
  building: { label: "BUILDING", icon: "play", tone: "text-ay-blue", teamSub: "status = in_progress", meSub: "yours · in_progress" },
  shipped: { label: "SHIPPED", icon: "check", tone: "text-ay-g", teamSub: "status = done · 7 days", meSub: "yours · done · 7 days" },
};

/**
 * What the row needs of one lane. `lane` is the lane hook's query (rows included, so the next specs can render
 * cards from the same object); `count` is the big number: the response `total` (D-06), except the Me view's
 * own-spec lanes, which count the rows of the one `mySpecs` page (`approximate` when that page was cut).
 */
export interface LaneView<T = unknown> {
  id: LaneId;
  label: string;
  icon: GlyphName;
  tone: string;
  sub: string;
  status: LaneStatus;
  count: number;
  /** The count is a lower bound (the Me own-spec page holds more than it shows). */
  approximate: boolean;
  /** "showing {shown} of {total}" applies (D-06). */
  truncated: boolean;
  shown: number;
  error: unknown;
  refetch: () => void;
  lane: LaneQuery<T>;
  /** Keep the column open although the lane is empty (Team Review holds the Needs you list). */
  forceOpen?: boolean;
}

export function laneView<T>(id: LaneId, me: boolean, lane: LaneQuery<T>, overrides: Partial<LaneView<T>> = {}): LaneView<T> {
  const meta = LANE_META[id];
  return {
    id,
    label: meta.label,
    icon: meta.icon,
    tone: meta.tone,
    sub: me ? meta.meSub : meta.teamSub,
    status: lane.status,
    count: lane.total,
    approximate: lane.approximate,
    truncated: lane.truncated,
    shown: lane.shown,
    error: lane.error,
    refetch: lane.refetch,
    lane,
    ...overrides,
  };
}

/** Team view: one lane per hook lane (BR-06 mapping). */
export function teamLaneViews(lanes: TeamLanes): LaneView[] {
  return [
    laneView("discovery", false, lanes.discovery),
    laneView("blueprint", false, lanes.blueprint),
    laneView("review", false, lanes.review),
    laneView("queue", false, lanes.queue),
    laneView("building", false, lanes.building),
    laneView("shipped", false, lanes.shipped),
  ];
}

/**
 * Me view (BR-05): discovery is the epics I created with no specs; blueprint, queue and building are my
 * `mySpecs` page grouped by status; review is team-wide (same request as Team); shipped is my done specs.
 */
export function meLaneViews(lanes: MeLanes, userId: string | undefined): LaneView[] {
  const mine = (status: "draft" | "approved" | "in_progress", id: LaneId) => {
    const own = lanes.mySpecs.rows.filter((spec) => spec.status === status);
    // Queue order (D2): spec priority, then key, like the Team queue.
    const rows = status === "approved" ? sortQueue(own) : own;
    const cut = lanes.mySpecs.truncated;
    const lane: LaneQuery<(typeof rows)[number]> = {
      ...lanes.mySpecs,
      rows,
      shown: rows.length,
      total: rows.length,
      truncated: false,
      approximate: cut && lanes.mySpecs.status === "success",
    };
    return laneView(id, true, lane, { count: rows.length });
  };
  const created: Epic[] = lanes.epics.rows.filter(
    (epic) => epic.created_by === userId && epic.status !== "cancelled" && epic.progress?.total === 0,
  );
  // Epics beyond the first 20 of a project, or projects beyond the first page, are not read: a lower bound.
  const capped = lanes.projects.truncated || lanes.epics.truncated;
  const discovery: LaneQuery<Epic> = {
    ...lanes.epics,
    rows: created,
    shown: created.length,
    total: created.length,
    truncated: false,
    approximate: capped && lanes.epics.status === "success",
  };
  return [
    laneView("discovery", true, discovery),
    mine("draft", "blueprint"),
    laneView("review", true, lanes.review),
    mine("approved", "queue"),
    mine("in_progress", "building"),
    laneView("shipped", true, lanes.myShipped),
  ];
}

/** All six lanes loaded and none holds anything: the empty-pipeline panel (AC-06). */
export function isPipelineEmpty(lanes: readonly LaneView[]): boolean {
  return lanes.length > 0 && lanes.every((lane) => lane.status === "success" && lane.count === 0 && !lane.approximate);
}
