// Small spec labels of the specs tab (ALY-72.4): type text and priority glyph, as in the P-Specs card
// (type: 10px semibold, colored by type; priority: glyph colored by level).
import { PRIORITY_LABELS, SPEC_TYPE_CONFIG } from "@/lib/projects/constants";
import type { ProjectPriority, SpecType } from "@/types/projects.types";

const TYPE_TEXT: Record<SpecType, string> = {
  functional: "text-ay-blue",
  technical: "text-ay-cyan",
  bugfix: "text-ay-red",
};

const PRIORITY: Record<ProjectPriority, { glyph: string; text: string }> = {
  critical: { glyph: "▲▲", text: "text-ay-red" },
  high: { glyph: "▲", text: "text-ay-warn" },
  medium: { glyph: "■", text: "text-ay-blue" },
  low: { glyph: "▼", text: "text-ay-m" },
};

export function SpecTypeLabel({ type }: { type: SpecType }) {
  return <span className={`text-ay-xs font-semibold ${TYPE_TEXT[type] ?? "text-ay-m"}`}>{SPEC_TYPE_CONFIG[type]?.label ?? type}</span>;
}

export function PriorityGlyph({ priority, withLabel = false }: { priority: ProjectPriority; withLabel?: boolean }) {
  const entry = PRIORITY[priority];
  const label = PRIORITY_LABELS[priority] ?? priority;
  return (
    <span title={label} aria-label={`Priority ${label}`} className={`text-ay-2xs ${entry?.text ?? "text-ay-m"}`}>
      {entry?.glyph ?? "·"}
      {withLabel ? <span className="ml-ay-4 text-ay-xs">{label}</span> : null}
    </span>
  );
}
