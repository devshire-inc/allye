import { useCallback, useMemo, useState } from "react";

import { laneView, meLaneViews, type LaneId, type LaneView } from "../lane-views";
import { sumSpecsByStatus } from "./lane-model";
import type { LaneStatus } from "./lane-types";
import { useOverviews } from "./use-lane-queries";
import { useMeLanes, type MeLanes } from "./use-me-lanes";
import type { PhoneLaneCount } from "./use-phone-team-lanes";

/** The lane open on load: the board "D2 lanes_ · Mobile Me" draws BUILDING selected (`m_head("me", "build")`). */
export const PHONE_ME_DEFAULT_LANE: LaneId = "building";

export interface PhoneMeLanes {
  selected: LaneId;
  select: (id: LaneId) => void;
  counts: Record<LaneId, PhoneLaneCount>;
  /** The selected lane: its rows and its own status. */
  body: LaneView;
  lanes: MeLanes;
}

/**
 * Me view data on phones (ALY-188 BR-04): the same Me data rules as desktop, one lane at a time. My own specs
 * (Blueprint, Queue, Building) are ONE `owner_id=me` page (limit 50, like the board's tag) that every pill reads, so
 * switching among them adds no request; Discovery reads the epics already loaded, Shipped the my-done page already
 * loaded, and the team-wide Review page (limit 20) is requested only while Review is selected (its pill count is the
 * overviews' `in_review` sum). Blocked tasks load with Building only (the blocked line). My open tasks has its own
 * lazy request (`MyOpenTasksRow`). Never `fetchAllPages`.
 */
export function usePhoneMeLanes(userId: string | undefined, initial: LaneId = PHONE_ME_DEFAULT_LANE): PhoneMeLanes {
  const [selected, setSelected] = useState<LaneId>(initial);
  const select = useCallback((id: LaneId) => setSelected(id), []);
  const lanes = useMeLanes({
    review: { enabled: selected === "review", abortable: true },
    blocked: { enabled: selected === "building" },
  });
  // Same keys as the ones `useMeLanes` reads: no extra request.
  const ov = useOverviews(lanes.projects.rows.map((project) => project.id));
  const views = useMemo(() => meLaneViews(lanes, userId), [lanes, userId]);
  const inReview = sumSpecsByStatus(ov.overviews).in_review;
  const overviewStatus: LaneStatus = lanes.projects.status !== "success" ? lanes.projects.status : ov.status;

  const counts = useMemo<Record<LaneId, PhoneLaneCount>>(() => {
    const of = (id: LaneId): PhoneLaneCount => {
      const view = views.find((v) => v.id === id)!;
      return { status: view.status, count: view.count, approximate: view.approximate };
    };
    return {
      discovery: of("discovery"),
      blueprint: of("blueprint"),
      review: { status: overviewStatus, count: inReview, approximate: lanes.projects.truncated },
      queue: of("queue"),
      building: of("building"),
      shipped: of("shipped"),
    };
  }, [views, overviewStatus, inReview, lanes.projects.truncated]);

  const picked = views.find((v) => v.id === selected)!;
  const body = selected === "review" ? laneView("review", true, lanes.review, { count: counts.review.count, approximate: counts.review.approximate }) : picked;
  return { selected, select, counts, body, lanes };
}
