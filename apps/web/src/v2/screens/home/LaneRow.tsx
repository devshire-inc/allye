import { useMemo, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";
import { connectStore } from "@v2/shell";
import { Button, Card, ErrorState, Skeleton, toUserError, type UserError } from "@v2/ui";

import { LaneBracket, type LaneBracketSpec } from "./LaneBracket";
import { ICON_INLINE } from "./home-utils";
import { isPipelineEmpty, type LaneView } from "./lane-views";

// Lane row of the D2 `lanes_` boards (ALY-185.4, BR-07, BR-08): lane head, skeleton, collapsed lane, failed-lane
// strip and the empty-pipeline panel (`lane_head`, `collapsed_lane`, `states()` in d2.py).

/**
 * Slot of the lane body. The row draws the lane head; what sits under it (the lane cards) is rendered by the
 * next specs through this function. It is a plain function of the lane view and holds no hooks (AGENTS.md):
 * give it a stable module-level function, never a closure that calls hooks.
 */
export type RenderLane = (lane: LaneView) => ReactNode;

const ICON_WARN = 14;
const ICON_PANEL = 20;
const LABEL = "font-mono font-bold tracking-widest";

function LaneHead({ lane, last }: { lane: LaneView; last: boolean }) {
  const count = `${lane.count}${lane.approximate ? "+" : ""}`;
  return (
    <div className="relative flex min-w-0 flex-col gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-p px-ay-14 pb-ay-12 pt-ay-14">
      {last ? null : (
        <span aria-hidden="true" className="absolute -right-ay-14 top-ay-20 hidden font-mono text-ay-md text-ay-b2 lg:block">
          ›
        </span>
      )}
      <span className={`flex items-center gap-ay-6 ${lane.tone}`}>
        <PixelIcon name={lane.icon} size={ICON_INLINE} />
        <span className={`${LABEL} text-ay-xs`}>{lane.label}</span>
      </span>
      <span className="flex items-baseline gap-ay-8">
        <span data-testid={`lane-count-${lane.id}`} className="font-mono text-ay-4xl font-bold leading-none text-ay-t">
          {count}
        </span>
        <span className="font-mono text-ay-xs leading-tight text-ay-m">{lane.sub}</span>
      </span>
      {lane.truncated ? (
        <span className="font-mono text-ay-xs text-ay-m">
          showing {lane.shown} of {lane.count}
        </span>
      ) : lane.approximate ? (
        <span className="font-mono text-ay-xs text-ay-m">showing {lane.shown}</span>
      ) : null}
    </div>
  );
}

function LaneColumn({ lane, last, renderLane, grouped }: { lane: LaneView; last: boolean; renderLane?: RenderLane; grouped: boolean }) {
  return (
    <section aria-label={`${lane.label} lane`} data-lane={lane.id} data-state="ready" className={`flex min-w-0 flex-1 flex-col ${grouped ? "gap-ay-14" : "gap-ay-8"}`}>
      <LaneHead lane={lane} last={last} />
      {renderLane?.(lane)}
    </section>
  );
}

function LaneSkeleton({ lane }: { lane: LaneView }) {
  return (
    <section
      aria-label={`${lane.label} lane`}
      aria-busy="true"
      data-lane={lane.id}
      data-state="pending"
      className="flex min-w-0 flex-1 flex-col gap-ay-8"
    >
      <div className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-p p-ay-12">
        <span className={`flex items-center gap-ay-6 ${lane.tone}`}>
          <PixelIcon name={lane.icon} size={ICON_INLINE} />
          <span className={`${LABEL} text-ay-2xs`}>{lane.label}</span>
        </span>
        <Skeleton className="h-ay-24 w-ay-40 bg-ay-b2" />
      </div>
      {[0, 1].map((n) => (
        <div key={n} className="flex flex-col gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-p p-ay-10">
          <Skeleton className="h-ay-8 w-1/2 bg-ay-b2" />
          <Skeleton className="h-ay-10 w-11/12 bg-ay-b2" />
          <Skeleton className="h-ay-10 w-3/4 bg-ay-b2" />
        </div>
      ))}
    </section>
  );
}

/** A lane with nothing in it (and a failed lane, with an unknown count) folds to a narrow dashed strip. */
function CollapsedLane({ lane, state }: { lane: LaneView; state: "collapsed" | "error" }) {
  return (
    <section
      aria-label={`${lane.label} lane`}
      data-lane={lane.id}
      data-state={state}
      className="flex w-ay-40 shrink-0 flex-col items-center gap-ay-10 self-start rounded-ay-12 border border-dashed border-ay-b2 py-ay-14 lg:self-stretch"
    >
      <span className={lane.tone}>
        <PixelIcon name={lane.icon} size={ICON_INLINE} />
      </span>
      <span data-testid={`lane-count-${lane.id}`} className="font-mono text-ay-md font-bold text-ay-m">
        {state === "error" ? "–" : lane.count}
      </span>
      <span className={`${LABEL} text-ay-xs text-ay-m`} style={{ writingMode: "vertical-rl" }}>
        {lane.label}
      </span>
    </section>
  );
}

/** "<LANE> lane couldn't load. The API said: <server message>" with Retry for this lane only (AC-06). */
export function LaneErrorStrip({ lane }: { lane: LaneView }) {
  const user = useMemo<UserError>(() => {
    const base = toUserError(lane.error, { operation: "home.lane" });
    const said = base?.message ?? base?.title;
    return {
      ...(base ?? { isUnexpected: true }),
      title: `${lane.label} lane couldn't load.`,
      message: said ? `The API said: ${said}` : undefined,
      isUnexpected: base?.isUnexpected ?? true,
    };
  }, [lane.error, lane.label]);
  return (
    <section aria-label={`${lane.label} lane error`} data-lane-error={lane.id} className="flex items-center gap-ay-10">
      <span className="text-ay-red">
        <PixelIcon name="warning" size={ICON_WARN} />
      </span>
      <ErrorState error={user} variant="inline" onRetry={lane.refetch} className="min-w-0 flex-1" />
    </section>
  );
}

function EmptyPipeline({ onNewEpic }: { onNewEpic: (() => void) | null }) {
  return (
    <Card aria-label="Empty pipeline" role="region" padding="24" gap="12" className="min-w-0 flex-1 justify-center gap-ay-10">
      <span className="text-ay-a">
        <PixelIcon name="flask" size={ICON_PANEL} />
      </span>
      <h2 className="m-ay-0 font-mono text-ay-xl font-bold text-ay-t">
        the pipeline is empty<span className="text-ay-a">_</span>
      </h2>
      <p className="text-ay-md text-ay-m">
        Every lane collapses. Create an epic, then add specs to it (or run /bridge blueprint from your terminal).
      </p>
      <div className="flex gap-ay-8">
        {onNewEpic ? (
          <Button size="sm" leadingIcon={<PixelIcon name="plus" size={ICON_INLINE} />} onClick={onNewEpic}>
            New epic
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          leadingIcon={<PixelIcon name="plug" size={ICON_INLINE} />}
          onClick={(event) => connectStore.openConnect({ opener: event.currentTarget })}
        >
          Connect an agent
        </Button>
      </div>
    </Card>
  );
}

interface LaneRowProps {
  lanes: readonly LaneView[];
  renderLane?: RenderLane;
  /** Opens the epic creation; null hides the control (permission, BR-06 access parity). */
  onNewEpic: (() => void) | null;
  /**
   * Brackets over groups of lanes (Team board, ALY-186.1): each one spans its first `lanes` lanes, left to right,
   * and the groups sit side by side on desktop (two 3-lane halves: the six equal columns of `lanes_team`).
   */
  brackets?: readonly LaneBracketSpec[];
}

export function LaneRow({ lanes, renderLane, onNewEpic, brackets }: LaneRowProps) {
  const empty = isPipelineEmpty(lanes);
  const failed = lanes.filter((lane) => lane.status === "error");
  const item = (lane: LaneView, index: number) => {
    if (lane.status === "pending") return <LaneSkeleton key={lane.id} lane={lane} />;
    if (lane.status === "error") return <CollapsedLane key={lane.id} lane={lane} state="error" />;
    if (lane.count === 0 && !lane.approximate && !lane.forceOpen) return <CollapsedLane key={lane.id} lane={lane} state="collapsed" />;
    return <LaneColumn key={lane.id} lane={lane} last={index === lanes.length - 1} renderLane={renderLane} grouped={brackets !== undefined} />;
  };
  const groups: { bracket: LaneBracketSpec; from: number }[] = [];
  let from = 0;
  for (const bracket of brackets ?? []) {
    groups.push({ bracket, from });
    from += bracket.lanes;
  }
  const grouped = groups.length > 0 && !empty;
  return (
    <div className="flex flex-col gap-ay-14">
      {grouped ? (
        <div role="group" aria-label="Pipeline lanes" className="grid grid-cols-1 gap-ay-14 lg:grid-cols-2">
          {groups.map(({ bracket, from: start }) => (
            <div key={bracket.id} className="flex min-w-0 flex-col gap-ay-14">
              <LaneBracket bracket={bracket} />
              <div className="flex flex-col gap-ay-14 lg:flex-row lg:items-start">
                {lanes.slice(start, start + bracket.lanes).map((lane, i) => item(lane, start + i))}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div role="group" aria-label="Pipeline lanes" className={`flex flex-col gap-ay-14 lg:flex-row ${empty ? "lg:items-stretch" : "lg:items-start"}`}>
          {lanes.map(item)}
          {empty ? <EmptyPipeline onNewEpic={onNewEpic} /> : null}
        </div>
      )}
      {failed.map((lane) => (
        <LaneErrorStrip key={lane.id} lane={lane} />
      ))}
    </div>
  );
}
