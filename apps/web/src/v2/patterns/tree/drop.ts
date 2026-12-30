import type { TreeDropMode } from "./types";

// Pure geometry of a drop (ALY-73.19). The top quarter of the target row means "before", the bottom quarter
// "after", the middle "inside" (nest). Kept out of the component so it is testable without jsdom layout.

const EDGE = 0.25;

export function dropModeAt(rect: { top: number; height: number }, clientY: number): TreeDropMode {
  if (!(rect.height > 0)) return "inside";
  const ratio = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  if (ratio < EDGE) return "before";
  if (ratio > 1 - EDGE) return "after";
  return "inside";
}

interface TouchLike {
  clientY: number;
}

/** Vertical client position of a pointer or touch event (dnd-kit's activator event); null for a key event. */
export function pointerClientY(event: unknown): number | null {
  if (!event || typeof event !== "object") return null;
  const e = event as { clientY?: unknown; touches?: ArrayLike<TouchLike>; changedTouches?: ArrayLike<TouchLike> };
  if (typeof e.clientY === "number") return e.clientY;
  const touch = e.touches?.[0] ?? e.changedTouches?.[0];
  return touch && typeof touch.clientY === "number" ? touch.clientY : null;
}
