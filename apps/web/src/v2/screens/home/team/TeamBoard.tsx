import { useMemo } from "react";

import { LaneRow, type RenderLane } from "../LaneRow";
import type { LaneBracketSpec } from "../LaneBracket";
import type { LaneView } from "../lane-views";
import type { TeamLanes } from "../lanes/use-team-lanes";
import { TeamLede } from "./TeamLede";
import { pipelineTotals } from "./pipeline-totals";
import { EpicsRibbon } from "./EpicsRibbon";
import { TeamLiveSlot } from "./TeamLiveSlot";
import { teamRenderLane } from "./TeamLaneBody";
import { teamCardContext } from "./card-context";

// Team view of Home (ALY-186, board "D2 lanes_ · Team view"): lede, then the bracketed six-lane grid. Order of
// `lanes_team` in d2.py: header (Dashboard), lede, live slot, epics ribbon, brackets and lanes.

interface TeamBoardProps {
  lanes: TeamLanes;
  views: readonly LaneView[];
  renderLane?: RenderLane;
  onNewEpic: (() => void) | null;
}

export function TeamBoard({ lanes, views, renderLane, onNewEpic }: TeamBoardProps) {
  const totals = useMemo(() => pipelineTotals(views), [views]);
  const brackets = useMemo<LaneBracketSpec[]>(
    () => [
      { id: "not-concluded", label: "NOT CONCLUDED", count: totals.notConcluded?.total ?? null, note: "before approval", tone: "warn", lanes: 3 },
      { id: "moving", label: "MOVING", count: totals.moving?.total ?? null, note: "approved → done", tone: "blue", lanes: 3 },
    ],
    [totals],
  );
  const ctx = useMemo(() => teamCardContext(lanes), [lanes]);
  // Blocked tasks list under Review (Needs you): keep that column open when Review itself is empty.
  const open = useMemo(
    () => views.map((view) => (view.id === "review" && ctx.blocked.length > 0 ? { ...view, forceOpen: true } : view)),
    [views, ctx.blocked.length],
  );
  const slot = useMemo(() => renderLane ?? teamRenderLane(ctx), [renderLane, ctx]);
  return (
    <div className="flex flex-col gap-ay-20">
      <TeamLede totals={totals} velocity={lanes.velocity} />
      <TeamLiveSlot />
      <EpicsRibbon
        epics={lanes.epicsInFlight}
        lists={{ draft: lanes.blueprint, in_review: lanes.review, approved: lanes.queue, in_progress: lanes.building }}
        ctx={ctx}
      />
      <LaneRow lanes={open} renderLane={slot} onNewEpic={onNewEpic} brackets={brackets} />
    </div>
  );
}
