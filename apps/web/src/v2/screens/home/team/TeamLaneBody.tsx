import type { ReactNode } from "react";

import type { RenderLane } from "../LaneRow";
import type { LaneView } from "../lane-views";
import type { LaneEpic, LaneSpec } from "../lanes/lane-model";
import type { TeamCardContext } from "./card-context";
import { BlueprintCards } from "./cards/BlueprintCards";
import { BuildingCards } from "./cards/BuildingCards";
import { DiscoveryCards } from "./cards/DiscoveryCards";
import { NeedsYou } from "./cards/NeedsYou";
import { QueueCards } from "./cards/QueueCards";
import { ReviewCards } from "./cards/ReviewCards";
import { ShippedCards } from "./cards/ShippedCards";

// Body of each Team lane under its head (the `renderLane` slot of LaneRow). A plain function of the lane view and
// the card context: no hooks here; the cards are components and own theirs.

function body(lane: LaneView, ctx: TeamCardContext, needsYou: boolean): ReactNode {
  switch (lane.id) {
    case "discovery":
      return <DiscoveryCards rows={lane.lane.rows as LaneEpic[]} ctx={ctx} />;
    case "blueprint":
      return <BlueprintCards rows={lane.lane.rows as LaneSpec[]} ctx={ctx} />;
    case "review":
      return (
        <>
          <ReviewCards rows={lane.lane.rows as LaneSpec[]} ctx={ctx} />
          {needsYou ? <NeedsYou ctx={ctx} /> : null}
        </>
      );
    case "queue":
      return <QueueCards rows={lane.lane.rows as LaneSpec[]} ctx={ctx} />;
    case "building":
      return <BuildingCards rows={lane.lane.rows as LaneSpec[]} ctx={ctx} />;
    case "shipped":
      return <ShippedCards rows={lane.lane.rows as LaneSpec[]} ctx={ctx} />;
    default:
      return null;
  }
}

/**
 * A `RenderLane` bound to the context; the column wraps the cards (artifact: flex column, gap 8). The Me view
 * (ALY-187) reuses it without the team-wide Needs you list (`needsYou: false`): its Review cards carry the halo.
 */
export function teamRenderLane(ctx: TeamCardContext, { needsYou = true }: { needsYou?: boolean } = {}): RenderLane {
  return (lane) => {
    const content = body(lane, ctx, needsYou);
    return content ? <div className="flex min-w-0 flex-col gap-ay-8">{content}</div> : null;
  };
}
