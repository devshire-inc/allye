import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";

import { CARD_LISTS, flowSizes, LIST_WINDOW, NO_SIZES, OVERSCAN, VIRTUALIZE_ABOVE, withPinned } from "./card-window";
import type { BoardCard } from "./types";

// The card list of a Board column (ALY-70.4, AC-05, D-05): every card up to 50, virtualized above
// (@tanstack/react-virtual, measured heights, no frame-rate target). The list is its own scroll container
// in both layouts, and one component in both modes: the same scroller and list elements (the cards' items
// keep their keys), so crossing 50 / 51 keeps the scroll position, the focus and dnd-kit's nodes. A
// virtualized list keeps mounted, whatever the scroll position:
// - the `pinned` cards (the dragged card, the slots around the hovered card, a card getting the focus
//   back: DesktopBoard), so dnd-kit keeps their nodes and the keyboard finds the next slot measured;
// - the card holding the focus, also while its RowMenu is open (scrolling never unmounts the focused
//   element or the owner of an open menu).
// The Board itself never scrolls a list during a drag: in browsers dnd-kit 6.3.1 scrolls the hovered
// droppable's scrollable ancestors (KeyboardSensor, auto-scroll) and keeps the dragged card in step with
// them; an extra scroll from here would not be. jsdom cannot show that scrolling (no CSS, nothing is
// scrollable), so it is unproven in tests: a manual gallery check is required. The pins stay valid either
// way (the next slot is always mounted and measured); the browser scrolls a refocused card into view.
// Crossing 50 -> 51 the window starts from the sizes the flow list had (each item measured once, at the
// crossing only, keyed by card id), so no card jumps and no measurement correction scrolls the list; in
// flow the list reads no layout size at all (no forced layout per render).
// Upper bound: the inner list is as tall as all the cards together, and browsers cap an element's height
// (about 33.5M px in Chrome, 17.9M px in Firefox): about 150k cards of 112px per column.
// Desktop: gap 8, the list insets 4 into the column padding (focus rings not clipped). Mobile (PM-Tasks):
// gap 10, padding 12 16 and a 20 bottom (the prototype's 96 / 180 tab bar and FAB clearance is the
// screen's). Virtual offsets are the same steps in px (rem tokens at the 16px v2 root).

export interface CardListProps<TCard extends BoardCard> {
  layout: "desktop" | "mobile";
  cards: readonly TCard[];
  /** `window` = rendered by the virtualized list (mounts while scrolling: no entry animation). */
  renderItem: (card: TCard, index: number, mode: "all" | "window") => ReactNode;
  /** Card ids a virtualized list keeps mounted. */
  pinned?: readonly string[];
}

export function CardList<TCard extends BoardCard>({ layout, cards, renderItem, pinned = [] }: CardListProps<TCard>) {
  const spec = CARD_LISTS[layout];
  const windowed = cards.length > VIRTUALIZE_ABOVE;
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // The held card: in a ref always (every card is mounted up to 50, nothing to re-render), in state too
  // while windowed (pinning it needs a render). Crossing to 51 starts from the ref.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const heldRef = useRef<string | null>(null);
  const stateRef = useRef<string | null>(null);
  stateRef.current = focusedId;
  const indexOf = useMemo(() => new Map(cards.map((card, index) => [card.id, index])), [cards]);
  // A held card that left the list (moved away, removed without a blur) is no longer this list's.
  useEffect(() => {
    if (heldRef.current !== null && !indexOf.has(heldRef.current)) heldRef.current = null;
    if (focusedId !== null && !indexOf.has(focusedId)) setFocusedId(null);
  }, [focusedId, indexOf]);
  const heldId = windowed ? (focusedId ?? heldRef.current) : null;
  const pinnedIndexes = useMemo(
    () =>
      [...pinned, heldId].flatMap((id) => {
        const index = id === null ? undefined : indexOf.get(id);
        return index === undefined ? [] : [index];
      }),
    [pinned, heldId, indexOf],
  );
  const rangeExtractor = useCallback(
    (range: Range) => withPinned(defaultRangeExtractor(range), pinnedIndexes, range.count),
    [pinnedIndexes],
  );
  const getItemKey = useCallback((index: number) => cards[index].id, [cards]);
  // The last committed mode and, in flow, the card ids of the rendered items (the DOM of that commit).
  const committed = useRef<{ windowed: boolean; ids: readonly string[] }>({ windowed, ids: [] });
  useLayoutEffect(() => {
    committed.current = { windowed, ids: windowed ? [] : cards.map((card) => card.id) };
  });
  // Crossing to 51 the window must not start empty (the virtualizer measures its scroller after the
  // render): seed it with the scroller's size and scroll position, so every mounted item stays mounted,
  // and with the flow items' sizes, so every card starts where it was. Read only while windowed.
  const scroller = windowed ? scrollRef.current : null;
  const crossing = windowed && !committed.current.windowed;
  const virtualizer = useVirtualizer({
    count: cards.length,
    enabled: windowed,
    // No flushSync from scroll and measure callbacks (React warns when one lands inside a commit, e.g. a
    // 50 / 51 crossing while scrolling): the window re-renders in the next task instead.
    useFlushSync: false,
    initialRect: scroller ? { width: scroller.offsetWidth, height: scroller.offsetHeight } : undefined,
    // Read by the virtualizer only while its measurements are empty: at the crossing (or a windowed mount).
    initialMeasurementsCache: crossing ? flowSizes(listRef.current, committed.current.ids) : NO_SIZES,
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => spec.estimatePx,
    gap: spec.gapPx,
    paddingStart: spec.startPx,
    paddingEnd: spec.endPx,
    overscan: OVERSCAN,
    rangeExtractor,
    getItemKey,
  });
  /** Index of the card whose item (this list's own li, not a list inside a card) holds `target`. */
  const ownedIndex = (target: EventTarget): number | undefined => {
    for (let node = target instanceof Node ? target : null; node && node !== scrollRef.current; node = node.parentNode) {
      if (node instanceof HTMLLIElement && listRef.current && node.parentElement === listRef.current) {
        const index = windowed ? Number(node.dataset.index) : Array.prototype.indexOf.call(listRef.current.children, node);
        return Number.isInteger(index) && index >= 0 ? index : undefined;
      }
    }
    return undefined;
  };
  // The held card (focused, or last pressed: a RowMenu trigger keeps the focus off itself) stays pinned
  // until the focus lands outside this list and outside its cards' portals (an open RowMenu): React
  // bubbles portal focus events here, a document listener (running after React's) sees every other one.
  const ownFocus = useRef(false);
  const hold = (target: EventTarget) => {
    const index = ownedIndex(target);
    if (index === undefined || !cards[index]) return;
    heldRef.current = cards[index].id;
    if (windowed) setFocusedId(cards[index].id);
  };
  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    ownFocus.current = true;
    hold(event.target);
  };
  useEffect(() => {
    const onFocusIn = () => {
      if (!ownFocus.current) {
        heldRef.current = null;
        if (stateRef.current !== null) setFocusedId(null);
      }
      ownFocus.current = false;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  const items = windowed
    ? virtualizer.getVirtualItems().map((item) => ({ index: item.index, start: item.start }))
    : cards.map((_card, index) => ({ index, start: undefined }));
  return (
    <div
      ref={scrollRef}
      data-part="cards"
      className={windowed ? spec.scrollWindow : spec.scrollAll}
      onFocus={onFocus}
      onPointerDown={(event) => hold(event.target)}
    >
      <ul
        ref={listRef}
        className={windowed ? LIST_WINDOW : spec.listAll}
        style={windowed ? { height: virtualizer.getTotalSize() } : undefined}
      >
        {items.map(({ index, start }) => {
          const card = cards[index];
          return windowed ? (
            <li
              key={card.id}
              ref={virtualizer.measureElement}
              data-index={index}
              aria-posinset={index + 1}
              aria-setsize={cards.length}
              className="absolute inset-x-ay-0 top-ay-0"
              style={{ transform: `translateY(${start ?? 0}px)` }}
            >
              {renderItem(card, index, "window")}
            </li>
          ) : (
            <li key={card.id}>{renderItem(card, index, "all")}</li>
          );
        })}
      </ul>
    </div>
  );
}
