import type { TodoItem } from "@/services/todo.service";
import type { Epic, ProjectSummary, Task } from "@/types/projects.types";

import { discoveryEpics, ME_LANE_LIMIT, myEpics, shippedWindow, type LaneEpic, type LaneSpec } from "./lane-model";
import { makeLane, type LaneQuery } from "./lane-types";
import { BLOCKED_FILTER, specLaneFilters } from "./use-team-lanes";
import {
  useEpicsByProject,
  useOverviews,
  useProjectsLane,
  useSpecLane,
  useTaskLane,
  useTodosLane,
} from "./use-lane-queries";

export interface MeLanes {
  projects: LaneQuery<ProjectSummary>;
  discovery: LaneQuery<LaneEpic>;
  /** `GET /epics?project_id` per project (creator and age for the Me discovery cards). */
  epics: LaneQuery<Epic>;
  /** Epics (overview) that hold a spec I own: the Me ribbon (BR-01). */
  myEpics: LaneQuery<LaneEpic>;
  mySpecs: LaneQuery<LaneSpec>;
  /** Team-wide in_review: the same request and cache entry as the Team view. */
  review: LaneQuery<LaneSpec>;
  myShipped: LaneQuery<LaneSpec>;
  myTasks: LaneQuery<Task>;
  /** Team-wide blocked tasks: shared with the Team view. */
  blocked: LaneQuery<Task>;
  todos: LaneQuery<TodoItem>;
}

/** Specs I own that are not concluded. */
export const MY_SPECS_STATUSES = "draft,in_review,approved,in_progress";
export const MY_TASKS_STATUSES = "todo,in_progress,in_review";
/** The one page "My open tasks" opens on demand (ALY-187 D-03, ALY-188 BR-04). */
export const MY_OPEN_FILTERS = { mine: true, status: MY_TASKS_STATUSES, limit: ME_LANE_LIMIT } as const;

/** Phone lane-by-lane loading (ALY-188): the team-wide pages are read only while their lane is open. */
export interface MeLanesOptions {
  /** Team-wide in_review page (default on). */
  review?: { enabled: boolean; abortable?: boolean };
  /** Team-wide blocked tasks (default on). */
  blocked?: { enabled: boolean };
}

/**
 * Me view data (data only, ALY-185 BR-05): 7 + 2P requests. `review` and `blocked` use the Team view's
 * exact filters, so the two views share those cache entries and never duplicate a request.
 */
export function useMeLanes(options: MeLanesOptions = {}): MeLanes {
  const { lane: projects, ids } = useProjectsLane();
  const ov = useOverviews(ids);
  const epics = useEpicsByProject(ids);

  const mySpecs = useSpecLane("mySpecs", { owner_id: "me", status: MY_SPECS_STATUSES, sort: "-updated_at", limit: ME_LANE_LIMIT });
  const review = useSpecLane("review", specLaneFilters("review"), undefined, options.review);
  const myShipped = useSpecLane(
    "myShipped",
    { owner_id: "me", status: "done", sort: "-updated_at", limit: ME_LANE_LIMIT },
    (page) => shippedWindow(page, Date.now()),
  );
  const myTasks = useTaskLane("myTasks", { mine: true, status: MY_TASKS_STATUSES, limit: ME_LANE_LIMIT });
  const blocked = useTaskLane("blocked", BLOCKED_FILTER, options.blocked);
  const todos = useTodosLane();

  const overviewStatus = projects.status !== "success" ? projects.status : ov.status;
  const rows = ids.flatMap((id, i) => discoveryEpics(id, ov.overviews[i]));
  const discovery = makeLane(
    overviewStatus,
    rows,
    rows.length,
    projects.status === "error" ? projects.error : ov.error,
    () => (projects.status === "error" ? projects.refetch() : ov.refetch()),
    projects.truncated,
  );

  const epicsLane: LaneQuery<Epic> = projects.status === "success" ? epics : makeLane(projects.status, [], 0, projects.error, projects.refetch);

  const overviewEpics = ids.flatMap((id, i) => (ov.overviews[i]?.epics ?? []).map((epic) => ({ ...epic, project_id: id })));
  const specsStatus = mySpecs.status === "error" ? "error" : myShipped.status === "error" ? "error" : mySpecs.status === "pending" || myShipped.status === "pending" ? "pending" : "success";
  const ribbonStatus = overviewStatus === "error" || specsStatus === "error" ? "error" : overviewStatus === "pending" || specsStatus === "pending" ? "pending" : "success";
  const ribbonRows = ribbonStatus === "success" ? myEpics(overviewEpics, [...mySpecs.rows, ...myShipped.rows]) : [];
  // Lower bound when a source page was cut (my specs, my shipped page) or projects beyond the first page are not read.
  const ribbonCapped = projects.truncated || mySpecs.truncated || myShipped.approximate;
  const ribbon = makeLane(
    ribbonStatus,
    ribbonRows,
    ribbonRows.length,
    overviewStatus === "error" ? discovery.error : mySpecs.error ?? myShipped.error,
    () => {
      discovery.refetch();
      mySpecs.refetch();
      myShipped.refetch();
    },
    ribbonCapped && ribbonStatus === "success",
  );

  return { projects, discovery, epics: epicsLane, myEpics: ribbon, mySpecs, review, myShipped, myTasks, blocked, todos };
}
