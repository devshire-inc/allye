import { useMemo } from "react";

import { LaneRow, type RenderLane } from "../LaneRow";
import type { LaneView } from "../lane-views";
import type { LaneSpec } from "../lanes/lane-model";
import type { LaneQuery } from "../lanes/lane-types";
import type { MeLanes } from "../lanes/use-me-lanes";
import { EpicsRibbon } from "../team/EpicsRibbon";
import type { TeamCardContext } from "../team/card-context";
import { teamRenderLane } from "../team/TeamLaneBody";
import { MyTasksNow } from "./MyTasksNow";
import { OwnershipNote } from "./OwnershipNote";
import { TodosStrip } from "./TodosStrip";

// Me view of Home (ALY-187, board "D2 lanes_ · Person view (me)"): order of `lanes_me` in d2.py after the header:
// ownership note, MY TASKS NOW, my epics, the lane row (empty lanes collapse, no brackets), the todos strip.
// The lane cards are the Team ones (BR-02): same components, my rows.

interface MeBoardProps {
  lanes: MeLanes;
  views: readonly LaneView[];
  userId: string | undefined;
  renderLane?: RenderLane;
  onNewEpic: (() => void) | null;
}

export function MeBoard({ lanes, views, userId, renderLane, onNewEpic }: MeBoardProps) {
  const ctx = useMemo<TeamCardContext>(
    () => ({
      now: Date.now(),
      projects: new Map(lanes.projects.rows.map((project) => [project.id, project])),
      blocked: lanes.blocked.status === "success" ? lanes.blocked.rows : [],
      blockedTotal: lanes.blocked.status === "success" ? lanes.blocked.total : 0,
      // The building cards' current-task line reads my in-progress tasks (the Me view loads no team-wide page).
      tasksNow: lanes.myTasks.status === "success" ? lanes.myTasks.rows.filter((task) => task.status === "in_progress") : [],
      mine: lanes.myTasks.status === "success" ? lanes.myTasks.rows : [],
      userId,
      discoveryAge: true,
    }),
    [lanes, userId],
  );
  const laneOf = (id: LaneView["id"]) => views.find((view) => view.id === id)!.lane as LaneQuery<LaneSpec>;
  const slot = useMemo(() => renderLane ?? teamRenderLane(ctx, { needsYou: false }), [renderLane, ctx]);
  return (
    <div className="flex flex-col gap-ay-20">
      <OwnershipNote />
      <MyTasksNow tasks={lanes.myTasks} blocked={lanes.blocked} ctx={ctx} />
      <EpicsRibbon
        mine
        epics={lanes.myEpics}
        lists={{ draft: laneOf("blueprint"), in_review: lanes.review, approved: laneOf("queue"), in_progress: laneOf("building") }}
        ctx={ctx}
      />
      <LaneRow lanes={views} renderLane={slot} onNewEpic={onNewEpic} />
      <TodosStrip todos={lanes.todos} />
    </div>
  );
}
