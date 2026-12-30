import { GLYPHS } from "./glyphs";
import type { GlyphName } from "./glyphs";

// PixelIcon (ALY-68.7, BR-08, D-02): 9x9 grid, one path per glyph in currentColor, crisp edges.
// Prototype default size is 18; 18 is not a spacing-scale step, so it normalizes to 16 (D-13 deviation 1).

export type PixelIconSize = 8 | 10 | 12 | 14 | 16 | 20 | 24 | 28 | 32 | 40 | 52;

export interface PixelIconProps {
  name: GlyphName;
  /** Spacing-scale step in px (default 16, the normalized prototype default 18). */
  size?: PixelIconSize;
  /** Accessible name; without it the icon is decorative (aria-hidden). */
  title?: string;
  className?: string;
}

const SIZE_CLASS: Record<PixelIconSize, string> = {
  8: "h-ay-8 w-ay-8",
  10: "h-ay-10 w-ay-10",
  12: "h-ay-12 w-ay-12",
  14: "h-ay-14 w-ay-14",
  16: "h-ay-16 w-ay-16",
  20: "h-ay-20 w-ay-20",
  24: "h-ay-24 w-ay-24",
  28: "h-ay-28 w-ay-28",
  32: "h-ay-32 w-ay-32",
  40: "h-ay-40 w-ay-40",
  52: "h-ay-52 w-ay-52",
};

export function PixelIcon({ name, size = 16, title, className = "" }: PixelIconProps) {
  if (!Object.prototype.hasOwnProperty.call(GLYPHS, name)) return null;
  const a11y = title ? { role: "img" as const, "aria-label": title } : { "aria-hidden": true as const };
  return (
    <svg
      {...a11y}
      viewBox="0 0 9 9"
      focusable="false"
      shapeRendering="crispEdges"
      className={`block shrink-0 ${SIZE_CLASS[size] ?? SIZE_CLASS[16]} ${className}`.trim()}
      data-glyph={name}
    >
      {title ? <title>{title}</title> : null}
      <path d={GLYPHS[name]} fill="currentColor" />
    </svg>
  );
}
