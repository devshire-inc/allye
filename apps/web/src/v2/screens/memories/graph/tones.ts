import type { PillTone } from "@v2/ui";
import type { MemorySectorV2, RelationTypeV2 } from "@/types/memory-graph-v2.types";

// Sector and relation looks of the memory graph, on the v2 tones (ALY-75.4). v1 painted hex colours
// (lib/memory-graph-v2/sectors.ts, relation-types.ts); v2 uses only tokens. `sessions` is the muted text
// tone in the prototype (t2), which no Pill tone has: it falls to neutral.

export const SECTOR_TONE: Record<MemorySectorV2, PillTone> = {
  decisions: "accent",
  knowledge: "blue",
  patterns: "violet",
  incidents: "red",
  plans: "warn",
  preferences: "cyan",
  sessions: "neutral",
};

export interface RelationStyle {
  /** Undefined keeps the engine's default border tone. */
  tone?: PillTone;
  dashed?: boolean | "dotted";
}

// Prototype Memories.dc.html edge paths: similar plain b2, extends accent, caused_by red dashed, supersedes
// warn dashed, contradicts red dotted, depends_on blue dotted; an invalidated relation is muted and dotted.
export const RELATION_STYLE: Record<RelationTypeV2, RelationStyle> = {
  similar: {},
  extends: { tone: "accent" },
  caused_by: { tone: "red", dashed: true },
  supersedes: { tone: "warn", dashed: true },
  contradicts: { tone: "red", dashed: "dotted" },
  depends_on: { tone: "blue", dashed: "dotted" },
};
export const INVALIDATED_STYLE: RelationStyle = { tone: "neutral", dashed: "dotted" };

/** Detected communities have no meaning of their own: the largest ones cycle through these tones. */
export const COMMUNITY_TONES: readonly PillTone[] = ["accent", "blue", "violet", "warn", "cyan", "green", "red"];
