import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { cva } from "class-variance-authority";
import { forwardRef, useCallback, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

import { DURATIONS_MS, EASING } from "@v2/tokens/scales";
import type { PillTone } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";

import { attempt } from "../shared/caller";
import { cardKey, type BoardDropData } from "./dnd";
import { fromNestedControl } from "./sensors";
import type { BoardCard, BoardCardBorder, BoardCardContext, BoardCardState } from "./types";

// Board card (ALY-70.3, ALY-70.4, D-06): the frame around the caller's renderCard body. Prototype P-Tasks card:
// padding 12, gap 8, radius 14, r background, 1px b border (blocked: red), status bar `inset 3px 0 0` in the
// column's status color, hover lift -2px with a b2 border, `.dragging` opacity .45, cursor grab. The bar is
// an absolute 3px strip inside the clipped (overflow-hidden) rounded frame, as the inset shadow draws it,
// colored with the Pill dot tokens (PILL_TONE_BG).
// Normalized: radius 14 -> 12; hover transition .16s ease -> the pop token (220ms, ay easing), transform
// only (BR-06: no border-color transition); sortable shifts use the same duration and none under reduced
// motion. Added: a focus ring (the prototype sets outline none).
// Controls inside the body keep their own keys and clicks: the frame is the drag activator (Space on a
// nested input types a space), Enter opens only on the frame itself, a click opens unless it came from a
// nested control, and presses on a nested control never start a drag (sensors.ts).
// Deep imports: @v2/ui/cn, @v2/ui/focus, @v2/ui/pill-tone (PILL_TONE_BG), @v2/tokens/scales (DURATIONS_MS, EASING).

const frame = cva("relative flex flex-col overflow-hidden border text-ay-t", {
  variants: {
    layout: {
      desktop: "gap-ay-8 rounded-ay-12 bg-ay-r p-ay-12",
      // PM-Tasks card: padding 14 16, gap 10, radius 18 -> 16, p background, rise entry, press .98 ->
      // scale-95 (the Button normalization).
      mobile:
        "animate-ay-rise gap-ay-10 rounded-ay-16 bg-ay-p px-ay-16 py-ay-14 transition-transform duration-ay-pop ease-ay active:scale-95 motion-reduce:transition-none",
    },
    state: {
      idle: FOCUS_RING,
      // The source stays focused during a keyboard drag: keep its ring.
      dragging: cn("opacity-45", FOCUS_RING),
      overlay: "cursor-grabbing",
    },
    drag: {
      enabled: "cursor-grab touch-manipulation",
      disabled: "",
    },
    border: {
      default: "border-ay-b",
      danger: "border-ay-red",
    },
  },
  compoundVariants: [
    {
      layout: "desktop",
      state: "idle",
      class: "transition-transform duration-ay-pop ease-ay hover:-translate-y-ay-2 hover:border-ay-b2 motion-reduce:transition-none",
    },
  ],
  defaultVariants: { layout: "desktop", state: "idle", drag: "disabled", border: "default" },
});

const bar = cva("absolute inset-y-ay-0 left-ay-0 w-ay-status-bar", { variants: { tone: PILL_TONE_BG } });

interface CardFrameProps extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML"> {
  /** Desktop board card or mobile list card (PM-Tasks). Default desktop. */
  layout?: "desktop" | "mobile";
  state: BoardCardState;
  /** Whether the card can be picked up (grab cursor). */
  drag: "enabled" | "disabled";
  border: BoardCardBorder;
  /** Status bar color: the column's tone. Omitted = no bar. */
  tone?: PillTone;
  children: ReactNode;
}

export const CardFrame = forwardRef<HTMLDivElement, CardFrameProps>(function CardFrame(
  { layout = "desktop", state, drag, border, tone, children, className, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      {...rest}
      data-part="card"
      data-state={state}
      className={cn(frame({ layout, state, drag, border }), className)}
    >
      {tone ? <span aria-hidden="true" data-part="status-bar" className={bar({ tone })} /> : null}
      {children}
    </div>
  );
});

/** Sortable shift animation (none under reduced motion). */
const SORT_TRANSITION = { duration: DURATIONS_MS.pop, easing: EASING };
/** A card that cannot be dragged still takes drops around it. */
const DRAG_DISABLED = { draggable: true, droppable: false };

export interface SortableCardProps<TCard extends BoardCard> {
  card: TCard;
  columnId: string;
  index: number;
  tone?: PillTone;
  border: BoardCardBorder;
  drag: "enabled" | "disabled";
  motion: "full" | "reduce";
  renderCard: (card: TCard, context: BoardCardContext) => ReactNode;
  onOpen?: (card: TCard) => void;
}

export function SortableCard<TCard extends BoardCard>({
  card,
  columnId,
  index,
  tone,
  border,
  drag,
  motion,
  renderCard,
  onOpen,
}: SortableCardProps<TCard>) {
  const data: BoardDropData = { kind: "card", columnId, cardId: card.id };
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: cardKey(card.id),
    data,
    disabled: drag === "enabled" ? false : DRAG_DISABLED,
    transition: motion === "reduce" ? null : SORT_TRANSITION,
  });
  // The frame is both the sortable node and the drag activator (dnd-kit then ignores Space from inside).
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node);
      setActivatorNodeRef(node);
    },
    [setNodeRef, setActivatorNodeRef],
  );
  const state: BoardCardState = isDragging ? "dragging" : "idle";
  // dnd-kit's KeyboardSensor activator stays first (Space picks up); Enter opens only when it did nothing
  // and the frame itself has the focus.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    listeners?.onKeyDown?.(event);
    if (event.defaultPrevented || isDragging || !onOpen || event.key !== "Enter") return;
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    onOpen(card);
  };
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (onOpen && !fromNestedControl(event.target, event.currentTarget)) onOpen(card);
  };
  return (
    <CardFrame
      ref={ref}
      {...attributes}
      {...listeners}
      onKeyDown={onKeyDown}
      onClick={onOpen ? onClick : undefined}
      state={state}
      drag={drag}
      border={border}
      tone={tone}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      {attempt(() => renderCard(card, { columnId, index, state }), null)}
    </CardFrame>
  );
}
