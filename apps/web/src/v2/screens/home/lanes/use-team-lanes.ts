import { useMemo } from "react";

import type { TodoItem } from "@/services/todo.service";
import type { SpecFilterDto, Task } from "@/types/projects.types";

import {
  discoveryEpics,
  inFlightEpics,
  LANE_LIMIT,
  shippedWindow,
  sortQueue,
  SPEC_LANE_STATUS,
  sumSpecsByStatus,
  sumVelocity,
  type LaneEpic,
  type LaneSpec,
} from "./lane-model";
import { makeLane, type LaneQuery } from "./lane-types";
import { useOverviews, useProjectsLane, useSpecLane, useTaskLane, useTodosLane } from "./use-lane-queries";
import type { ProjectSummary } from "@/types/projects.types";

export interface TeamLanes {
  projects: LaneQuery<ProjectSummary>;
  discovery: LaneQuery<LaneEpic>;
  epicsInFlight: LaneQuery<LaneEpic>;
  blueprint: LaneQuery<LaneSpec>;
  review: LaneQuery<LaneSpec>;
  queue: LaneQuery<LaneSpec>;
  building: LaneQuery<LaneSpec>;
  shipped: LaneQuery<LaneSpec>;
  tasksNow: LaneQuery<Task>;
  blocked: LaneQuery<Task>;
  todos: LaneQuery<TodoItem>;
  /** Overview-derived figures; `status` follows the overviews. */
  velocity: { status: LaneQuery<never>["status"]; perWeek: number; approximate: boolean; specsByStatus: ReturnType<typeof sumSpecsByStatus> };
}

/** Same filters for the Team lane and the Me view's team-wide review lane, so they share one cache entry. */
export function specLaneFilters(lane: keyof typeof SPEC_LANE_STATUS): SpecFilterDto {
  return { status: SPEC_LANE_STATUS[lane], limit: LANE_LIMIT, sort: "-updated_at" };
}

/** Team-wide in-progress tasks and blocked tasks (blocked is shared with the Me view). */
export const TASKS_NOW_FILTER = { status: "in_progress", limit: LANE_LIMIT } as const;
export const BLOCKED_FILTER = { blocked: true, limit: LANE_LIMIT } as const;

/**
 * Team view data (ALY-185 D-03, BR-04): 9 + P requests, all fired at once (the P overviews start when the
 * project ids are known), each lane its own query so it paints alone.
 */
export function useTeamLanes(): TeamLanes {
  const { lane: projects, ids } = useProjectsLane();
  const ov = useOverviews(ids);

  const blueprint = useSpecLane("blueprint", specLaneFilters("blueprint"));
  const review = useSpecLane("review", specLaneFilters("review"));
  const queueRaw = useSpecLane("queue", specLaneFilters("queue"));
  const building = useSpecLane("building", specLaneFilters("building"));
  const shipped = useSpecLane("shipped", specLaneFilters("shipped"), (page) => shippedWindow(page, Date.now()));
  const tasksNow = useTaskLane("tasksNow", TASKS_NOW_FILTER);
  const blocked = useTaskLane("blocked", BLOCKED_FILTER);
  const todos = useTodosLane();

  const queue = useMemo(() => ({ ...queueRaw, rows: sortQueue(queueRaw.rows) }), [queueRaw]);

  // Overview lanes wait for, and fail with, the projects list they depend on.
  const overviewStatus = projects.status !== "success" ? projects.status : ov.status;
  const overviewError = projects.status === "error" ? projects.error : ov.error;
  const overviewRefetch = () => (projects.status === "error" ? projects.refetch() : ov.refetch());
  const fromOverviews = (pick: typeof discoveryEpics): LaneQuery<LaneEpic> => {
    const rows = ids.flatMap((id, i) => pick(id, ov.overviews[i]));
    // Projects beyond the one page of 20 are not read: the figures are lower bounds.
    return makeLane(overviewStatus, rows, rows.length, overviewError, overviewRefetch, projects.truncated);
  };

  return {
    projects,
    discovery: fromOverviews(discoveryEpics),
    epicsInFlight: fromOverviews(inFlightEpics),
    blueprint,
    review,
    queue,
    building,
    shipped,
    tasksNow,
    blocked,
    todos,
    velocity: { status: overviewStatus, perWeek: sumVelocity(ov.overviews), approximate: projects.truncated, specsByStatus: sumSpecsByStatus(ov.overviews) },
  };
}
