import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { cva } from "class-variance-authority";
import { useId, useMemo, type ReactNode } from "react";

import { Card } from "@v2/ui";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";

import { borderOf } from "./card-border";
import { CardList } from "./CardList";
import { SortableCard } from "./CardView";
import { columnTitle } from "./column-title";
import { cardKey, columnKey, type BoardDropData } from "./dnd";
import type { BoardCard, BoardCardBorder, BoardCardContext, BoardColumn } from "./types";

// Board column (ALY-70.3, D-06): a droppable panel holding one sortable list. Prototype P-Tasks column:
// padding 8, gap 8, radius 16, p background, b border; drag-over `inset 0 0 0 2px` accent; header padding
// 4 6 8, gap 8, 8px tone dot, mono 12 bold title, mono 11 count pill (padding 0 7, r background, m text);
// the cards scroll inside the column (gap 8); an empty column shows a dashed b2 drop zone (padding 18 8,
// radius 12, 12px m text). Normalized: count padding 7 -> 6, zone padding 18 -> 16; the column's
// box-shadow transition (.15s) is dropped (BR-06 animates transform and opacity only). Dot tokens: the Pill
// dot map (PILL_TONE_BG); the count stays a token span (Badge's count variant is the accent notification
// counter: bold 10px on accent, capped at 99+). Added (no prototype state): a column rejecting the dragged
// card (`canDrop` reason) shows a red ring and the reason. The card list insets 4 into the column padding,
// so the focus rings of the cards are not clipped by the scrolling list. The title is caller text
// (column-title.ts: cleaned; not a string = the neutral title, never a render error).
// The cards are a CardList (virtualized above 50 cards, AC-05). The SortableContext and the column's
// droppable data keep every card key, rendered or not; a virtualized column keeps the dragged card, the
// slots around the hovered card and a card getting the focus back mounted (`pinned`; dnd.ts reads
// unmeasured cards from their measured neighbours).
// Deep imports: @v2/ui/pill-tone (PILL_TONE_BG).

export type ColumnDrop = "none" | "over" | "blocked";

const panel = cva("min-h-ay-0 gap-ay-8 p-ay-8", {
  variants: {
    drop: {
      none: "",
      over: "ring-2 ring-inset ring-ay-a",
      blocked: "ring-2 ring-inset ring-ay-red",
    },
  },
});

const dot = cva("size-ay-8 shrink-0 rounded-ay-pill", { variants: { tone: PILL_TONE_BG } });

export interface ColumnViewProps<TCard extends BoardCard> {
  column: BoardColumn<TCard>;
  drop: ColumnDrop;
  /** Shown while `drop` is `blocked` (the caller's canDrop reason, cleaned). */
  reason?: string;
  pinned: ColumnPins;
  emptyLabel: string;
  motion: "full" | "reduce";
  renderCard: (card: TCard, context: BoardCardContext) => ReactNode;
  onOpen?: (card: TCard) => void;
  /** The caller's canDrag through the safe seam (use-board-moves canMove). */
  canMove: (card: TCard) => boolean;
  cardBorder?: (card: TCard) => BoardCardBorder;
}

/** Cards a virtualized column keeps mounted during a drag (CardList `pinned`). */
export interface ColumnPins {
  /** The dragged card. */
  active?: string;
  /** The hovered card: it and the two slots on each side stay mounted. */
  over?: string;
  /** A card getting the keyboard focus back. */
  focus?: string;
}

/** How many cards on each side of the hovered card stay mounted (the next ↑/↓ slot is always measured). */
const OVER_REACH = 2;

function pinnedIds<TCard extends BoardCard>(cards: readonly TCard[], pins: ColumnPins): string[] {
  const ids: string[] = [];
  if (pins.active) ids.push(pins.active);
  if (pins.focus) ids.push(pins.focus);
  const over = pins.over === undefined ? -1 : cards.findIndex((card) => card.id === pins.over);
  if (over >= 0) {
    for (let index = over - OVER_REACH; index <= over + OVER_REACH; index += 1) {
      const card = cards[index];
      if (card) ids.push(card.id);
    }
  }
  return ids;
}

export function ColumnView<TCard extends BoardCard>({
  column,
  drop,
  reason,
  pinned,
  emptyLabel,
  motion,
  renderCard,
  onOpen,
  canMove,
  cardBorder,
}: ColumnViewProps<TCard>) {
  const titleId = useId();
  const items = useMemo(() => column.cards.map((card) => cardKey(card.id)), [column.cards]);
  const { active, over, focus } = pinned;
  const pins = useMemo(() => pinnedIds(column.cards, { active, over, focus }), [column.cards, active, over, focus]);
  const data: BoardDropData = { kind: "column", columnId: column.id, items };
  const { setNodeRef } = useDroppable({ id: columnKey(column.id), data });
  return (
    <Card
      ref={setNodeRef}
      role="group"
      aria-labelledby={titleId}
      data-part="column"
      data-drop={drop}
      padding="0"
      gap="0"
      className={panel({ drop })}
    >
      <div data-part="header" className="flex items-center gap-ay-8 px-ay-6 pb-ay-8 pt-ay-4">
        {column.tone ? <span aria-hidden="true" data-part="dot" className={dot({ tone: column.tone })} /> : null}
        <span id={titleId} className="min-w-ay-0 truncate font-mono text-ay-sm font-bold text-ay-t">
          {columnTitle(column)}
        </span>
        <span data-part="count" className="shrink-0 rounded-ay-pill bg-ay-r px-ay-6 font-mono text-ay-xs text-ay-m">
          {column.cards.length}
        </span>
      </div>
      {drop === "blocked" && reason ? (
        <p data-part="reason" className="m-ay-0 px-ay-6 text-ay-sm text-ay-red">
          {reason}
        </p>
      ) : null}
      {column.cards.length > 0 ? (
        <SortableContext id={columnKey(column.id)} items={items} strategy={verticalListSortingStrategy}>
          <CardList
            layout="desktop"
            cards={column.cards}
            pinned={pins}
            renderItem={(card, index) => (
              <SortableCard
                card={card}
                columnId={column.id}
                index={index}
                tone={column.tone}
                border={borderOf(cardBorder, card)}
                drag={canMove(card) ? "enabled" : "disabled"}
                motion={motion}
                renderCard={renderCard}
                onOpen={onOpen}
              />
            )}
          />
        </SortableContext>
      ) : (
        <Card tone="dashed" padding="0" gap="0" data-part="empty" className="rounded-ay-12 px-ay-8 py-ay-16 text-center text-ay-sm text-ay-m">
          {emptyLabel}
        </Card>
      )}
    </Card>
  );
}
