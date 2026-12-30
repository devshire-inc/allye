// Tone -> background token of the Pill dot (ALY-69, ALY-70.3). A plain module, not in the @v2/ui barrel:
// the Pill dot (and its PillTone type) and the patterns that draw the same tone as a dot or a bar (Board
// column dot and card status bar) read this one map, so no copy can drift.
export const PILL_TONE_BG = {
  neutral: "bg-ay-m",
  accent: "bg-ay-a",
  green: "bg-ay-g",
  blue: "bg-ay-blue",
  warn: "bg-ay-warn",
  red: "bg-ay-red",
  violet: "bg-ay-vio",
  cyan: "bg-ay-cyan",
} as const;
