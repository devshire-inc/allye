// Tone -> background token for the dots and bars of the project group (the status tone itself comes from
// `statusTone` of @v2/ui, the single status -> tone map).
import type { ToneToken } from "@v2/ui";

export const TONE_BG: Record<ToneToken, string> = {
  neutral: "bg-ay-m",
  accent: "bg-ay-a",
  green: "bg-ay-g",
  blue: "bg-ay-blue",
  warn: "bg-ay-warn",
  red: "bg-ay-red",
  violet: "bg-ay-vio",
  cyan: "bg-ay-cyan",
};
