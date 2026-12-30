import { cva } from "class-variance-authority";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { RowMenu, Tabs, TabsContent, TabsList, TabsTrigger, type RowMenuItem } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";

import { attempt, callerText } from "../shared/caller";
import { borderOf } from "./card-border";
import { CardList } from "./CardList";
import { CardFrame } from "./CardView";
import { columnTitle, moveToFallback } from "./column-title";
import { NoticeRegion } from "./NoticeRegion";
import { fromNestedControl } from "./sensors";
import type { BoardCard, BoardColumn, BoardRenderProps } from "./types";
import type { BoardMoves } from "./use-board-moves";

// Mobile Board (ALY-70.4, AC-06, AC-13, BR-04, BR-07, D-06): below md, one column at a time. Prototype
// PM-Tasks: a "Status" tablist of chips (h38, padding 0 14, gap 8, pill, 13px; active a background, ai
// text, 600, a border; idle p background, t2 text, b border; 7px dot in the column color, ai when
// active; mono 11 count at .8 opacity), scrolling sideways edge to edge (padding 0 16 4); then the
// column's cards (CardList mobile, CardView mobile frame). Tabs pill (@v2/ui) is that chip; the list is
// the tab panel. Every column keeps its count in the switcher.
// Drag is replaced by each card's RowMenu (BR-04): one flat "Move to <column>" item per other column
// (`moveToLabel`), committing { id, toColumn, toIndex: end of that column } through the same move state
// as the desktop board: a column the card cannot enter is a disabled item with the caller's reason, a
// card the caller cannot move has no menu, the optimistic order, the rollback and the live region are the
// same. The RowMenu sits next to the card (not inside it: no nested controls in an open-able card), and a
// long press on the card opens the same menu. A move is announced only with the caller's
// `movedAnnouncement`, once it is done (its promise resolved). Caller callbacks, labels and column titles go
// through shared/caller.ts (titles: column-title.ts): a throw or junk never breaks this render (rejected
// without reason, not movable, the neutral label or title).
// Each column's list is keyed by the column: switching columns shows the new list from its top.
// Focus after a move: the card leaves the shown column, so the focus goes to the target column's tab
// (manual activation: the view stays on the current column; Enter shows the target). The tab names the
// column with its new count.
// Normalized: chip dot 7 -> 8 (the desktop dot); background-color transition (.15s) dropped (BR-06); the
// cards' staggered rise (delay i x .04s) -> one rise without delay (no delay token), none for a card mounted
// by a virtualized list (it would replay while scrolling), decided once per mounted card;
// the hidden scrollbar (scrollbar-width none) has no token utility: the default one shows where the
// platform draws it; the list gets a top/bottom inset for the tabs' focus rings.

const dot = cva("size-ay-8 shrink-0 rounded-ay-pill", {
  variants: { tone: { ...PILL_TONE_BG, current: "bg-ay-ai" } },
});

export interface MobileBoardProps<TCard extends BoardCard>
  extends Pick<
    BoardRenderProps<TCard>,
    "renderCard" | "onOpen" | "cardBorder" | "cardMenuLabel" | "moveToLabel" | "movedAnnouncement"
  > {
  moves: BoardMoves<TCard>;
  columnSwitcherLabel: string;
  emptyLabel: string;
  rootRef: ForwardedRef<HTMLDivElement>;
  rootProps: Omit<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML">;
}

interface MobileCardProps<TCard extends BoardCard>
  extends Pick<MobileBoardProps<TCard>, "renderCard" | "onOpen" | "cardBorder" | "cardMenuLabel" | "moveToLabel"> {
  card: TCard;
  column: BoardColumn<TCard>;
  columns: readonly BoardColumn<TCard>[];
  index: number;
  /** Rendered by a virtualized list: no rise entry (it would replay on every scroll). Read once, at mount. */
  mode: "all" | "window";
  rejection: BoardMoves<TCard>["rejection"];
  canMove: BoardMoves<TCard>["canMove"];
  onMoveTo: (card: TCard, target: BoardColumn<TCard>) => void;
}

function MobileCard<TCard extends BoardCard>({
  card,
  column,
  columns,
  index,
  mode,
  rejection,
  canMove,
  onMoveTo,
  moveToLabel,
  cardMenuLabel,
  renderCard,
  onOpen,
  cardBorder,
}: MobileCardProps<TCard>) {
  // The entry is decided once per mounted card: a card mounted by the window never rises (also after the
  // list drops to 50 and renders it in flow), a card mounted in flow rose once and keeps its class when the
  // list crosses to 51 (changing the class would replay or cut the animation).
  const [entry] = useState(mode);
  // One menu per card, recomputed only when the card, the columns or the callbacks change (pass stable
  // callbacks to skip the canDrop calls on re-renders).
  const menu = useMemo<RowMenuItem[]>(() => {
    if (!canMove(card)) return [];
    return columns
      .filter((target) => target !== column)
      .map((target) => {
        const reason = rejection(card, target);
        const fallback = moveToFallback(target);
        return {
          id: `move-${target.id}`,
          label: moveToLabel ? callerText(() => moveToLabel(target), fallback) : fallback,
          disabled: reason !== undefined,
          disabledReason: reason || undefined,
          onSelect: () => onMoveTo(card, target),
        };
      });
  }, [card, column, columns, canMove, rejection, moveToLabel, onMoveTo]);
  const menuLabel = useMemo(
    () => (cardMenuLabel ? callerText(() => cardMenuLabel(card), undefined) : undefined),
    [card, cardMenuLabel],
  );
  const open = onOpen
    ? {
        role: "button",
        tabIndex: 0,
        onClick: (event: MouseEvent<HTMLDivElement>) => {
          if (!fromNestedControl(event.target, event.currentTarget)) onOpen(card);
        },
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          onOpen(card);
        },
      }
    : {};
  const frame = (
    <CardFrame
      layout="mobile"
      state="idle"
      drag="disabled"
      border={borderOf(cardBorder, card)}
      tone={column.tone}
      className={entry === "window" ? "animate-none" : undefined}
      {...open}
    >
      {attempt(() => renderCard(card, { columnId: column.id, index, state: "idle" }), null)}
    </CardFrame>
  );
  if (menu.length === 0) return frame;
  return (
    <RowMenu items={menu} label={menuLabel} className="items-start">
      {frame}
    </RowMenu>
  );
}

export function MobileBoard<TCard extends BoardCard>({
  moves,
  renderCard,
  onOpen,
  cardBorder,
  cardMenuLabel,
  columnSwitcherLabel,
  moveToLabel,
  movedAnnouncement,
  emptyLabel,
  rootRef,
  rootProps,
}: MobileBoardProps<TCard>) {
  const { shown, commit, rejection, canMove, announce, notice } = moves;
  const [selected, setSelected] = useState<string | undefined>(shown[0]?.id);
  const current = shown.find((column) => column.id === selected) ?? shown[0];
  const tabs = useRef(new Map<string, HTMLButtonElement>());
  // After a move, the target column's tab takes the focus. Run after the menu's own focus return (its
  // unmount schedules one), which would otherwise land on the card's (gone) menu button.
  const [focusTab, setFocusTab] = useState<string | null>(null);
  useEffect(() => {
    if (focusTab === null) return;
    const timer = setTimeout(() => {
      tabs.current.get(focusTab)?.focus();
      setFocusTab(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [focusTab]);

  const onMoveTo = useCallback(
    (card: TCard, target: BoardColumn<TCard>) => {
      const result = commit({ id: card.id, toColumn: target.id, toIndex: target.cards.length });
      if (!result.taken) return;
      setFocusTab(target.id);
      if (!movedAnnouncement) return;
      // Said once the move is done (its promise resolved), never for a move that comes back.
      void result.done.then((ok) => {
        const said = ok ? callerText(() => movedAnnouncement(card, target), undefined) : undefined;
        if (said) announce(said);
      });
    },
    [commit, movedAnnouncement, announce],
  );

  const { className, ...rest } = rootProps;
  let panel: ReactNode = null;
  if (current) {
    panel =
      current.cards.length > 0 ? (
        <CardList
          layout="mobile"
          cards={current.cards}
          renderItem={(card, index, mode) => (
            <MobileCard
              card={card}
              column={current}
              columns={shown}
              index={index}
              mode={mode}
              rejection={rejection}
              canMove={canMove}
              onMoveTo={onMoveTo}
              moveToLabel={moveToLabel}
              cardMenuLabel={cardMenuLabel}
              renderCard={renderCard}
              onOpen={onOpen}
              cardBorder={cardBorder}
            />
          )}
        />
      ) : (
        <p data-part="empty" className="m-ay-0 px-ay-10 py-ay-40 text-center text-ay-base text-ay-m">
          {emptyLabel}
        </p>
      );
  }
  return (
    <div ref={rootRef} {...rest} className={cn("flex min-h-ay-0 flex-1 flex-col", className)}>
      <Tabs
        value={current?.id}
        onValueChange={setSelected}
        activationMode="manual"
        className="flex min-h-ay-0 flex-1 flex-col"
      >
        <TabsList
          variant="pill"
          aria-label={columnSwitcherLabel}
          className="flex w-full shrink-0 justify-start overflow-x-auto px-ay-16 pb-ay-4 pt-ay-4"
        >
          {shown.map((column) => {
            const isCurrent = column === current;
            return (
              <TabsTrigger
                key={column.id}
                value={column.id}
                ref={(node) => {
                  if (node) tabs.current.set(column.id, node);
                  else tabs.current.delete(column.id);
                }}
                className="h-ay-switcher-mobile shrink-0 gap-ay-8"
              >
                {column.tone ? (
                  <span aria-hidden="true" data-part="dot" className={dot({ tone: isCurrent ? "current" : column.tone })} />
                ) : null}
                {columnTitle(column)}
                {/* Names the tab "Todo, 3" for screen readers; the chip still reads "Todo 3". */}
                <span className="sr-only">, </span>
                <span data-part="count" className="font-mono text-ay-xs opacity-80">
                  {column.cards.length}
                </span>
              </TabsTrigger>
            );
          })}
        </TabsList>
        {current ? (
          // Keyed by column: each column's list is its own (PM-Tasks renders a new list per status, its
          // cards rising): a switch starts at the top, never at the previous column's scroll position.
          <TabsContent key={current.id} value={current.id} className="flex min-h-ay-0 flex-1 flex-col">
            {panel}
          </TabsContent>
        ) : null}
      </Tabs>
      <NoticeRegion notice={notice} />
    </div>
  );
}
