import { cva } from "class-variance-authority";

import { Pill, type PillTone } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { formatRelativeAge } from "@/lib/memory-graph-v2/format-relative-age";
import { SECTOR_ORDER } from "@/lib/memory-graph-v2/sectors";
import type { TMemory, TMemoryImportance } from "@/types/memory.types";

import { SECTOR_TONE } from "./graph/tones";

// One row of the memories list (ALY-127.4; AC-07, BR-08, NFR-03, QA-028). Title, tags and sector are UNTRUSTED
// text: they are only ever rendered as React text children (no markdown, no HTML, no href built from them).
// Reads and age never wrap (`whitespace-nowrap shrink-0`, QA-028). The row is a native button (Tab, Enter and Space
// select it) inside the List's listitem, with the shared visible focus ring (NFR-03).

const UNTITLED = "Untitled";

const LEVEL: Record<TMemoryImportance, number> = { low: 1, medium: 2, high: 3, critical: 4 };
const BAR_HEIGHT = ["h-ay-4", "h-ay-6", "h-ay-8", "h-ay-10"] as const;

const bar = cva("w-ay-2 rounded-ay-4", {
  variants: { on: { true: "bg-ay-a", false: "bg-ay-b" } },
  defaultVariants: { on: false },
});

/** Four ascending bars; `level` of them are filled (low 1 .. critical 4). */
export function ImportanceBars({ importance }: { importance: TMemoryImportance }) {
  const level = LEVEL[importance] ?? 1;
  return (
    <span
      role="img"
      aria-label={`Importance: ${importance}`}
      data-level={level}
      className="inline-flex h-ay-10 shrink-0 items-end gap-ay-2"
    >
      {BAR_HEIGHT.map((height, i) => (
        <span key={height} className={cn(bar({ on: i < level }), height)} />
      ))}
    </span>
  );
}

function sectorTone(sector: string | undefined): PillTone {
  const known = SECTOR_ORDER.find((id) => id === sector);
  return known ? SECTOR_TONE[known] : "neutral";
}

function relativeAge(iso: string): string {
  return Number.isNaN(new Date(iso).getTime()) ? "" : formatRelativeAge(iso);
}

export interface MemoryRowProps {
  memory: TMemory;
  selected: boolean;
  onSelect: (id: string) => void;
}

export function MemoryRow({ memory, selected, onSelect }: MemoryRowProps) {
  const title = memory.title?.trim() || UNTITLED;
  const age = relativeAge(memory.updatedAt);
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(memory.id)}
      className={cn(
        "flex h-full w-full min-w-ay-0 flex-col justify-center gap-ay-2 rounded-ay-8 px-ay-8 text-left",
        FOCUS_RING,
        selected && "bg-ay-as",
      )}
    >
      <span className={cn("block w-full truncate text-ay-md text-ay-t", selected ? "font-semibold" : "font-medium")}>{title}</span>
      <span className="flex min-w-ay-0 items-center gap-ay-8 overflow-hidden whitespace-nowrap font-mono text-ay-xs text-ay-m">
        <ImportanceBars importance={memory.importance} />
        {memory.sector ? (
          <Pill size="sm" tone={sectorTone(memory.sector)}>
            {memory.sector}
          </Pill>
        ) : null}
        <span className="shrink-0 whitespace-nowrap">{age}</span>
        <span aria-hidden="true" className="shrink-0">·</span>
        <span className="shrink-0 whitespace-nowrap">{`${memory.accessCount} reads`}</span>
      </span>
    </button>
  );
}
