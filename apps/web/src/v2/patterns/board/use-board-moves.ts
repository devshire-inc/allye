import { useCallback, useMemo, useState } from "react";

import { cleanUserText, isUserError } from "@v2/ui/errors/to-user-error";

import { attempt } from "../shared/caller";
import { locateCard } from "./dnd";
import type { BoardCanDrop, BoardCard, BoardColumn, BoardMove } from "./types";

// Move commits of the Board (ALY-70.3, AC-04, AC-13, BR-03, BR-08). Internal, not in the barrel; the drag
// (Board) and the mobile "Move to…" action (ALY-70.4) both commit through it.
// - `shown` = the caller's columns with every pending move applied, in order (the optimistic order). Each
//   move leaves the list when its own promise settles: resolved, the caller's columns carry it; rejected,
//   the card goes back to where the remaining moves put it (its origin when none is left), so the latest
//   pending intent for a card wins. Re-applying a move the caller already applied is a no-op (BR-03).
// - Rejections are announced through `notice` (the Board's own live region), never with Board copy: the
//   caller's canDrop reason or the title of the caller's UserError, cleaned at this seam (cleanUserText:
//   each run of control characters replaced by one space, trimmed, capped at 300 characters). Nothing is
//   announced when nothing is left after cleaning (no generic title), nor for any other rejection value;
//   reading a hostile value never throws out of here (the card still returns).
// - A card the caller cannot drag (`canDrag` false, or a throw) is never committed; a canDrop that throws
//   rejects without a reason (shared/caller.ts).

interface PendingMove {
  move: BoardMove;
}

/** What a commit did: whether onMove took the move, and whether the move ended up done. */
export interface BoardCommit {
  taken: boolean;
  done: Promise<boolean>;
}
const REFUSED: BoardCommit = { taken: false, done: Promise.resolve(false) };
const TAKEN: BoardCommit = { taken: true, done: Promise.resolve(true) };

/** One announcement; `id` changes on every notice, so the same text is announced again. */
export interface BoardNotice {
  id: number;
  text: string;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";
}

/** Applies one move: the card leaves its column and lands at `toIndex` (clamped) of `toColumn`. */
export function applyMove<TCard extends BoardCard>(
  columns: readonly BoardColumn<TCard>[],
  move: BoardMove,
): readonly BoardColumn<TCard>[] {
  const origin = locateCard(columns, move.id);
  if (!origin || !columns.some((column) => column.id === move.toColumn)) return columns;
  return columns.map((column) => {
    let cards = column.cards;
    if (column === origin.column) cards = cards.filter((card) => card.id !== move.id);
    if (column.id === move.toColumn) {
      const next = [...cards];
      next.splice(Math.min(Math.max(move.toIndex, 0), next.length), 0, origin.card);
      cards = next;
    }
    return cards === column.cards ? column : { ...column, cards };
  });
}

interface UseBoardMovesArgs<TCard extends BoardCard> {
  columns: readonly BoardColumn<TCard>[];
  onMove: (move: BoardMove) => void | Promise<unknown>;
  canDrop?: BoardCanDrop<TCard>;
  canDrag?: (card: TCard) => boolean;
  /** Called when a pending move rejects, just before its card goes back. */
  onReturn?: (cardId: string) => void;
}

export function useBoardMoves<TCard extends BoardCard>({
  columns,
  onMove,
  canDrop,
  canDrag,
  onReturn,
}: UseBoardMovesArgs<TCard>) {
  const [pending, setPending] = useState<readonly PendingMove[]>([]);
  const [notice, setNotice] = useState<BoardNotice | null>(null);
  const shown = useMemo(() => pending.reduce((acc, entry) => applyMove(acc, entry.move), columns), [columns, pending]);

  const announce = useCallback((text: string) => {
    if (text) setNotice((current) => ({ id: (current?.id ?? 0) + 1, text }));
  }, []);
  const clearNotice = useCallback(() => setNotice(null), []);

  /** undefined = the column accepts the card; a string = rejected, with the cleaned reason ("" = none). */
  const rejection = useCallback(
    (card: TCard, column: BoardColumn<TCard>): string | undefined => {
      const verdict: unknown = attempt<unknown>(() => (canDrop ? canDrop(card, column) : true), false);
      if (verdict === true) return undefined;
      return (typeof verdict === "string" ? cleanUserText(verdict) : undefined) ?? "";
    },
    [canDrop],
  );

  /** Whether the caller lets the card move (canDrag; a throw = no). */
  const canMove = useCallback((card: TCard) => attempt(() => canDrag?.(card) !== false, false), [canDrag]);

  /** Announces the title of a UserError rejection; anything else (or a value that throws when read) says
   *  nothing. Never throws: the card return does not depend on it. */
  const fail = useCallback(
    (error: unknown) => {
      try {
        const title = isUserError(error) ? cleanUserText(error.title) : undefined;
        if (title) announce(title);
      } catch {
        // A hostile value (throwing getter, proxy): nothing to announce.
      }
    },
    [announce],
  );

  /**
   * Commits a move made on `shown`: checks canDrag and canDrop (other columns only), calls onMove, tracks
   * its promise. `taken` = onMove took the move (returned, or returned a promise); `done` resolves true
   * once it succeeded (at once without a promise), false when it was refused or rejected. Reading the
   * result (a throwing `then` getter) is inside the same guard as the call: a hostile value is a refusal.
   */
  const commit = useCallback(
    (move: BoardMove): BoardCommit => {
      const origin = locateCard(shown, move.id);
      const target = shown.find((column) => column.id === move.toColumn);
      if (!origin || !target || !canMove(origin.card)) return REFUSED;
      if (target !== origin.column) {
        const reason = rejection(origin.card, target);
        if (reason !== undefined) {
          announce(reason);
          return REFUSED;
        }
      }
      let request: Promise<unknown> | undefined;
      try {
        const result = onMove(move);
        if (isThenable(result)) request = Promise.resolve(result);
      } catch (error) {
        fail(error);
        return REFUSED;
      }
      if (!request) return TAKEN;
      const entry: PendingMove = { move };
      setPending((list) => [...list, entry]);
      const settle = () => setPending((list) => list.filter((item) => item !== entry));
      const done = request.then(
        () => {
          settle();
          return true;
        },
        (error: unknown) => {
          // settle() only schedules the re-render: onReturn still sees the card where it was dropped.
          settle();
          attempt(() => onReturn?.(move.id), undefined);
          fail(error);
          return false;
        },
      );
      return { taken: true, done };
    },
    [shown, canMove, rejection, announce, fail, onMove, onReturn],
  );

  return { shown, commit, rejection, canMove, announce, notice, clearNotice };
}

/** What both Board layouts share: the optimistic columns, the commit path, rejections and the notice. */
export type BoardMoves<TCard extends BoardCard> = ReturnType<typeof useBoardMoves<TCard>>;
