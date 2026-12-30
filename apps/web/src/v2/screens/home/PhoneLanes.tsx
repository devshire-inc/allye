import { PixelIcon } from "@v2/assets";
import { Skeleton } from "@v2/ui";

import { LanePills } from "./LanePills";
import { LaneErrorStrip, type RenderLane } from "./LaneRow";
import { formatLaneCount, ICON_INLINE } from "./home-utils";
import { LANE_IDS, LANE_META, type LaneId, type LaneView } from "./lane-views";
import type { PhoneLaneCount } from "./lanes/use-phone-team-lanes";

// The part both phone boards share (ALY-188, `m_head` pills and the lane block of `mob_team` / `mob_me` in d2.py): the
// NOT CONCLUDED / MOVING divider, the lane pills, the selected lane under them and "Next lane". Team and Me only
// differ in the rows they pass (BR-05); nothing here knows which view it is.

const SKELETONS = [0, 1] as const;

function PipelineDivider() {
  return (
    <div className="flex items-center gap-ay-8 font-mono text-ay-2xs tracking-widest">
      <span className="text-ay-warn">← NOT CONCLUDED</span>
      <span aria-hidden="true" className="h-px flex-1 bg-ay-b2" />
      <span className="text-ay-blue">MOVING →</span>
    </div>
  );
}

function CardsSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-ay-8">
      {SKELETONS.map((n) => (
        <div key={n} className="flex flex-col gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-p p-ay-10">
          <Skeleton className="h-ay-8 w-1/2 bg-ay-b2" />
          <Skeleton className="h-ay-10 w-11/12 bg-ay-b2" />
          <Skeleton className="h-ay-10 w-3/4 bg-ay-b2" />
        </div>
      ))}
    </div>
  );
}

interface PhoneLanesProps {
  selected: LaneId;
  select: (id: LaneId) => void;
  counts: Record<LaneId, PhoneLaneCount>;
  /** The selected lane: its rows, status and sub line (team or me wording). */
  body: LaneView;
  /** The lane cards (a plain function of the lane view). */
  slot: RenderLane;
  /** Keep the body open although it has no rows (Team Review holds the Needs you list). */
  forceOpen?: boolean;
  /** "Next lane" under the lane: Mobile Team draws it, Mobile Me does not. */
  nextLane?: boolean;
}

/** A fragment: the caller's column provides the 12 gap. */
export function PhoneLanes({ selected, select, counts, body, slot, forceOpen = false, nextLane = true }: PhoneLanesProps) {
  const meta = LANE_META[selected];
  const next: LaneId | undefined = nextLane ? LANE_IDS[LANE_IDS.indexOf(selected) + 1] : undefined;
  // A success with nothing to draw says so, whatever the count says (the count is independent of the page).
  const open = body.lane.rows.length > 0 || forceOpen;
  const head = `${meta.label} · ${formatLaneCount(counts[selected])}`;
  return (
    <>
      <PipelineDivider />
      <LanePills lanes={LANE_IDS} counts={counts} selected={selected} onSelect={select} />
      <section aria-label={`${meta.label} lane`} data-lane={selected} data-state={body.status} className="mt-ay-2 flex min-w-0 flex-col gap-ay-12">
        <div className="flex flex-wrap items-center gap-ay-8">
          <span className={`font-mono text-ay-xs font-bold tracking-widest ${meta.tone}`}>{head}</span>
          <span className="font-mono text-ay-xs text-ay-m">{body.sub}</span>
          {body.status === "success" && body.truncated ? (
            <span className="font-mono text-ay-xs text-ay-m">
              showing {body.shown} of {body.count}
            </span>
          ) : null}
        </div>
        {body.status === "pending" ? <CardsSkeleton /> : null}
        {body.status === "error" ? <LaneErrorStrip lane={body} /> : null}
        {body.status === "success" && open ? slot(body) : null}
        {body.status === "success" && !open ? (
          <div
            data-empty
            className="flex items-center gap-ay-10 rounded-ay-12 border border-dashed border-ay-b2 px-ay-12 py-ay-14 font-mono text-ay-xs text-ay-m"
          >
            <span className={meta.tone}>
              <PixelIcon name={meta.icon} size={ICON_INLINE} />
            </span>
            Nothing in {meta.label.toLowerCase()}
          </div>
        ) : null}
        {next ? (
          <button
            type="button"
            onClick={() => select(next)}
            className="inline-flex min-h-ay-40 items-center self-start font-mono text-ay-sm text-ay-a focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a"
          >
            Next lane: {LANE_META[next].label} · {formatLaneCount(counts[next])} →
          </button>
        ) : null}
      </section>
    </>
  );
}
