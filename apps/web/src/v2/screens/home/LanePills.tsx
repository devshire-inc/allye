import { useEffect, useRef } from "react";

import { PixelIcon } from "@v2/assets";

import { formatLaneCount } from "./home-utils";
import { LANE_META, type LaneId } from "./lane-views";
import type { PhoneLaneCount } from "./lanes/use-phone-team-lanes";

// Lane pills of the phone boards (`m_head` in d2.py, ALY-188 BR-02): name, count and lane colour, one pill per lane
// in a row that scrolls inside itself (the page never scrolls sideways).

const BORDER: Record<LaneId, string> = {
  discovery: "border-ay-m",
  blueprint: "border-ay-warn",
  review: "border-ay-cyan",
  queue: "border-ay-vio",
  building: "border-ay-blue",
  shipped: "border-ay-g",
};
const ICON_PILL = 10;

interface LanePillsProps {
  lanes: readonly LaneId[];
  counts: Record<LaneId, PhoneLaneCount>;
  selected: LaneId;
  onSelect: (id: LaneId) => void;
}

export function LanePills({ lanes, counts, selected, onSelect }: LanePillsProps) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Keep the selected pill in view (Next lane moves it off screen); jsdom has no scrollIntoView.
    const on = row.current?.querySelector<HTMLElement>('[aria-current="true"]');
    on?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <div ref={row} role="group" aria-label="Pipeline lanes" data-pills className="hide-scrollbar -mr-ay-16 flex gap-ay-8 overflow-x-auto">
      {lanes.map((id) => {
        const meta = LANE_META[id];
        const on = id === selected;
        const count = counts[id];
        return (
          <button
            key={id}
            type="button"
            aria-current={on ? "true" : "false"}
            onClick={() => onSelect(id)}
            className={`flex min-h-ay-40 shrink-0 flex-col items-start gap-ay-4 rounded-ay-12 border px-ay-10 py-ay-8 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a ${
              on ? `bg-ay-as ${BORDER[id]}` : "border-ay-b bg-ay-p"
            }`}
          >
            <span className={`flex items-center gap-ay-4 ${meta.tone}`}>
              <PixelIcon name={meta.icon} size={ICON_PILL} />
              <span className="font-mono text-ay-2xs font-bold tracking-wider">{meta.label}</span>
            </span>
            <span data-testid={`pill-count-${id}`} className={`font-mono text-ay-xl font-bold ${count.status === "success" && count.count > 0 ? "text-ay-t" : "text-ay-m"}`}>
              {formatLaneCount(count)}
            </span>
          </button>
        );
      })}
    </div>
  );
}
