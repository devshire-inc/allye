import { useCallback, useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { GraphViewport, forceGraphAdapter, type ForceGraphData, type ForceGraphHover } from "@v2/patterns";
import { Button, EmptyState, ErrorState, Skeleton } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { useMemoriesV2, type MemoryGraphProps } from "./contracts";
import { GraphControls } from "./graph/GraphControls";
import { GraphLegend } from "./graph/GraphLegend";
import { GraphListView } from "./graph/GraphListView";
import { HoverCard } from "./graph/HoverCard";
import { PinnedStrip } from "./graph/PinnedStrip";
import { useMemoryGraphModel, type EmptyReason } from "./graph/use-memory-graph-model";

// v2 memory graph (ALY-75.4b). One graph: GraphViewport over the lazy
// force-graph engine (NFR-01: the engine is never imported here). Behaviour of v1 pages/memories/MemoryGraphV2Page
// (ALY-56): filters, search highlight, pinned strip, List view, empty reasons; visuals of Memories.dc.html (graph
// area) and M-Memories.dc.html. Dropped, no data or API behind them: size-metric and
// cluster-zone-style tweaks, simulate-cut, community dashed outline, local-graph play, blurred glow.

const EMPTY_ICON = 32 as const;
const COPY: Record<EmptyReason, { title: string; graph: string; list: string }> = {
  "no-data": {
    title: "No memories yet",
    graph: "Saved memories will show up here",
    list: "Saved memories will show up here",
  },
  "pinned-only": {
    title: "Only preferences match",
    graph: "They are listed in the strip above the graph",
    list: "They are listed in the pinned section",
  },
  filtered: {
    title: "No memories match the current filters",
    graph: "Adjust sectors, scope or search to see the graph",
    list: "Adjust sectors, scope or search",
  },
};

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function MemoryGraph({ rootId, openId, mobile }: MemoryGraphProps) {
  const { openMemory } = useMemoriesV2();
  const model = useMemoryGraphModel(rootId, openId);
  const [adapter] = useState(forceGraphAdapter);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const { nodeById, setChipId, query, view } = model;

  const onNodeClick = openMemory;
  const onNodeHover = useCallback((hover: ForceGraphHover | null) => setHoverId(hover?.id ?? null), []);
  const data = useMemo<ForceGraphData>(() => ({ ...model.data, onNodeClick, onNodeHover }), [model.data, onNodeClick, onNodeHover]);
  const listIds = useMemo(() => new Set(model.visibleNodes.map((n) => n.id)), [model.visibleNodes]);

  const pad = mobile ? "px-ay-16" : "px-ay-40";
  let body;
  if (query.isLoading) {
    body = (
      <div role="status" aria-label="Loading memories" className={cn("flex flex-1 flex-col gap-ay-8", pad)}>
        <span className="sr-only">Loading memories</span>
        <Skeleton shape="block" />
        <Skeleton shape="block" />
      </div>
    );
  } else if (query.isError) {
    body = (
      <div className={cn("flex flex-1 items-center justify-center", pad)}>
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }
  if (body) return <section aria-label="Memory graph" className="flex min-h-0 flex-1 flex-col pt-ay-12">{body}</section>;

  const empty = (kind: "graph" | "list") => (
    <div className={cn("flex min-h-0 flex-1 items-center justify-center", pad)}>
      <EmptyState
        icon={<PixelIcon name="network" size={EMPTY_ICON} />}
        title={COPY[model.emptyReason].title}
        description={COPY[model.emptyReason][kind]}
        action={
          model.emptyReason !== "no-data" && model.canReset ? (
            <Button variant="secondary" size="sm" onClick={model.resetFilters}>
              Reset filters
            </Button>
          ) : undefined
        }
      />
    </div>
  );

  const hovered = hoverId ? nodeById.get(hoverId) : undefined;
  let main;
  if (view === "list") {
    main = model.visibleNodes.length === 0 ? empty("list") : <GraphListView ids={listIds} mobile={mobile} selectedId={openId ?? rootId ?? null} />;
  } else {
    main = (
      <>
        <PinnedStrip nodes={model.pinnedNodes} mobile={mobile} onOpen={openMemory} onActive={setChipId} />
        {model.graphNodes.length === 0 ? (
          empty("graph")
        ) : (
          <div className={cn("relative min-h-0 flex-1", mobile ? "px-ay-16 pb-ay-16" : "px-ay-40 pb-ay-24")}>
            <GraphViewport
              adapter={adapter}
              data={data}
              count={`${plural(model.graphNodes.length, "memory", "memories")} · ${plural(model.graphEdges.length, "relation", "relations")}`}
              labels={{ region: "Graph canvas" }}
            />
            {mobile ? null : <GraphLegend />}
            {mobile || !hovered ? null : <HoverCard node={hovered} />}
          </div>
        )}
      </>
    );
  }

  return (
    <section aria-label="Memory graph" className="flex min-h-0 flex-1 flex-col pt-ay-12">
      <GraphControls
        filters={model.filters}
        onChange={model.setFilters}
        sectorCounts={model.sectorCounts}
        view={view}
        onViewChange={model.setView}
        clusterMode={model.clusterMode}
        onClusterModeChange={model.setClusterMode}
        search={model.search}
        mobile={mobile}
      />
      {main}
    </section>
  );
}
