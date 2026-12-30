import { useCallback, useMemo, useState } from "react";

import type { TodoItem } from "@/services/todo.service";
import type { ProjectSummary, Task } from "@/types/projects.types";

import { laneView, type LaneId, type LaneView } from "../lane-views";
import { discoveryEpics, inFlightEpics, shippedWindow, sortQueue, sumSpecsByStatus, type LaneEpic, type LaneSpec } from "./lane-model";
import { makeLane, type LaneQuery, type LaneStatus } from "./lane-types";
import { useOverviews, useProjectsLane, useSpecLane, useTaskLane, useTodosLane } from "./use-lane-queries";
import { BLOCKED_FILTER, specLaneFilters, TASKS_NOW_FILTER } from "./use-team-lanes";

/** The lane open on load: the board draws REVIEW selected ("D2 lanes_ · Mobile Team"), and it is known before any count. */
export const PHONE_DEFAULT_LANE: LaneId = "review";

/** Lanes that are one status-filtered spec page. Discovery comes from the overviews, Shipped is always loaded. */
type PagedLane = "blueprint" | "review" | "queue" | "building";
const PAGED: readonly LaneId[] = ["blueprint", "review", "queue", "building"];

/** What a pill (and the lane head) shows: the count from the overviews, independent of the lane's list request. */
export interface PhoneLaneCount {
  status: LaneStatus;
  count: number;
  /** The count is a lower bound (projects beyond the first page were not read, or the done page is full). */
  approximate: boolean;
}

export interface PhoneTeamLanes {
  selected: LaneId;
  select: (id: LaneId) => void;
  counts: Record<LaneId, PhoneLaneCount>;
  /** The selected lane: its rows and its own status (a failed list never touches the counts). */
  body: LaneView;
  projects: LaneQuery<ProjectSummary>;
  epicsInFlight: LaneQuery<LaneEpic>;
  blocked: LaneQuery<Task>;
  tasksNow: LaneQuery<Task>;
  todos: LaneQuery<TodoItem>;
}

/**
 * Team view data on phones (ALY-188 BR-01, D-02): 5 + P requests at load, never the six lanes at once. The lane
 * counts are the sums of the P overviews' `specs_by_status` (Discovery from their epics, Shipped from the done page,
 * which is always loaded); only the SELECTED lane's single page (<= 20, offset 0) is requested, and leaving a lane
 * cancels its request. Blocked tasks load with Review and Building (Needs you, blocked line), the in-progress tasks
 * with Building only. Never `fetchAllPages`.
 */
export function usePhoneTeamLanes(initial: LaneId = PHONE_DEFAULT_LANE): PhoneTeamLanes {
  const [selected, setSelected] = useState<LaneId>(initial);
  const select = useCallback((id: LaneId) => setSelected(id), []);

  const { lane: projects, ids } = useProjectsLane();
  const ov = useOverviews(ids);

  const paged = PAGED.includes(selected) ? (selected as PagedLane) : null;
  const pageLane: PagedLane = paged ?? "blueprint";
  const page = useSpecLane(pageLane, specLaneFilters(pageLane), undefined, { enabled: paged !== null, abortable: true });
  const shipped = useSpecLane("shipped", specLaneFilters("shipped"), (done) => shippedWindow(done, Date.now()));
  const blocked = useTaskLane("blocked", BLOCKED_FILTER, { enabled: selected === "review" || selected === "building" });
  const tasksNow = useTaskLane("tasksNow", TASKS_NOW_FILTER, { enabled: selected === "building" });
  const todos = useTodosLane();

  const overviewStatus: LaneStatus = projects.status !== "success" ? projects.status : ov.status;
  const overviewError = projects.status === "error" ? projects.error : ov.error;
  const overviewRefetch = () => (projects.status === "error" ? projects.refetch() : ov.refetch());
  const fromOverviews = (pick: typeof discoveryEpics): LaneQuery<LaneEpic> => {
    const rows = ids.flatMap((id, i) => pick(id, ov.overviews[i]));
    return makeLane(overviewStatus, rows, rows.length, overviewError, overviewRefetch, projects.truncated);
  };
  const discovery = fromOverviews(discoveryEpics);
  const epicsInFlight = fromOverviews(inFlightEpics);

  const specs = sumSpecsByStatus(ov.overviews);
  const counts = useMemo<Record<LaneId, PhoneLaneCount>>(() => {
    const spec = (count: number): PhoneLaneCount => ({ status: overviewStatus, count, approximate: projects.truncated });
    return {
      discovery: { status: overviewStatus, count: discovery.rows.length, approximate: projects.truncated },
      blueprint: spec(specs.draft),
      review: spec(specs.in_review),
      queue: spec(specs.approved),
      building: spec(specs.in_progress),
      shipped: { status: shipped.status, count: shipped.total, approximate: shipped.approximate },
    };
  }, [overviewStatus, projects.truncated, discovery.rows.length, specs.draft, specs.in_review, specs.approved, specs.in_progress, shipped.status, shipped.total, shipped.approximate]);

  const bodyQuery: LaneQuery<unknown> =
    selected === "discovery" ? discovery : selected === "shipped" ? shipped : selected === "queue" ? { ...page, rows: sortQueue(page.rows) } : page;
  const body = laneView(selected, false, bodyQuery as LaneQuery<LaneSpec>, { count: counts[selected].count, approximate: counts[selected].approximate });

  return { selected, select, counts, body, projects, epicsInFlight, blocked, tasksNow, todos };
}
