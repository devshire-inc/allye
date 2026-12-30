import { cn } from "@v2/ui/cn";
import type { PillTone } from "@v2/ui";
import { RELATION_TYPE_ORDER } from "@/lib/memory-graph-v2/relation-types";

import { RELATION_STYLE } from "./tones";

// Legend (prototype Memories.dc.html, bottom right): the relation types as line samples and personal (filled dot)
// versus team (hollow dot). Desktop only: the mobile graph has no legend in M-Memories.dc.html.

// Full class names (Tailwind reads the source text): the line colour of each tone.
const LINE_TONE: Record<PillTone, string> = {
  neutral: "border-ay-m",
  accent: "border-ay-a",
  green: "border-ay-g",
  blue: "border-ay-blue",
  warn: "border-ay-warn",
  red: "border-ay-red",
  violet: "border-ay-vio",
  cyan: "border-ay-cyan",
};

function Sample({ type }: { type: (typeof RELATION_TYPE_ORDER)[number] }) {
  const style = RELATION_STYLE[type];
  const tone = style.tone ? LINE_TONE[style.tone] : "border-ay-b2";
  const line = style.dashed === "dotted" ? "border-dotted" : style.dashed ? "border-dashed" : "border-solid";
  return (
    <span
      aria-hidden="true"
      className={cn("w-ay-16 border-t-2", line, tone)}
    />
  );
}

export function GraphLegend() {
  return (
    <div
      role="group"
      aria-label="Legend"
      className="pointer-events-none absolute bottom-ay-12 right-ay-12 z-10 grid grid-cols-2 gap-x-ay-14 gap-y-ay-6 rounded-ay-12 border border-ay-b bg-ay-r px-ay-12 py-ay-10 font-mono text-ay-xs text-ay-t2"
    >
      {RELATION_TYPE_ORDER.map((type) => (
        <span key={type} className="flex items-center gap-ay-6">
          <Sample type={type} />
          <span>{type}</span>
        </span>
      ))}
      <span className="flex items-center gap-ay-6">
        <span aria-hidden="true" className="size-ay-8 rounded-ay-pill bg-ay-t2" />
        <span>personal</span>
      </span>
      <span className="flex items-center gap-ay-6">
        <span aria-hidden="true" className="size-ay-8 rounded-ay-pill border-2 border-ay-t2" />
        <span>team</span>
      </span>
    </div>
  );
}
