import type { VirtualItem } from "@tanstack/react-virtual";

// Card list constants and the virtual window helpers of the Board (ALY-70.4, AC-05). Internal; the list
// itself is CardList.tsx (this module holds no component, for Fast Refresh).

/** AC-05: a column virtualizes above this many cards. */
export const VIRTUALIZE_ABOVE = 50;
export const OVERSCAN = 4;

/** Classes and virtual offsets (px) of each layout's list. */
export const CARD_LISTS = {
  desktop: {
    // Every card in flow (<= 50), or the virtual window (> 50): the same scroller and list elements.
    scrollAll: "-m-ay-4 min-h-ay-0 flex-1 overflow-y-auto p-ay-4",
    scrollWindow: "-m-ay-4 min-h-ay-0 flex-1 overflow-y-auto px-ay-4",
    listAll: "m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0",
    gapPx: 8,
    startPx: 4,
    endPx: 4,
    estimatePx: 104,
  },
  mobile: {
    scrollAll: "min-h-ay-0 flex-1 overflow-y-auto px-ay-16 pb-ay-20 pt-ay-12",
    scrollWindow: "min-h-ay-0 flex-1 overflow-y-auto px-ay-16",
    listAll: "m-ay-0 flex list-none flex-col gap-ay-10 p-ay-0",
    gapPx: 10,
    startPx: 12,
    endPx: 20,
    estimatePx: 120,
  },
} as const;

/** The list element of the virtual window (absolute items, sized by the virtualizer). */
export const LIST_WINDOW = "relative m-ay-0 list-none p-ay-0";

/** The default window plus the pinned indexes (in range), sorted, without duplicates. */
export function withPinned(indexes: readonly number[], pinned: readonly number[], count: number): number[] {
  const all = new Set(indexes);
  for (const index of pinned) if (index >= 0 && index < count) all.add(index);
  return [...all].sort((a, b) => a - b);
}

/** No seed sizes (a stable empty list). */
export const NO_SIZES: VirtualItem[] = [];

/**
 * The sizes of the items of a list in flow, keyed by card id (`ids`: the ids of that list's items, in
 * order), as seeds of the virtualizer's measurements at the 50 -> 51 crossing (ALY-70.11, D2). Only `key`
 * and `size` are read; positions are recomputed. Measures each item once (one layout read). A size of 0 is
 * not a measurement (a hidden column, a list not laid out): that card gets no seed, so the estimate applies
 * until the virtualizer measures it.
 */
export function flowSizes(list: HTMLUListElement | null, ids: readonly string[]): VirtualItem[] {
  if (!list) return NO_SIZES;
  const items = Array.from(list.children).slice(0, ids.length);
  return items.flatMap((item, index) => {
    const size = item instanceof HTMLElement ? item.offsetHeight : 0;
    return size > 0 ? [{ key: ids[index], index, start: 0, end: size, size, lane: 0 }] : [];
  });
}
