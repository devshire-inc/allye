import type { ReactNode } from "react";

import type { PillTone } from "@v2/ui";

// Board contract (ALY-70.3/70.4, contract C6, AC-04, AC-05, AC-06, AC-13, BR-03, BR-04, BR-08).
// Presentational (D-03): the caller owns the data, decides where a card may go (`canDrop`) and persists the
// move (`onMove`), keeping its existing optimistic update and invalidation (BR-03). Generic over the card
// type: one Board serves specs, tasks and todos.

/** The minimum a card needs: a stable id, unique across the whole board. */
export interface BoardCard {
  id: string;
}

export interface BoardColumn<TCard extends BoardCard = BoardCard> {
  /** Stable id, unique across the board; `onMove` reports it as `toColumn`. */
  id: string;
  /** Caller text, cleaned like every caller string; not a string = the neutral "Column". */
  title: string;
  /** Header dot and the status bar of every card shown in the column. Omitted = neither. */
  tone?: PillTone;
  /** Cards in display order. */
  cards: readonly TCard[];
}

/** A real move: `toIndex` is the card's final index in `toColumn`, counted after it left its origin. */
export interface BoardMove {
  id: string;
  toColumn: string;
  toIndex: number;
}

/** Where `renderCard` output is shown: in its column, as the dimmed source of a drag, or in the drag overlay. */
export type BoardCardState = "idle" | "dragging" | "overlay";

export interface BoardCardContext {
  /** Column the card is shown in (the optimistic one while a move is pending). */
  columnId: string;
  index: number;
  state: BoardCardState;
}

/** Card frame border: `danger` is the prototype's blocked card (red border). */
export type BoardCardBorder = "default" | "danger";

/**
 * `true` lets the card into `column`; a string rejects the drop and is that rejection's reason, shown in the
 * column while the card hovers it and announced on drop (the caller's copy: the Board builds none).
 */
export type BoardCanDrop<TCard extends BoardCard> = (card: TCard, column: BoardColumn<TCard>) => true | string;

/**
 * Caller callbacks and strings meet a safe seam: a callback that throws falls back (canDrop: rejected
 * without a reason; canDrag: the card cannot move; labels: the neutral default) and every string is cleaned
 * like a UserError string. `renderCard` is the caller's own render.
 */
export interface BoardRenderProps<TCard extends BoardCard> {
  columns: readonly BoardColumn<TCard>[];
  /**
   * Body of a card; the Board draws the frame (padding, radius, border, status bar).
   * The Board guards only the synchronous call (a throw renders an empty body in the frame): a component
   * returned here that throws while React renders it (or in its effects) is outside that guard and takes
   * the screen down to the nearest error boundary. Card bodies built from components must bring their own
   * error boundary.
   */
  renderCard: (card: TCard, context: BoardCardContext) => ReactNode;
  /**
   * Called once per real drop (mouse, touch or keyboard); never on cancel or on a drop back at the card's
   * own place. Return the caller's promise (e.g. `mutateAsync`) to keep the dropped order on screen while it
   * is pending; the promise must settle (time the request out): a promise that never settles keeps the
   * optimistic order forever. Any rejection (or throw) returns the card to its origin; a rejection with the
   * caller's `UserError` (ALY-69 `toUserError`) also announces its title. Other rejections announce nothing.
   * Pending moves apply in order and settle independently: when one rejects, the others stay applied, so
   * the latest pending intent for a card wins. The announcement is for screen readers only (a live
   * region): screens keep their `notifyError` toast for sighted users.
   * Below md the card's RowMenu "Move to" items call it too, with `toIndex` = the end of the target column.
   */
  onMove: (move: BoardMove) => void | Promise<unknown>;
  /** Consulted for every column other than the card's own (the card may always be reordered in place).
   *  Omitted = every column accepts every card. */
  canDrop?: BoardCanDrop<TCard>;
  /** Announcement noun ("Task", "Spec"): "Picked up Task ALY-7.1 · Title." */
  cardNoun: string;
  /** Spoken name of a card in the drag announcements ("ALY-7.1 · Title"), never an internal id. */
  describeCard: (card: TCard) => string;
  /**
   * `false` = the card cannot be picked up (mouse, touch or keyboard) nor moved in place; it still opens
   * and other cards can be dropped around it. Permission parity: pass the caller's update right
   * (`@v2/access`), as v1 cards disable dragging without it. Omitted = every card drags.
   */
  canDrag?: (card: TCard) => boolean;
  /** Click or Enter on the card itself (not on a control inside it, not while it is dragged). Omitted =
   *  cards only drag. */
  onOpen?: (card: TCard) => void;
  /** Card frame border per card (default `default`). */
  cardBorder?: (card: TCard) => BoardCardBorder;
  /** Text of an empty column's drop zone (default "Drop cards here"). */
  emptyLabel?: string;
  /** Below md: accessible name of the column switcher (default "Columns"). */
  columnSwitcherLabel?: string;
  /** Below md: label of a card's RowMenu item moving it to `column` (default "Move to <title>"). */
  moveToLabel?: (column: BoardColumn<TCard>) => string;
  /** Below md: accessible name of a card's RowMenu button; pass one per card (default: the RowMenu's own,
   *  the same for every card). */
  cardMenuLabel?: (card: TCard) => string;
  /** Below md: text of an empty column (default "No cards in this column"). */
  mobileEmptyLabel?: string;
  /**
   * Below md: announced in the Board's live region once a "Move to" move is done ("ALY-7.1 moved to Done"):
   * when onMove's promise resolves, or at once without a promise; never for a move that comes back (the
   * caller's UserError title is announced then). The caller's copy only: omitted (or not a string) =
   * nothing is announced (the switcher counts change and the focus goes to the target column's tab).
   */
  movedAnnouncement?: (card: TCard, column: BoardColumn<TCard>) => string;
  /**
   * `true` forces the below-md layout (column switcher and "Move to" menus) at any width, for screens whose own
   * mobile breakpoint is wider than md. Omitted or `false` = the Board's md media query decides.
   */
  compact?: boolean;
}
