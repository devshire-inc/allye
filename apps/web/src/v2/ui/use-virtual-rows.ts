import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  type ForwardedRef,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

// Shared engine of List and Table (ALY-69.8, AC-08, BR-06, D-04): virtualization above a threshold and
// roving-tabindex keyboard navigation. One module so the two components never duplicate the logic.

/** Row heights, in the spacing scale (px). The matching token classes live in ROW_HEIGHT_CLASS. */
export type RowHeight = 32 | 40 | 52;

export const ROW_HEIGHT_CLASS: Record<RowHeight, string> = {
  32: "h-ay-32",
  40: "h-ay-40",
  52: "h-ay-52",
};

/** Shared row chrome of List and Table (the layout classes stay per component). */
export const ROW_BASE_CLASS = "border-b border-ay-b px-ay-16 text-ay-md text-ay-t hover:bg-ay-r";

/** Points the scroller ref and a forwarded ref at the same node (wrap in useCallback by both refs). */
export function assignScrollRef(
  scrollRef: { current: HTMLDivElement | null },
  forwarded: ForwardedRef<HTMLDivElement>,
  node: HTMLDivElement | null,
) {
  scrollRef.current = node;
  if (typeof forwarded === "function") forwarded(node);
  else if (forwarded) forwarded.current = node;
}

/** D-04: tables and lists virtualize above this row count. */
export const DEFAULT_VIRTUALIZE_ABOVE = 100;
export const DEFAULT_OVERSCAN = 6;
export const DEFAULT_ROW_HEIGHT: RowHeight = 40;

const COARSE_QUERY = "(pointer: coarse)";

function subscribeCoarse(onChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia(COARSE_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}
function readCoarse() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(COARSE_QUERY).matches
    : false;
}

/** Dev-only: duplicate keys make rows reuse each other's DOM and focus; warn once per change. */
export function warnDuplicates(label: string, keys: readonly string[]) {
  if (!import.meta.env.DEV) return;
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) {
      console.warn(`[v2/ui] ${label}: duplicate key "${key}"`);
      return;
    }
    seen.add(key);
  }
}

export interface UseVirtualRowsOptions<T> {
  rows: readonly T[];
  getRowKey: (row: T, index: number) => string;
  rowHeight: RowHeight;
  overscan?: number;
  virtualizeAbove?: number;
  keyboardNav?: boolean;
  onRowActivate?: (row: T, index: number) => void;
  /** Height in px of a sticky header inside the scroller (Table); rows start below it. */
  headerHeight?: number;
  /** Index kept mounted outside the window, like the active row (the Tree's selected row). */
  pinnedIndex?: number;
  /** Identity of the pinned row: the roving tab stop moves to the pin whenever this or `pinnedIndex` changes. */
  pinnedKey?: string;
}

export interface VirtualRowProps {
  "data-v2-row": number;
  ref: (el: HTMLElement | null) => void;
  tabIndex?: number;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  style?: CSSProperties;
}

export function useVirtualRows<T>({
  rows,
  getRowKey,
  rowHeight,
  overscan,
  virtualizeAbove,
  keyboardNav = false,
  onRowActivate,
  headerHeight = 0,
  pinnedIndex,
  pinnedKey,
}: UseVirtualRowsOptions<T>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowEls = useRef(new Map<number, HTMLElement>());
  const pendingFocus = useRef<number | null>(null);
  const count = rows.length;

  const threshold =
    typeof virtualizeAbove === "number" && Number.isFinite(virtualizeAbove)
      ? Math.max(0, virtualizeAbove)
      : DEFAULT_VIRTUALIZE_ABOVE;
  const overscanRows =
    typeof overscan === "number" && Number.isFinite(overscan) ? Math.max(0, Math.floor(overscan)) : DEFAULT_OVERSCAN;
  const baseHeight: RowHeight = rowHeight in ROW_HEIGHT_CLASS ? rowHeight : DEFAULT_ROW_HEIGHT;
  const virtualized = count > threshold;

  const [activeIndex, setActiveIndex] = useState(pinnedIndex ?? 0);
  // The roving tab stop follows the pinned row (the selected one) when it changes, e.g. a new level.
  const pinSignature = pinnedIndex === undefined ? null : `${pinnedKey ?? ""}:${pinnedIndex}`;
  const [seenPin, setSeenPin] = useState(pinSignature);
  if (seenPin !== pinSignature) {
    setSeenPin(pinSignature);
    if (pinnedIndex !== undefined) setActiveIndex(pinnedIndex);
  }
  const clampedActive = Math.min(activeIndex, Math.max(count - 1, 0));

  // NFR-01: interactive rows are at least 52 (the touch step >= 44) on coarse pointers.
  const coarse = useSyncExternalStore(subscribeCoarse, readCoarse, () => false);
  const effectiveRowHeight: RowHeight = keyboardNav && coarse && baseHeight < 52 ? 52 : baseHeight;

  // The active row stays mounted so the roving tab stop always exists.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      const extra = new Set<number>();
      if (keyboardNav && clampedActive < range.count) extra.add(clampedActive);
      if (pinnedIndex !== undefined && pinnedIndex >= 0 && pinnedIndex < range.count) extra.add(pinnedIndex);
      const missing = [...extra].filter((index) => !indexes.includes(index));
      if (missing.length === 0) return indexes;
      return [...indexes, ...missing].sort((a, b) => a - b);
    },
    [keyboardNav, clampedActive, pinnedIndex],
  );

  const virtualizer = useVirtualizer({
    count: virtualized ? count : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => effectiveRowHeight,
    overscan: overscanRows,
    rangeExtractor,
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
  });

  // Cached sizes are stale when the row height changes.
  useEffect(() => {
    virtualizer.measure();
  }, [effectiveRowHeight, virtualizer]);

  const startByIndex = new Map<number, number>();
  const indexes: number[] = [];
  if (virtualized) {
    for (const item of virtualizer.getVirtualItems()) {
      startByIndex.set(item.index, item.start - headerHeight);
      indexes.push(item.index);
    }
  } else {
    for (let i = 0; i < count; i += 1) indexes.push(i);
  }

  // Focus moves after the commit that mounts the target row: one attempt, then cleared.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    if (target >= count) return;
    rowEls.current.get(target)?.focus();
  });

  // Dev-only diagnostics (MEDIC): duplicate keys, unbounded scroll container.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    warnDuplicates("List/Table", rows.map(getRowKey));
  }, [rows, getRowKey]);
  useEffect(() => {
    if (!import.meta.env.DEV || !virtualized) return;
    const el = scrollRef.current;
    if (el && el.clientHeight > 0 && el.clientHeight === el.scrollHeight) {
      console.warn(
        "[v2/ui] List/Table: the scroll container is unbounded; give it a bounded height or virtualization renders every row",
      );
    }
  }, [virtualized, count]);

  const moveTo = (index: number) => {
    if (count === 0) return;
    const next = Math.min(Math.max(index, 0), count - 1);
    pendingFocus.current = next;
    setActiveIndex(next);
    if (virtualized) virtualizer.scrollToIndex(next);
  };

  const getRowProps = (index: number): VirtualRowProps => {
    const props: VirtualRowProps = {
      "data-v2-row": index,
      ref: (el) => {
        if (el) rowEls.current.set(index, el);
        else rowEls.current.delete(index);
      },
    };
    if (virtualized) props.style = { transform: `translateY(${startByIndex.get(index) ?? index * effectiveRowHeight}px)` };
    if (keyboardNav) {
      props.tabIndex = index === clampedActive ? 0 : -1;
      props.onKeyDown = (event) => {
        // Keys typed in a control inside the row, or chords, are not row navigation.
        if (event.target !== event.currentTarget) return;
        if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
        switch (event.key) {
          case "ArrowDown":
            event.preventDefault();
            moveTo(index + 1);
            break;
          case "ArrowUp":
            event.preventDefault();
            moveTo(index - 1);
            break;
          case "Home":
            event.preventDefault();
            moveTo(0);
            break;
          case "End":
            event.preventDefault();
            moveTo(count - 1);
            break;
          case "Enter":
          case " ":
            event.preventDefault();
            if (!event.repeat) onRowActivate?.(rows[index], index);
            break;
          default:
        }
      };
    }
    return props;
  };

  return {
    scrollRef,
    virtualized,
    rowHeight: effectiveRowHeight,
    indexes,
    totalSize: virtualizer.getTotalSize(),
    getRowProps,
    /** Index of the roving tab stop (clamped). */
    activeIndex: clampedActive,
    /** Moves the roving tab stop to `index`, scrolls it into the window and focuses it (Tree jumps). */
    focusRow: moveTo,
  };
}
