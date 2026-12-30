import { Pill } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import type { GraphNodeV2 } from "@/types/memory-graph-v2.types";

import { SECTOR_TONE } from "./tones";

// Pinned preferences: preference and pinned memories live in a strip above the canvas.
// Hover or focus on a chip highlights the canvas memories linked to it; a click opens the memory.

export interface PinnedStripProps {
  nodes: readonly GraphNodeV2[];
  mobile: boolean;
  onOpen: (id: string) => void;
  /** The hovered / focused chip, or null. */
  onActive: (id: string | null) => void;
}

export function PinnedStrip({ nodes, mobile, onOpen, onActive }: PinnedStripProps) {
  if (nodes.length === 0) return null;
  return (
    <div className={cn("flex shrink-0 items-center gap-ay-8 overflow-x-auto pb-ay-8", mobile ? "px-ay-16" : "px-ay-40")}>
      <span className="shrink-0 font-mono text-ay-xs text-ay-cyan">PINNED · PREFERENCES</span>
      {nodes.map((node) => {
        const title = node.title ?? "Untitled";
        return (
          <button
            key={node.id}
            type="button"
            title={title}
            onClick={() => onOpen(node.id)}
            onMouseEnter={() => onActive(node.id)}
            onMouseLeave={() => onActive(null)}
            onFocus={() => onActive(node.id)}
            onBlur={() => onActive(null)}
            className={cn("max-w-ay-listbox shrink-0 truncate rounded-ay-pill", FOCUS_RING)}
          >
            <Pill size="sm" tone={SECTOR_TONE[node.sector]} className="max-w-full cursor-pointer">
              {title}
            </Pill>
          </button>
        );
      })}
    </div>
  );
}
