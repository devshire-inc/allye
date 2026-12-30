import { SECTOR_LABELS } from "@/lib/memory-graph-v2/sectors";
import type { GraphNodeV2 } from "@/types/memory-graph-v2.types";

// Hover card of the graph (prototype Memories.dc.html, bottom left): sector · scope, title, links.

export function HoverCard({ node }: { node: GraphNodeV2 }) {
  return (
    <div
      role="status"
      aria-label="Hovered memory"
      className="pointer-events-none absolute bottom-ay-12 left-ay-52 z-10 flex max-w-ay-palette-max flex-col gap-ay-4 rounded-ay-12 border border-ay-b2 bg-ay-r px-ay-14 py-ay-12"
    >
      <span className="font-mono text-ay-xs text-ay-t2">{`${SECTOR_LABELS[node.sector]} · ${node.scope}`}</span>
      <span className="text-ay-md font-semibold text-ay-t">{node.title ?? "Untitled"}</span>
      <span className="text-ay-sm text-ay-m">{`${node.neighborCount} ${node.neighborCount === 1 ? "link" : "links"} · click to open`}</span>
    </div>
  );
}
