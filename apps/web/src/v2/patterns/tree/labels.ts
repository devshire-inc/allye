import type { TreeDropMode, TreeLabels } from "./types";

// Default English copy (the epic's English-UI rule). Callers override any entry through `labels`.

const WHERE: Record<TreeDropMode, string> = { before: "before", after: "after", inside: "inside" };

export const DEFAULT_LABELS: TreeLabels = {
  dragHandle: (label) => `Drag ${label}`,
  dragInstructions: "Drag with the handle. With the keyboard, hold Alt and use the arrow keys to move the focused row.",
  expand: (label) => `Expand ${label}`,
  collapse: (label) => `Collapse ${label}`,
  pickedUp: (label) => `Picked up ${label}.`,
  over: (label, target, mode) => `${label} is ${WHERE[mode]} ${target}.`,
  dropped: (label) => `${label} dropped.`,
  cancelled: (label) => `Moving ${label} was cancelled.`,
  moved: (label, target, mode) => `${label} moved ${WHERE[mode]} ${target}.`,
  blocked: (label) => `${label} can't be moved there.`,
  failed: (label) => `${label} could not be moved.`,
  selected: (count) => `${count} selected`,
  untitled: "Untitled",
  loading: "Loading",
};
