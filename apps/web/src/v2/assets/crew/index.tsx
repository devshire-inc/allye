import type { LiveSubagentRole, LiveSubagentRoleValue } from "@/types/live.types";

// Crew glyphs (ALY-206.2, BR-07, D-04): 9x9 pixel grid, one path per role in currentColor, so the
// color comes from a token class (`text-ay-*`) on the caller. Ported from the landing CrewGlyph.

const GLYPHS = {
  mothership: "M3 1h3v1h-3zM2 2h5v1h-5zM0 3h9v1h-9zM0 4h1v1h-1zM2 4h1v1h-1zM4 4h1v1h-1zM6 4h1v1h-1zM8 4h1v1h-1zM0 5h9v1h-9zM2 6h1v1h-1zM6 6h1v1h-1zM1 7h1v1h-1zM7 7h1v1h-1z",
  recon: "M4 0h1v1h-1zM2 1h5v1h-5zM1 2h1v1h-1zM4 2h1v1h-1zM7 2h1v1h-1zM1 3h1v1h-1zM4 3h1v1h-1zM7 3h1v1h-1zM0 4h9v1h-9zM1 5h1v1h-1zM4 5h1v1h-1zM7 5h1v1h-1zM1 6h1v1h-1zM4 6h1v1h-1zM7 6h1v1h-1zM2 7h5v1h-5zM4 8h1v1h-1z",
  architect: "M0 0h1v1h-1zM0 1h2v1h-2zM0 2h1v1h-1zM2 2h1v1h-1zM0 3h1v1h-1zM3 3h1v1h-1zM0 4h1v1h-1zM2 4h1v1h-1zM4 4h1v1h-1zM0 5h1v1h-1zM2 5h2v1h-2zM5 5h1v1h-1zM0 6h1v1h-1zM6 6h1v1h-1zM0 7h8v1h-8z",
  pilot: "M3 0h3v1h-3zM3 1h3v1h-3zM4 2h1v1h-1zM4 3h1v1h-1zM4 4h1v1h-1zM1 5h7v1h-7zM0 6h9v1h-9zM0 7h9v1h-9z",
  shield: "M1 0h7v1h-7zM0 1h9v1h-9zM0 2h9v1h-9zM0 3h9v1h-9zM1 4h7v1h-7zM1 5h7v1h-7zM2 6h5v1h-5zM3 7h3v1h-3zM4 8h1v1h-1z",
  watcher: "M2 2h5v1h-5zM1 3h1v1h-1zM3 3h3v1h-3zM7 3h1v1h-1zM0 4h1v1h-1zM3 4h3v1h-3zM8 4h1v1h-1zM1 5h1v1h-1zM3 5h3v1h-3zM7 5h1v1h-1zM2 6h5v1h-5z",
  navigator: "M2 0h5v1h-5zM1 1h7v1h-7zM1 2h2v1h-2zM6 2h2v1h-2zM1 3h2v1h-2zM6 3h2v1h-2zM1 4h7v1h-7zM2 5h5v1h-5zM3 6h3v1h-3zM4 7h1v1h-1z",
};

/** The crew has seven members: an id only an older plugin sends has the glyph of the nearest one (ALY-325 BR-03). */
export const CREW_GLYPHS: Record<LiveSubagentRole, string> = {
  ...GLYPHS,
  armorer: GLYPHS.recon,
  strategist: GLYPHS.architect,
  dispatcher: GLYPHS.architect,
  copilot: GLYPHS.watcher,
  medic: GLYPHS.watcher,
  optimizer: GLYPHS.watcher,
};

/** Neutral ship for a null or unknown role. */
export const GENERIC_SHIP =
  "M4 0h1v1h-1zM3 1h3v1h-3zM2 2h5v1h-5zM1 3h7v1h-7zM1 4h7v1h-7zM0 5h9v1h-9zM3 6h3v1h-3zM2 8h5v1h-5z";

export type CrewGlyphSize = 8 | 10 | 12 | 14 | 16 | 20 | 24 | 27 | 28 | 30 | 32 | 40 | 52 | 54;

export interface CrewGlyphProps {
  /** Server role; null, unknown or markup-like values render the generic ship. */
  role: LiveSubagentRoleValue | null;
  /** Spacing-scale step in px (default 16), or a crew SIZES step: 27 lane ship, 30 mini mothership, 54 mothership. */
  size?: CrewGlyphSize;
  /** Accessible name; without it the glyph is decorative (aria-hidden). */
  title?: string;
  /** Color through a token class such as `text-ay-a`; the glyph paints with currentColor. */
  className?: string;
}

const SIZE_CLASS: Record<CrewGlyphSize, string> = {
  8: "h-ay-8 w-ay-8",
  10: "h-ay-10 w-ay-10",
  12: "h-ay-12 w-ay-12",
  14: "h-ay-14 w-ay-14",
  16: "h-ay-16 w-ay-16",
  20: "h-ay-20 w-ay-20",
  24: "h-ay-24 w-ay-24",
  27: "h-ay-crew-ship w-ay-crew-ship",
  28: "h-ay-28 w-ay-28",
  30: "h-ay-crew-mini-mother w-ay-crew-mini-mother",
  32: "h-ay-32 w-ay-32",
  40: "h-ay-40 w-ay-40",
  52: "h-ay-52 w-ay-52",
  54: "h-ay-crew-mother w-ay-crew-mother",
};

function known(role: string | null): role is LiveSubagentRole {
  return role !== null && Object.prototype.hasOwnProperty.call(CREW_GLYPHS, role);
}

export function CrewGlyph({ role, size = 16, title, className = "" }: CrewGlyphProps) {
  const isKnown = known(role);
  const a11y = title ? { role: "img" as const, "aria-label": title } : { "aria-hidden": true as const };
  return (
    <svg
      {...a11y}
      viewBox="0 0 9 9"
      focusable="false"
      shapeRendering="crispEdges"
      className={`block shrink-0 ${SIZE_CLASS[size] ?? SIZE_CLASS[16]} ${className}`.trim()}
      data-role={isKnown ? role : "generic"}
    >
      {title ? <title>{title}</title> : null}
      <path d={isKnown ? CREW_GLYPHS[role] : GENERIC_SHIP} fill="currentColor" />
    </svg>
  );
}
