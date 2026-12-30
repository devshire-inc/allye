import { forwardRef, useCallback, useRef, type ForwardedRef, type HTMLAttributes, type Ref } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { callerText } from "../shared/caller";
import { DesktopBoard } from "./DesktopBoard";
import { MobileBoard } from "./MobileBoard";
import type { BoardCard, BoardRenderProps } from "./types";
import { useBoardMoves } from "./use-board-moves";

// Board (ALY-70.3, ALY-70.4, AC-04, AC-05, AC-06, AC-13, BR-03, BR-04, BR-07, BR-08, D-06, D-07, contract C6):
// the kanban board of specs, tasks and todos. At md and up the drag-and-drop board (DesktopBoard.tsx); below
// md one column at a time with a column switcher and a "Move to" RowMenu per card (MobileBoard.tsx, BR-04).
// Both layouts read one move state (use-board-moves.ts: optimistic order, canDrop / canDrag, rollback,
// notice), owned here, so a pending move survives an md crossing. Columns over 50 cards are virtualized in
// both layouts (CardList.tsx). Caller callbacks and strings go through shared/caller.ts (never a throw in render).
// Deep imports of the board folder: @v2/ui/cn, @v2/ui/focus, @v2/ui/pill-tone (PILL_TONE_BG),
// @v2/ui/errors/to-user-error (isUserError, cleanUserText), @v2/tokens/scales (DURATIONS_MS, EASING,
// MD_MEDIA_QUERY).

export type BoardProps<TCard extends BoardCard> = BoardRenderProps<TCard> &
  Omit<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML">;

const DEFAULT_EMPTY = "Drop cards here";
const DEFAULT_SWITCHER = "Columns";
const DEFAULT_MOBILE_EMPTY = "No cards in this column";

function BoardInner<TCard extends BoardCard>(
  {
    columns,
    renderCard,
    onMove,
    canDrop,
    canDrag,
    cardNoun,
    describeCard,
    onOpen,
    cardBorder,
    emptyLabel,
    columnSwitcherLabel,
    moveToLabel,
    cardMenuLabel,
    mobileEmptyLabel,
    movedAnnouncement,
    compact,
    ...rootProps
  }: BoardProps<TCard>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const mdUp = useMediaQuery(MD_MEDIA_QUERY);
  // `compact` forces the one-column switcher whatever the width (a screen that follows a wider breakpoint).
  const layout = mdUp && compact !== true ? "desktop" : "mobile";
  // The desktop layout gives a returning card its focus back (its dnd-kit nodes); the mobile one has none.
  const returnFocus = useRef<((cardId: string) => void) | null>(null);
  const onReturn = useCallback((cardId: string) => returnFocus.current?.(cardId), []);
  const moves = useBoardMoves({ columns, onMove, canDrop, canDrag, onReturn });
  if (layout === "desktop") {
    return (
      <DesktopBoard
        moves={moves}
        renderCard={renderCard}
        cardNoun={cardNoun}
        describeCard={describeCard}
        onOpen={onOpen}
        cardBorder={cardBorder}
        emptyLabel={callerText(() => emptyLabel, DEFAULT_EMPTY)}
        returnFocus={returnFocus}
        rootRef={ref}
        rootProps={rootProps}
      />
    );
  }
  return (
    <MobileBoard
      moves={moves}
      renderCard={renderCard}
      onOpen={onOpen}
      cardBorder={cardBorder}
      columnSwitcherLabel={callerText(() => columnSwitcherLabel, DEFAULT_SWITCHER)}
      moveToLabel={moveToLabel}
      cardMenuLabel={cardMenuLabel}
      movedAnnouncement={movedAnnouncement}
      emptyLabel={callerText(() => mobileEmptyLabel, DEFAULT_MOBILE_EMPTY)}
      rootRef={ref}
      rootProps={rootProps}
    />
  );
}

/** The Board pattern; generic over the card type (`<Board<Task> … />`), ref on the layout's root. */
export const Board = forwardRef(BoardInner) as <TCard extends BoardCard>(
  props: BoardProps<TCard> & { ref?: Ref<HTMLDivElement> },
) => ReturnType<typeof BoardInner>;
