import { Link } from "react-router-dom";

import { ErrorState, Skeleton, StatusChip } from "@v2/ui";

import { epicPath } from "@/lib/projects/routes";

import type { LaneEpic } from "../lanes/lane-model";
import { makeLane, type LaneQuery } from "../lanes/lane-types";
import { projectKeyOf, type TeamCardContext } from "./card-context";
import { epicSegments, SEGMENT_ORDER, type SegmentLists, type SegmentStatus } from "./epic-segments";

// Epics in flight ribbon (`epic_ribbon` in d2.py): head, then one card per epic with status in_progress: key, chip,
// "done/total specs" from `progress`, title, the segment bar and the derived line from the loaded lanes. No epic task
// counts and no "active Xm ago" (INVENTED in the audit).

const SEGMENT_TONE: Record<SegmentStatus, string> = {
  done: "bg-ay-g",
  in_progress: "bg-ay-blue",
  approved: "bg-ay-vio",
  in_review: "bg-ay-cyan",
  draft: "bg-ay-warn",
};
const SEGMENT_LABEL: Record<SegmentStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  approved: "Approved",
  in_review: "In review",
  draft: "Draft",
};

function SegmentBar({ counts, rest = 0 }: { counts: Record<SegmentStatus, number>; rest?: number }) {
  const shown = SEGMENT_ORDER.filter((status) => counts[status] > 0);
  const label = [...shown.map((status) => `${SEGMENT_LABEL[status]} ${counts[status]}`), ...(rest > 0 ? [`Not done ${rest}`] : [])].join(", ");
  return (
    <span role="img" aria-label={label ? `Specs by status: ${label}` : "No specs"} className="flex h-ay-6 w-full gap-ay-2">
      {shown.map((status) => (
        <span
          key={status}
          title={`${SEGMENT_LABEL[status]} ${counts[status]}`}
          data-segment={status}
          className={`h-full rounded-ay-4 ${SEGMENT_TONE[status]}`}
          style={{ flex: `${counts[status]} 0 0` }}
        />
      ))}
      {rest > 0 ? <span title={`Not done ${rest}`} data-segment="rest" className="h-full rounded-ay-4 bg-ay-b2" style={{ flex: `${rest} 0 0` }} /> : null}
    </span>
  );
}

/**
 * Phone card (`m_epics` in d2.py): key, done/total specs, title and the bar. The phone loads one lane page only, so
 * the by-status segments of the lanes are not known: the bar is done (green) against the rest (neutral), both from the
 * epic's own `progress`.
 */
function CompactEpicCard({ epic, ctx }: { epic: LaneEpic; ctx: TeamCardContext }) {
  const done = epic.progress?.done ?? 0;
  const total = epic.progress?.total ?? 0;
  return (
    <Link
      to={epicPath(projectKeyOf(ctx, epic.project_id, epic.key), epic.key)}
      data-epic={epic.key}
      className="flex w-ay-listbox shrink-0 flex-col gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-p px-ay-12 py-ay-10 no-underline transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none"
    >
      <span className="flex items-center gap-ay-6">
        <span className="font-mono text-ay-xs text-ay-m">{epic.key}</span>
        <span className="flex-1" />
        <span className="font-mono text-ay-xs text-ay-t2">
          {done}/{total}
        </span>
      </span>
      <span className="truncate text-ay-sm font-semibold text-ay-t">{epic.title}</span>
      <SegmentBar counts={{ done, in_progress: 0, approved: 0, in_review: 0, draft: 0 }} rest={Math.max(total - done, 0)} />
    </Link>
  );
}

function EpicCard({ epic, lists, ctx, own }: { epic: LaneEpic; lists: SegmentLists; ctx: TeamCardContext; own: boolean }) {
  const segments = epicSegments(epic, lists);
  const { counts, line } = segments;
  // Me: the lists hold my specs (and the shared review page), never the whole epic, so the bar is always a lower bound.
  const partial = segments.partial || own;
  return (
    <Link
      to={epicPath(projectKeyOf(ctx, epic.project_id, epic.key), epic.key)}
      data-epic={epic.key}
      className="flex min-w-ay-listbox flex-1 flex-col gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-p px-ay-14 py-ay-12 no-underline transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none"
    >
      <span className="flex items-center gap-ay-6">
        <span className="font-mono text-ay-xs text-ay-m">{epic.key}</span>
        <StatusChip entity="epic" status={epic.status} />
        <span className="flex-1" />
        <span className="font-mono text-ay-sm text-ay-t2">
          {epic.progress?.done ?? 0}/{epic.progress?.total ?? 0}
        </span>
        <span className="font-mono text-ay-2xs text-ay-m">specs</span>
      </span>
      <span className="truncate text-ay-md font-semibold text-ay-t">{epic.title}</span>
      <SegmentBar counts={counts} />
      {line || partial ? (
        <span className="flex items-center gap-ay-6 font-mono text-ay-2xs text-ay-m">
          {line}
          {partial ? (
            <span title={own ? "Counts cover your specs and the review list, not the whole epic" : "Some lanes hold more specs than the loaded page, or did not load"} className="rounded-ay-4 bg-ay-r px-ay-4">
              partial
            </span>
          ) : null}
        </span>
      ) : null}
    </Link>
  );
}

interface EpicsRibbonProps {
  epics: LaneQuery<LaneEpic>;
  /** The loaded lane pages the bar reads; omitted on the phone strip, which loads one lane page only. */
  lists?: SegmentLists;
  ctx: TeamCardContext;
  /** Me view (ALY-187): "MY EPICS · epics of specs you own" over the epics holding a spec of mine. */
  mine?: boolean;
  /** Phone strip (ALY-188): a horizontally scrolling row of compact cards under a short head; `lists` is not read. */
  compact?: boolean;
}

const NOT_LOADED = makeLane<never>("pending", [], 0, null, () => undefined);
const NO_LISTS: SegmentLists = { draft: NOT_LOADED, in_review: NOT_LOADED, approved: NOT_LOADED, in_progress: NOT_LOADED };

export function EpicsRibbon({ epics, lists = NO_LISTS, ctx, mine = false, compact = false }: EpicsRibbonProps) {
  if (epics.status === "success" && epics.rows.length === 0) return null;
  const count = `${epics.rows.length}${epics.approximate ? "+" : ""}`;
  const head = compact ? "EPICS IN FLIGHT" : mine ? "MY EPICS · epics of specs you own" : "EPICS IN FLIGHT · epic.status = in_progress";
  return (
    <section aria-label={mine ? "My epics" : "Epics in flight"} className="flex flex-col gap-ay-8">
      <span className="font-mono text-ay-xs tracking-widest text-ay-m">
        {head} · {epics.status === "success" ? count : "–"}
      </span>
      {epics.status === "pending" ? <Skeleton className="h-ay-52 w-full bg-ay-b2" /> : null}
      {epics.status === "error" ? (
        <ErrorState variant="inline" error={epics.error} context={{ operation: "home.lane" }} onRetry={epics.refetch} />
      ) : null}
      {epics.status === "success" && compact ? (
        <div data-epics-scroll className="hide-scrollbar -mr-ay-16 flex gap-ay-10 overflow-x-auto">
          {epics.rows.map((epic) => (
            <CompactEpicCard key={epic.id} epic={epic} ctx={ctx} />
          ))}
        </div>
      ) : null}
      {epics.status === "success" && !compact ? (
        <div className="flex flex-wrap gap-ay-12">
          {epics.rows.map((epic) => (
            <EpicCard key={epic.id} epic={epic} lists={lists} ctx={ctx} own={mine} />
          ))}
        </div>
      ) : null}
    </section>
  );
}
