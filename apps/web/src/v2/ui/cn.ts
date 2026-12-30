// Class merge for v2 (ALY-69.1): clsx + tailwind-merge taught the `ay-*` token classes, so a later
// `text-ay-md` replaces `text-ay-sm` but never `text-ay-t2` (font-size and color share the `text-` prefix).
// Names come from the scales (spacing = the steps plus SIZES, as in tailwind.config.ts), so a new token in
// any of these scales is merged correctly without touching this file.
import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

import {
  COLOR_TOKEN_NAMES,
  DURATIONS_MS,
  RADIUS_SCALE,
  SHADOWS,
  SIZES,
  SPACING_SCALE,
  TYPE_SCALE,
} from "@v2/tokens/scales";

const ay = (names: readonly (string | number)[]) => names.map((n) => `ay-${n}`);

// Derived spacing keys of tailwind.config.ts (safe-area and overlay keys, ALY-272): taught here so a caller's
// `p-ay-0` or `max-h-ay-dvh-safe` replaces the primitive's own padding or height cap instead of sitting beside it.
const SAFE_AREA_KEYS = [
  ...["top", "right", "bottom", "left"].map((side) => `safe-${side}`),
  ...["top", "right", "bottom", "left"].map((side) => `inset-${side}`),
  ...["top", "right", "bottom"].map((side) => `inset-24-${side}`),
  "tabbar-safe",
  "tabbar-pad",
  "sheet-pad-bottom",
  "dvh-safe",
];

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      spacing: [...ay(SPACING_SCALE), ...ay(Object.keys(SIZES)), ...ay(SAFE_AREA_KEYS)],
      borderRadius: ay(Object.keys(RADIUS_SCALE)),
    },
    classGroups: {
      "font-size": [{ text: ay(Object.keys(TYPE_SCALE)) }],
      "text-color": [{ text: ay(COLOR_TOKEN_NAMES) }],
      "bg-color": [{ bg: ay(COLOR_TOKEN_NAMES) }],
      "border-color": [{ border: ay(COLOR_TOKEN_NAMES) }],
      duration: [{ duration: ay(Object.keys(DURATIONS_MS)) }],
      ease: [{ ease: ["ay"] }],
      shadow: [{ shadow: ay(Object.keys(SHADOWS)) }],
      animate: [{ animate: ay([...Object.keys(DURATIONS_MS), "pulse"]) }],
      "font-family": [{ font: ["pixel"] }],
      "max-h": [{ "max-h": ["ay-sheet"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
