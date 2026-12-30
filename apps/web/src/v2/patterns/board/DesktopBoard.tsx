import {
  DndContext,
  DragOverlay,
  useDndContext,
  type Announcements,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UseDndContextReturnValue,
} from "@dnd-kit/core";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
  type HTMLAttributes,
  type MutableRefObject,
} from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { boardCollisionDetection } from "@/lib/projects/board-dnd";
import { boardAnnouncements } from "@/lib/projects/dnd-announcements";
import { cn } from "@v2/ui/cn";

import { attempt, callerText } from "../shared/caller";
import { borderOf } from "./card-border";
import { CardFrame } from "./CardView";
import { ColumnView, type ColumnDrop } from "./ColumnView";
import { cardKey, dropData, insertionIndex, locateCard, parseKey, resolveDrop } from "./dnd";
import { NoticeRegion } from "./NoticeRegion";
import { useBoardSensors } from "./sensors";
import type { BoardCard, BoardColumn, BoardRenderProps } from "./types";
import type { BoardMoves } from "./use-board-moves";
import { useCardRefocus } from "./use-card-refocus";

// Desktop Board (ALY-70.3, ALY-70.4, AC-04, AC-05, AC-13, BR-04, D-06): the drag-and-drop board at md and up.
// Prototype P-Tasks: one equal grid column per board column (repeat(N, minmax(0, 1fr))), gap 12, padding
// 0 24 20, filling its parent's height (flex 1, min-height 0); columns in ColumnView, cards in CardView.
// Drag (dnd-kit): mouse, touch and keyboard sensors (sensors.ts), the drop and keyboard model of dnd.ts,
// the lib collision detection and announcements (cards and columns by the caller's names, rejected columns
// "(not allowed)"); dnd-kit's default screen-reader instructions (the lib's v1 text says rejected columns
// are skipped, which is not the case here: they are reachable so the drop can report the reason). The
// dragged card follows the pointer in a DragOverlay (no drop animation: the prototype has none) while its
// source stays dimmed in place.
// The prototype's own-place hover right after a pick-up is not announced: dnd-kit reports it in the same
// frame as the pick-up, so "Picked up …" would never be heard.
// A rejected move returns its card (use-board-moves.ts) as a new element: it gets the keyboard focus back
// when it had it (use-card-refocus.ts: never over a focus moved elsewhere), and stays mounted for that in
// a virtualized column (ColumnView `pinned`).
// Virtualized columns (> 50 cards, CardList.tsx) keep the dragged card and the slots around the hovered
// card mounted, so the keyboard always finds the next slot measured. The Board does not scroll a list
// itself: in browsers dnd-kit 6.3.1 scrolls the hovered card's scrollable ancestors and re-measures;
// jsdom cannot show it (no CSS: nothing is scrollable), so that part needs the manual gallery check.

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

type RectMap = UseDndContextReturnValue["droppableRects"];

/** Keeps the latest dnd-kit context for the handlers: measured droppable rects (the drop handler gets
 *  none) and the draggable nodes (focus return). */
function DndProbe({ target }: { target: MutableRefObject<UseDndContextReturnValue | null> }) {
  const context = useDndContext();
  useLayoutEffect(() => {
    target.current = context;
  });
  return null;
}

/** The card's mounted element (dnd-kit's draggable node). */
function cardNode(dnd: MutableRefObject<UseDndContextReturnValue | null>, cardId: string): HTMLElement | null {
  return dnd.current?.draggableNodes.get(cardKey(cardId))?.node.current ?? null;
}

interface DragState {
  cardId: string;
  overColumnId: string | null;
  /** The hovered card, when the drag is over a card (virtualized columns keep its neighbours mounted). */
  overCardId: string | null;
}

export interface DesktopBoardProps<TCard extends BoardCard>
  extends Pick<BoardRenderProps<TCard>, "renderCard" | "cardNoun" | "describeCard" | "onOpen" | "cardBorder"> {
  moves: BoardMoves<TCard>;
  emptyLabel: string;
  /** Set by this layout: gives a returning card its focus back (called by the move hook on a rejection). */
  returnFocus: MutableRefObject<((cardId: string) => void) | null>;
  rootRef: ForwardedRef<HTMLDivElement>;
  rootProps: Omit<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML">;
}

/** The slot of `dragged` among the column's cards other than `cardId` (the dragged card itself). */
function slotIn<TCard extends BoardCard>(column: BoardColumn<TCard>, cardId: string, rects: RectMap, dragged: DOMRectLike) {
  return insertionIndex(
    column.cards.filter((card) => card.id !== cardId).map((card) => cardKey(card.id)),
    rects,
    dragged,
  );
}

type DOMRectLike = Parameters<typeof insertionIndex>[2];

export function DesktopBoard<TCard extends BoardCard>({
  moves,
  renderCard,
  cardNoun,
  describeCard,
  onOpen,
  cardBorder,
  emptyLabel,
  returnFocus,
  rootRef,
  rootProps,
}: DesktopBoardProps<TCard>) {
  const { shown, commit, rejection, canMove, notice, clearNotice } = moves;
  const dnd = useRef<UseDndContextReturnValue | null>(null);
  // A moved or returning card is a new element in its list: it gets the focus back if it had it
  // (use-card-refocus.ts: at once or after one retry, never over a focus the user moved elsewhere).
  const { target: refocus, request: requestRefocus } = useCardRefocus(
    (cardId) => cardNode(dnd, cardId),
    (cardId) => locateCard(shown, cardId) !== undefined,
    shown,
  );
  const onReturn = useCallback(
    (cardId: string) => {
      const node = cardNode(dnd, cardId);
      if (node && node === document.activeElement) requestRefocus(cardId);
    },
    [requestRefocus],
  );
  useLayoutEffect(() => {
    returnFocus.current = onReturn;
    return () => {
      if (returnFocus.current === onReturn) returnFocus.current = null;
    };
  }, [returnFocus, onReturn]);
  const sensors = useBoardSensors();
  const motion = useMediaQuery(REDUCED_MOTION_QUERY) ? "reduce" : "full";
  const [drag, setDrag] = useState<DragState | null>(null);
  /** Whether the current drag has hovered anything but the card's own place (announcements). */
  const hovered = useRef(false);
  const active = drag ? locateCard(shown, drag.cardId) : undefined;

  const noun = useMemo(() => callerText(() => cardNoun, "Card"), [cardNoun]);
  const announcements = useMemo(() => {
    const cards = new Map<string, { card: TCard; column: BoardColumn<TCard> }>();
    for (const column of shown) for (const card of column.cards) cards.set(card.id, { card, column });
    const columnOf = (key: string | number) => {
      const parsed = parseKey(key);
      if (parsed?.kind === "card") return cards.get(parsed.id)?.column;
      return parsed ? shown.find((column) => column.id === parsed.id) : undefined;
    };
    const cardOf = (key: string | number) => {
      const parsed = parseKey(key);
      return parsed?.kind === "card" ? cards.get(parsed.id) : undefined;
    };
    const lib = boardAnnouncements({
      noun,
      describeItem: (key) => {
        const found = cardOf(key);
        return found ? callerText(() => describeCard(found.card), "") : "";
      },
      describeColumn: (key) => callerText(() => columnOf(key)?.title, ""),
      canDrop: (itemKey, overKey) => {
        const found = cardOf(itemKey);
        const column = columnOf(overKey);
        return !found || !column || column === found.column || rejection(found.card, column) === undefined;
      },
    });
    return {
      ...lib,
      // dnd-kit reports the card over its own place in the same frame as the pick-up: announcing it would
      // replace "Picked up …". Skipped until the card has hovered anything else.
      onDragOver: (event) => {
        if (!hovered.current && event.over?.id === event.active.id) return undefined;
        hovered.current = true;
        return lib.onDragOver(event);
      },
    } satisfies Announcements;
  }, [shown, noun, describeCard, rejection]);

  const onDragStart = ({ active: dragged }: DragStartEvent) => {
    const data = dropData(dragged.data.current);
    if (data?.kind !== "card") return;
    hovered.current = false;
    clearNotice();
    setDrag({ cardId: data.cardId, overColumnId: data.columnId, overCardId: data.cardId });
  };

  const onDragOver = ({ over }: DragOverEvent) => {
    const data = dropData(over?.data.current);
    const overCardId = data?.kind === "card" ? data.cardId : null;
    setDrag((current) => (current ? { ...current, overColumnId: data?.columnId ?? null, overCardId } : current));
  };

  const onDragEnd = ({ active: dragged, over }: DragEndEvent) => {
    setDrag(null);
    const data = dropData(dragged.data.current);
    if (data?.kind !== "card") return;
    const draggedRect = dragged.rect.current.translated;
    const rects = dnd.current?.droppableRects;
    const move = resolveDrop(shown, data.cardId, dropData(over?.data.current), (column) =>
      draggedRect && rects ? slotIn(column, data.cardId, rects, draggedRect) : column.cards.length,
    );
    if (!move) return;
    // A keyboard drop moves a focused card: it becomes a new element in its target list, kept mounted
    // there (virtualized) until it has the focus again (dnd-kit's own restore cannot find a removed node).
    const node = cardNode(dnd, data.cardId);
    const hadFocus = node !== null && node === document.activeElement;
    if (commit(move).taken && hadFocus) requestRefocus(data.cardId);
  };

  const dropOf = (column: BoardColumn<TCard>): { drop: ColumnDrop; reason?: string } => {
    if (!drag || drag.overColumnId !== column.id) return { drop: "none" };
    if (!active || column === active.column) return { drop: "over" };
    const reason = rejection(active.card, column);
    return reason === undefined ? { drop: "over" } : { drop: "blocked", reason };
  };

  const { className, ...rest } = rootProps;
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={boardCollisionDetection}
      accessibility={{ announcements }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={() => setDrag(null)}
    >
      <DndProbe target={dnd} />
      <div
        ref={rootRef}
        {...rest}
        className={cn("grid min-h-ay-0 flex-1 grid-flow-col auto-cols-fr gap-ay-12 px-ay-24 pb-ay-20", className)}
      >
        {shown.map((column) => (
          <ColumnView
            key={column.id}
            column={column}
            {...dropOf(column)}
            pinned={{ active: drag?.cardId, over: drag?.overCardId ?? undefined, focus: refocus ?? undefined }}
            emptyLabel={emptyLabel}
            motion={motion}
            renderCard={renderCard}
            onOpen={onOpen}
            canMove={canMove}
            cardBorder={cardBorder}
          />
        ))}
        <DragOverlay dropAnimation={null}>
          {active ? (
            <CardFrame
              aria-hidden="true"
              state="overlay"
              drag="disabled"
              border={borderOf(cardBorder, active.card)}
              tone={active.column.tone}
            >
              {attempt(() => renderCard(active.card, { columnId: active.column.id, index: active.index, state: "overlay" }), null)}
            </CardFrame>
          ) : null}
        </DragOverlay>
        <NoticeRegion notice={notice} />
      </div>
    </DndContext>
  );
}
