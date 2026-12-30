import type { PillTone } from "@v2/ui";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";

// Graph tones (ALY-70.5): the Pill tones (one map, @v2/ui/pill-tone) as the CSS variable each one paints with,
// for SVG strokes (xyflow edges: `var(--ay-x)` resolves in the DOM) and canvas fills (force-graph reads the
// variable's value with getComputedStyle: a canvas cannot resolve var()). Internal.

/** The `--ay-*` variable of every Pill tone. */
export const TONE_VARS = Object.values(PILL_TONE_BG).map((bg) => bg.replace(/^bg-/, "--") as `--ay-${string}`);

/** The `--ay-*` variable of `tone` ("bg-ay-m" -> "--ay-m"); anything that is not a Pill tone gives `fallback`. */
export function toneVar(tone: unknown, fallback: `--ay-${string}`): `--ay-${string}` {
  if (typeof tone !== "string" || !Object.prototype.hasOwnProperty.call(PILL_TONE_BG, tone)) return fallback;
  return PILL_TONE_BG[tone as PillTone].replace(/^bg-/, "--") as `--ay-${string}`;
}
