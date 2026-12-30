import {
  KeyboardCode,
  type ClientRect,
  type DroppableContainer,
  type DroppableContainers,
  type KeyboardCoordinateGetter,
  type SensorContext,
  type UniqueIdentifier,
} from "@dnd-kit/core";

import { boardKeyboardCoordinates } from "@/lib/projects/board-dnd";

import type { BoardCard, BoardColumn, BoardMove } from "./types";

// dnd-kit plumbing of the Board (ALY-70.3, AC-04, BR-04). Internal, not in the barrel.
// - Keys: dnd-kit needs ids unique across every draggable and droppable, so cards and columns are prefixed
//   (a caller's column "todo" and card "todo" never collide).
// - Drop model (matches the prototype: a card dragged across columns stays dimmed in its own column and the
//   target column lights up): inside the card's own column the sortable list reorders (final index = the
//   hovered card's index; with the column itself under the card, the slot under its centre); in another
//   column the card takes the slot under its centre: before the first card whose centre lies below the
//   dragged card's centre, after the last card when there is none (the whole column is the drop target,
//   header and empty area included). Unrendered cards of a virtualized column count from their neighbours.
// - Keyboard (lib/projects/board-dnd for ←/→, composed with the slot moves below for ↑/↓): ←/→ jump to slot
//   0 of the previous / next column (columns only, as in v1); ↑/↓ step through the column's slots: one per
//   card in the own column, one before each card plus one after the last in another column. The dragged
//   card is placed by its centre (slots are read from centres), so cards of any height reach every slot.

const CARD_PREFIX = "card:";
const COLUMN_PREFIX = "column:";

export const cardKey = (id: string): string => `${CARD_PREFIX}${id}`;
export const columnKey = (id: string): string => `${COLUMN_PREFIX}${id}`;

/** The card or column behind a dnd-kit id. */
export function parseKey(key: UniqueIdentifier): { kind: "card" | "column"; id: string } | undefined {
  const text = String(key);
  if (text.startsWith(CARD_PREFIX)) return { kind: "card", id: text.slice(CARD_PREFIX.length) };
  if (text.startsWith(COLUMN_PREFIX)) return { kind: "column", id: text.slice(COLUMN_PREFIX.length) };
  return undefined;
}

/** dnd-kit `data` of the Board's droppables. */
export type BoardDropData =
  | { kind: "column"; columnId: string; /** Card keys in display order. */ items: readonly UniqueIdentifier[] }
  | { kind: "card"; columnId: string; cardId: string };

export function dropData(data: unknown): BoardDropData | undefined {
  if (typeof data !== "object" || data === null || !("kind" in data) || !("columnId" in data)) return undefined;
  if (typeof data.columnId !== "string") return undefined;
  if (data.kind === "card" && "cardId" in data && typeof data.cardId === "string") {
    return { kind: "card", columnId: data.columnId, cardId: data.cardId };
  }
  if (data.kind === "column" && "items" in data && Array.isArray(data.items)) {
    return { kind: "column", columnId: data.columnId, items: data.items };
  }
  return undefined;
}

export interface CardLocation<TCard extends BoardCard> {
  card: TCard;
  column: BoardColumn<TCard>;
  index: number;
}

export function locateCard<TCard extends BoardCard>(
  columns: readonly BoardColumn<TCard>[],
  id: string,
): CardLocation<TCard> | undefined {
  for (const column of columns) {
    const index = column.cards.findIndex((card) => card.id === id);
    if (index >= 0) return { card: column.cards[index], column, index };
  }
  return undefined;
}

type RectMap = SensorContext["droppableRects"];

const centerY = (rect: ClientRect) => rect.top + rect.height / 2;

/**
 * Slot of `dragged` among `items` (card keys, in order): the number of cards whose centre lies above its
 * centre. A card without a rect (not rendered in a virtualized column) counts like the next measured card
 * after it: above when that one is above (it is higher still), below otherwise or when none follows.
 */
export function insertionIndex(items: readonly UniqueIdentifier[], rects: RectMap, dragged: ClientRect): number {
  let count = 0;
  let nextAbove = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const rect = rects.get(items[index]);
    if (rect) nextAbove = centerY(rect) < centerY(dragged);
    if (nextAbove) count += 1;
  }
  return count;
}

/**
 * The move a drop makes, or null for no move (no target, or back at its own place). `insertAt` is the slot
 * of the dragged card among the column's other cards, read from centres (see insertionIndex): the index in
 * another column, and in the own column when the column itself (not a card) is under the card (a very tall
 * card, the empty area). Over a card of the own column, the sortable index of that card.
 */
export function resolveDrop<TCard extends BoardCard>(
  columns: readonly BoardColumn<TCard>[],
  cardId: string,
  over: BoardDropData | undefined,
  insertAt: (column: BoardColumn<TCard>) => number,
): BoardMove | null {
  const origin = locateCard(columns, cardId);
  const target = over ? columns.find((column) => column.id === over.columnId) : undefined;
  if (!origin || !over || !target) return null;
  if (target !== origin.column) return { id: cardId, toColumn: target.id, toIndex: insertAt(target) };
  const toIndex = over.kind === "card" ? target.cards.findIndex((card) => card.id === over.cardId) : insertAt(target);
  return toIndex < 0 || toIndex === origin.index ? null : { id: cardId, toColumn: target.id, toIndex };
}

/** A DroppableContainers map holding only some containers (dnd-kit's own class is not exported). */
class ContainerSubset extends Map<UniqueIdentifier, DroppableContainer> {
  get(id: UniqueIdentifier | null | undefined): DroppableContainer | undefined {
    return id == null ? undefined : super.get(id);
  }
  toArray(): DroppableContainer[] {
    return Array.from(this.values());
  }
  getEnabled(): DroppableContainer[] {
    return this.toArray().filter((container) => !container.disabled);
  }
  getNodeFor(id: UniqueIdentifier | null | undefined): HTMLElement | undefined {
    return this.get(id)?.node.current ?? undefined;
  }
}

function columnsOnly(containers: DroppableContainers): DroppableContainers {
  const subset = new ContainerSubset();
  for (const container of containers.getEnabled()) {
    if (dropData(container.data.current)?.kind === "column") subset.set(container.id, container);
  }
  return subset;
}

/** Top-left of the dragged card (dnd-kit's Coordinates type is not exported by the package). */
interface Coordinates {
  x: number;
  y: number;
}

/** Distance between the dragged card's centre and a card's centre when it targets the slot just before
 *  (-) or just after (+) that card: slots are read from centres (insertionIndex counts strictly above). */
const SLOT_STEP = 1;

/** Coordinates that put the dragged card's centre at height `y`, its left edge at `x`. */
const centredAt = (x: number, y: number, dragged: ClientRect): Coordinates => ({ x, y: y - dragged.height / 2 });

/**
 * ↑/↓: the previous / next slot of the column under the dragged card, read from centres whatever the card
 * heights (and whether a card or the column itself is `over`). Slots are counted among the column's other
 * cards (insertionIndex): in another column one before each card and one after the last; in the own column
 * the dragged card's final index. Placement: in another column one step above a card's centre ("before
 * it") or one step below the last card's centre ("after it"); in the own column on the centre of the card
 * now at that index (the sortable `over`), one step past it in the direction of the move.
 */
function slotCoordinates(event: KeyboardEvent, context: SensorContext): Coordinates | undefined {
  event.preventDefault();
  const { active, collisionRect, droppableRects, droppableContainers, over } = context;
  const activeData = dropData(active?.data.current);
  const overData = dropData(over?.data.current);
  if (!active || !collisionRect || activeData?.kind !== "card" || !overData) return undefined;
  const column = dropData(droppableContainers.get(columnKey(overData.columnId))?.data.current);
  if (column?.kind !== "column") return undefined;
  const { items } = column;
  const own = overData.columnId === activeData.columnId;
  const others = own ? items.filter((key) => key !== active.id) : items;
  const step = event.code === KeyboardCode.Down ? 1 : -1;
  const next = insertionIndex(others, droppableRects, collisionRect) + step;
  if (next < 0 || next > others.length) return undefined;
  if (own) {
    const origin = items.indexOf(active.id);
    const target = droppableRects.get(items[next]);
    const nudge = next < origin ? -SLOT_STEP : next > origin ? SLOT_STEP : 0;
    return target ? centredAt(target.left, centerY(target) + nudge, collisionRect) : undefined;
  }
  if (next < others.length) {
    const before = droppableRects.get(others[next]);
    return before ? centredAt(before.left, centerY(before) - SLOT_STEP, collisionRect) : undefined;
  }
  const last = droppableRects.get(others[others.length - 1]);
  return last ? centredAt(last.left, centerY(last) + SLOT_STEP, collisionRect) : undefined;
}

/**
 * ←/→: the lib's column move over the column droppables only. The lib puts the card near the column's top;
 * slots are read from centres, so a card taller than the first card would already count past it: its
 * centre is raised to one step above the first card's centre (slot 0).
 */
function columnCoordinates(event: KeyboardEvent, args: Parameters<KeyboardCoordinateGetter>[1]): Coordinates | undefined {
  const columns = columnsOnly(args.context.droppableContainers);
  const target = boardKeyboardCoordinates(event, { ...args, context: { ...args.context, droppableContainers: columns } });
  const { collisionRect, droppableRects } = args.context;
  if (!target || !collisionRect) return undefined;
  const centreX = target.x + collisionRect.width / 2;
  const column = columns.getEnabled().find((container) => {
    const rect = droppableRects.get(container.id);
    return rect !== undefined && centreX >= rect.left && centreX <= rect.left + rect.width;
  });
  const data = dropData(column?.data.current);
  const first = data?.kind === "column" && data.items.length > 0 ? droppableRects.get(data.items[0]) : undefined;
  if (!first) return target;
  return { x: target.x, y: Math.min(target.y, centredAt(target.x, centerY(first) - SLOT_STEP, collisionRect).y) };
}

/** ←/→ move between columns (lib, over the column droppables only); ↑/↓ step through the column's slots. */
export const boardSortableKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  switch (event.code) {
    case KeyboardCode.Left:
    case KeyboardCode.Right:
      return columnCoordinates(event, args);
    case KeyboardCode.Up:
    case KeyboardCode.Down:
      return slotCoordinates(event, args.context);
    default:
      return undefined;
  }
};
