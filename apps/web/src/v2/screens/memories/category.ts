import type { PillTone } from "@v2/ui";
import { CATEGORY_LABELS, type MemoryCategory } from "@/lib/memory-category";

// Memory category (first tag) presentation shared by the list and the dashboard (ALY-75.2): the v1 colors
// (lib/memory-category CATEGORY_COLORS, raw hex) map onto the Pill tone tokens.
export const CATEGORY_TONE: Record<MemoryCategory, PillTone> = {
  session: "green",
  "session-state": "cyan",
  decision: "warn",
  architecture: "violet",
  planning: "blue",
  snippet: "neutral",
  context: "accent",
};

/** "session-state" -> "Session-state" (v1 shows the label uppercased by CSS). */
export function categoryLabel(category: MemoryCategory): string {
  const label = CATEGORY_LABELS[category];
  return label.charAt(0).toUpperCase() + label.slice(1);
}
