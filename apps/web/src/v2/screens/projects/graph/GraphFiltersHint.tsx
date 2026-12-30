// "Graph filters" hint (ALY-72.8, TT-09; v1 TaskFiltersBar GRAPH_IGNORED): the graph answers to spec, epic and the
// done / cancelled toggles only. Focusable, with the explanation as tooltip and accessible name.
import { PixelIcon } from "@v2/assets";
import { Tooltip } from "@v2/ui";
import { FOCUS_RING } from "@v2/ui/focus";

const ICON = 16 as const;

export const GRAPH_IGNORED =
  "The graph shows dependencies for the spec / epic filters and the Show done / Show cancelled toggles; search, assignee, priority, grouping and My tasks don't apply.";

export function GraphFiltersHint() {
  return (
    <div className="flex px-ay-16 pb-ay-8 md:px-ay-24">
      <Tooltip content={GRAPH_IGNORED}>
        <span tabIndex={0} aria-label={GRAPH_IGNORED} className={`inline-flex items-center gap-ay-4 rounded-ay-4 text-ay-xs text-ay-m ${FOCUS_RING}`}>
          <PixelIcon name="info" size={ICON} />
          Graph filters
        </span>
      </Tooltip>
    </div>
  );
}
