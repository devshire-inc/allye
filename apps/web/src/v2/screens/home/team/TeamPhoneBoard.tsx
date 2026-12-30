import { useMemo } from "react";

import { PhoneLanes } from "../PhoneLanes";
import type { PhoneTeamLanes } from "../lanes/use-phone-team-lanes";
import { TodosStrip } from "../me/TodosStrip";
import { EpicsRibbon } from "./EpicsRibbon";
import { teamCardContext } from "./card-context";
import { teamRenderLane } from "./TeamLaneBody";

// Team view of Home on phones (ALY-188.1, board "D2 lanes_ · Mobile Team", `m_head`, `mob_team`, `m_epics`, `m_todos` in
// d2.py): the divider, the lane pills and the selected lane with "Next lane" (PhoneLanes, shared with Me), the epics
// strip and the todos. The lane cards are the Team ones (BR-05); only the arrangement changes.

const TODO_ROWS = 4;

export function TeamPhoneBoard({ lanes }: { lanes: PhoneTeamLanes }) {
  const { selected, select, counts, body } = lanes;
  const ctx = useMemo(() => teamCardContext(lanes), [lanes]);
  const slot = useMemo(() => teamRenderLane(ctx), [ctx]);
  return (
    <div className="flex min-w-0 flex-col gap-ay-12">
      <PhoneLanes selected={selected} select={select} counts={counts} body={body} slot={slot} forceOpen={selected === "review" && ctx.blocked.length > 0} />
      <EpicsRibbon compact epics={lanes.epicsInFlight} ctx={ctx} />
      <TodosStrip todos={lanes.todos} compact maxRows={TODO_ROWS} />
    </div>
  );
}
