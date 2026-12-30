import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type DragStartEvent,
  type KeyboardSensorOptions,
  type ScreenReaderInstructions,
} from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, rectSortingStrategy, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { cva } from "class-variance-authority";
import {
  forwardRef,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { DURATIONS_MS, EASING } from "@v2/tokens/scales";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { BoardPointerSensor, BoardTouchSensor, POINTER_OPTIONS, TOUCH_OPTIONS } from "../board/sensors";
import { attempt, callerText } from "../shared/caller";
import { computeNeighbours } from "./neighbours";

// SortableList (ALY-150.1, D-03, AC-01, AC-02, AC-14, BR-02, NFR-02): a vertical list whose rows are
// reordered by a drag handle, with a keyboard alternative. Presentational: items and renderItem in, the
// intent `onMove({ id, beforeId, afterId })` out (afterId = row above, beforeId = row below; among the items passed in, see neighbours.ts);
// screens wire the mutation. dnd-kit stays inside this folder.
// - Handle: a button per reorderable row. Pointer and touch use the Board's sensors (board/sensors.ts: mouse
//   and pen after 8px, touch after a 250ms press so a swipe on the list still scrolls). Keyboard (real
//   KeyboardSensor): Space or Enter picks up and drops, arrows move one row, Escape cancels.
// - Announcements (dnd-kit live region): "Picked up", "Moved to position n of m", "Dropped", "Cancelled".
//   The row menu moves ("Move up / Move down", BR-02) come through the render context (`moveUp`,
//   `moveDown`) and are announced with the same "Moved to position n of m" in the list's own status region.
// - Pending moves: the shown order applies every pending move in order; each leaves the list when its own
//   promise settles. Each pending move keeps the id order it was made on and the one it leads to, and shows
//   only while the caller's items still have that base order: a caller that updates its items itself (an
//   optimistic cache update) takes over, so the move is never applied twice, and its own revert is shown as is.
//   Resolved, the caller's items carry the order; rejected, the list returns to the caller's order (a later
//   pending move made on the rejected one's result is dropped with it). onMove returning no promise leaves the order to
//   the caller. A throw from onMove or from a render callback never breaks a drag.
// - `disabledReason`: reorder is off (no handles, no moves) and the reason is read as the list description;
//   `reorderable: false` on an item hides only that row's handle.
// - Reduced motion (AC-14): rows jump to their place (no transform transition); only the dragged row's
//   opacity changes.
// Deep imports: @v2/ui/cn, @v2/ui/focus, @v2/tokens/scales (DURATIONS_MS, EASING).

/** A row of the list. */
export interface SortableItem {
  /** Stable id, unique in the list. */
  id: string;
  /** false hides this row's handle and keeps it in place (default true). */
  reorderable?: boolean;
}

/** The move intent (API move contract): `id` goes right after `afterId` (the row above it once moved) and right before `beforeId` (the row below it); null at an end. */
export interface SortableMove {
  id: string;
  beforeId: string | null;
  afterId: string | null;
}

export type SortableItemState = "idle" | "dragging" | "overlay";

export interface SortableItemContext {
  index: number;
  count: number;
  state: SortableItemState;
  /** Whether the row has a handle (list not disabled, item reorderable). */
  reorderable: boolean;
  /** Why reorder is off, when the list is disabled (for a disabled menu item). */
  disabledReason?: string;
  /** The row menu's "Move up": undefined when the row cannot go up. */
  moveUp?: () => void;
  /** The row menu's "Move down": undefined when the row cannot go down. */
  moveDown?: () => void;
}

const row = cva("group relative flex items-center gap-ay-8 text-ay-t", {
  variants: {
    layout: { list: "border-b border-ay-b", grid: "" },
    density: { compact: "py-ay-4", regular: "py-ay-8" },
    state: {
      idle: "",
      dragging: "opacity-45",
      overlay: "cursor-grabbing rounded-ay-8 border bg-ay-r px-ay-8",
    },
  },
  defaultVariants: { density: "regular", state: "idle", layout: "list" },
});

// The ul: one column, or the responsive card grid (1, 2 and 3 columns) of a grid list.
const listVariants = cva("m-ay-0 list-none p-ay-0", {
  variants: {
    layout: { list: "flex flex-col", grid: "grid grid-cols-1 items-start gap-ay-12 md:grid-cols-2 xl:grid-cols-3" },
  },
  defaultVariants: { layout: "list" },
});

const handleVariants = cva(
  cn(
    "flex h-ay-24 w-ay-16 shrink-0 cursor-grab touch-manipulation items-center justify-center rounded-ay-4 text-ay-m",
    "coarse:h-ay-44 coarse:w-ay-24 hover:text-ay-t",
    FOCUS_RING,
  ),
  {
    variants: { state: { idle: "opacity-0 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 coarse:opacity-100", dragging: "opacity-100", overlay: "opacity-100" } },
    defaultVariants: { state: "idle" },
  },
);

const HANDLE_ICON = 12;
const STEP_ICON = HANDLE_ICON;

// Space and Enter pick up and drop (the handle is a button: Enter has no other job), Escape cancels.
const KEYBOARD_OPTIONS: KeyboardSensorOptions = {
  coordinateGetter: sortableKeyboardCoordinates,
  keyboardCodes: {
    start: [KeyboardCode.Space, KeyboardCode.Enter],
    cancel: [KeyboardCode.Esc],
    end: [KeyboardCode.Space, KeyboardCode.Enter],
  },
};

const INSTRUCTIONS: ScreenReaderInstructions = {
  draggable:
    "To pick up a row, press space or enter on its handle. Use the arrow keys to move it, space or enter to drop, escape to cancel.",
};

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const SORT_TRANSITION = { duration: DURATIONS_MS.pop, easing: EASING };

export interface SortableListProps<T extends SortableItem>
  extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "dangerouslySetInnerHTML" | "onChange"> {
  /** The rows in display order (the visible ones: neighbours are computed among them). */
  items: readonly T[];
  /** The row's content (the handle is added by the list). */
  renderItem: (item: T, context: SortableItemContext) => ReactNode;
  /** The move intent. Return the mutation's promise (it must settle): the new order shows until it settles. */
  onMove: (move: SortableMove) => void | Promise<unknown>;
  /** Accessible name of the list. */
  label: string;
  /** Accessible name of a row's handle. Default "Reorder". */
  handleLabel?: (item: T) => string;
  /** Reorder is off, with this reason (read as the list description). */
  disabledReason?: string;
  density?: "compact" | "regular";
  /**
   * `list` (default): one column, vertical sort. `grid`: the responsive card grid (1, 2, 3 columns), rect sort, arrows
   * move in two dimensions. Both send the same intent: neighbours are the visual predecessor and successor in
   * reading (DOM) order, so the caller's items must be in the order the grid shows them.
   */
  layout?: "list" | "grid";
}

/** A move waiting for its promise: the id order it was made on and the id order it leads to. */
interface Pending {
  base: readonly string[];
  result: readonly string[];
}

const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, index) => id === b[index]);

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";
}

interface RowProps<T extends SortableItem> {
  item: T;
  index: number;
  count: number;
  reorderable: boolean;
  density: "compact" | "regular";
  layout: "list" | "grid";
  motion: "full" | "reduce";
  disabledReason?: string;
  handleLabel: string;
  content: (context: SortableItemContext) => ReactNode;
  onStep: (id: string, step: -1 | 1) => void;
}

function SortableRow<T extends SortableItem>({
  item,
  index,
  count,
  reorderable,
  density,
  layout,
  motion,
  disabledReason,
  handleLabel,
  content,
  onStep,
}: RowProps<T>) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: item.id,
    disabled: reorderable ? false : { draggable: true, droppable: disabledReason !== undefined },
    transition: motion === "reduce" ? null : SORT_TRANSITION,
  });
  const state: SortableItemState = isDragging ? "dragging" : "idle";
  const moveUp = reorderable && index > 0 ? () => onStep(item.id, -1) : undefined;
  const moveDown = reorderable && index < count - 1 ? () => onStep(item.id, 1) : undefined;
  return (
    <li
      ref={setNodeRef}
      data-part="item"
      data-id={item.id}
      data-state={state}
      className={row({ density, state, layout })}
      style={{ transform: motion === "reduce" ? undefined : CSS.Translate.toString(transform), transition }}
    >
      {reorderable ? (
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          data-part="handle"
          data-id={item.id}
          aria-label={handleLabel}
          className={handleVariants({ state })}
        >
          <PixelIcon name="draghandle" size={HANDLE_ICON} />
        </button>
      ) : null}
      <div className="min-w-0 flex-1">{content({ index, count, state, reorderable, disabledReason, moveUp, moveDown })}</div>
    </li>
  );
}

function SortableListInner<T extends SortableItem>(
  {
    items,
    renderItem,
    onMove,
    label,
    handleLabel,
    disabledReason,
    density = "regular",
    layout = "list",
    className,
    ...rest
  }: SortableListProps<T>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const reasonId = useId();
  const sensors = useSensors(
    useSensor(BoardPointerSensor, POINTER_OPTIONS),
    useSensor(BoardTouchSensor, TOUCH_OPTIONS),
    useSensor(KeyboardSensor, KEYBOARD_OPTIONS),
  );
  const motion = useMediaQuery(REDUCED_MOTION_QUERY) ? "reduce" : "full";
  const disabled = disabledReason !== undefined;
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null);
  const hovered = useRef(false);
  const refocus = useRef<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);

  const handleOf = (id: string) =>
    [...(root.current?.querySelectorAll<HTMLElement>('[data-part="handle"]') ?? [])].find((el) => el.dataset.id === id);

  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  // A pending move shows its result only while the caller's items are still the order it was made on. When
  // they are not (the caller updated its items optimistically, or another change landed), the caller has
  // taken over: the entry is dropped for good, so a later revert by the caller is shown as it is.
  const tookOver = useRef(new WeakSet<Pending>());
  const shownIds = useMemo(() => {
    let current = items.map((item) => item.id);
    for (const entry of pending) {
      if (tookOver.current.has(entry)) continue;
      if (sameOrder(current, entry.base)) current = [...entry.result];
      else tookOver.current.add(entry);
    }
    return current;
  }, [items, pending]);
  const shown = useMemo(() => shownIds.flatMap((id) => byId.get(id) ?? []), [shownIds, byId]);
  const reorderableOf = useCallback((item: T) => !disabled && attempt(() => item.reorderable !== false, false), [disabled]);

  // A moved row is the same element reordered: the handle keeps the keyboard focus after a drop.
  useLayoutEffect(() => {
    const id = refocus.current;
    if (id === null) return;
    refocus.current = null;
    const handle = handleOf(id);
    if (handle && document.activeElement !== handle) handle.focus();
  }, [shownIds]);

  /** Commits "active takes the place of over". Returns whether an intent was sent. */
  const commit = (id: string, overId: string): boolean => {
    const item = byId.get(id);
    const neighbours = computeNeighbours(shownIds, id, overId);
    if (!item || !neighbours || !reorderableOf(item)) return false;
    const move: SortableMove = { id, ...neighbours };
    let request: Promise<unknown> | undefined;
    try {
      const result = onMove(move);
      if (isThenable(result)) request = Promise.resolve(result);
    } catch {
      return false;
    }
    if (request) {
      const entry: Pending = { base: shownIds, result: arrayMove([...shownIds], shownIds.indexOf(id), shownIds.indexOf(overId)) };
      setPending((list) => [...list, entry]);
      const settle = () => setPending((list) => list.filter((candidate) => candidate !== entry));
      request.then(settle, settle);
    }
    return true;
  };

  const onStep = (id: string, step: -1 | 1) => {
    const overId = shownIds[shownIds.indexOf(id) + step];
    if (overId === undefined || !commit(id, overId)) return;
    setNotice((current) => ({
      id: (current?.id ?? 0) + 1,
      text: `Moved to position ${shownIds.indexOf(id) + step + 1} of ${shownIds.length}`,
    }));
  };

  const announcements = useMemo(
    () =>
      ({
        onDragStart: () => "Picked up",
        // dnd-kit reports the row over its own place in the pick-up frame: that would replace "Picked up".
        onDragOver: ({ active, over }) => {
          if (!over || (!hovered.current && over.id === active.id)) return undefined;
          hovered.current = true;
          const position = shownIds.indexOf(String(over.id));
          return position < 0 ? undefined : `Moved to position ${position + 1} of ${shownIds.length}`;
        },
        onDragEnd: () => "Dropped",
        onDragCancel: () => "Cancelled",
      }) satisfies Announcements,
    [shownIds],
  );

  const onDragStart = ({ active }: DragStartEvent) => {
    hovered.current = false;
    setNotice(null);
    setActiveId(String(active.id));
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setActiveId(null);
    if (!over) return;
    const id = String(active.id);
    const handle = handleOf(id);
    if (commit(id, String(over.id)) && handle && handle === document.activeElement) refocus.current = id;
  };

  const setRoot = useCallback(
    (node: HTMLDivElement | null) => {
      root.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  const context = (item: T, index: number, state: SortableItemState): SortableItemContext => {
    const reorderable = reorderableOf(item);
    return {
      index,
      count: shown.length,
      state,
      reorderable,
      disabledReason,
      moveUp: reorderable && index > 0 ? () => onStep(item.id, -1) : undefined,
      moveDown: reorderable && index < shown.length - 1 ? () => onStep(item.id, 1) : undefined,
    };
  };

  const active = activeId === null ? undefined : shown.findIndex((item) => item.id === activeId);
  const overlayItem = active !== undefined && active >= 0 ? shown[active] : undefined;

  return (
    <div ref={setRoot} {...rest} className={className} data-part="root" data-disabled={disabled ? "" : undefined}>
      {disabled ? (
        <span id={reasonId} data-part="reason" className="sr-only">
          {callerText(() => disabledReason, "")}
        </span>
      ) : null}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        accessibility={{ announcements, screenReaderInstructions: INSTRUCTIONS }}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={() => setActiveId(null)}
      >
        <SortableContext items={shownIds} strategy={layout === "grid" ? rectSortingStrategy : verticalListSortingStrategy}>
          <ul aria-label={label} aria-describedby={disabled ? reasonId : undefined} className={listVariants({ layout })}>
            {shown.map((item, index) => (
              <SortableRow
                key={item.id}
                item={item}
                index={index}
                count={shown.length}
                reorderable={reorderableOf(item)}
                density={density}
                layout={layout}
                motion={motion}
                disabledReason={disabledReason}
                handleLabel={callerText(() => handleLabel?.(item), "Reorder") ?? "Reorder"}
                content={(ctx) => attempt(() => renderItem(item, ctx), null)}
                onStep={onStep}
              />
            ))}
          </ul>
        </SortableContext>
        <DragOverlay dropAnimation={null}>
          {overlayItem ? (
            <div data-part="item" data-state="overlay" aria-hidden="true" className={row({ density, state: "overlay", layout })}>
              <span className="flex h-ay-24 w-ay-16 shrink-0 items-center justify-center text-ay-m">
                <PixelIcon name="draghandle" size={STEP_ICON} />
              </span>
              <div className="min-w-0 flex-1">
                {attempt(() => renderItem(overlayItem, context(overlayItem, active ?? 0, "overlay")), null)}
              </div>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
      <div role="status" aria-live="polite" aria-atomic="true" data-part="notice" className="sr-only">
        {notice ? <span key={notice.id}>{notice.text}</span> : null}
      </div>
    </div>
  );
}

/** Generic forwardRef: the ref is the root element. */
export const SortableList = forwardRef(SortableListInner) as <T extends SortableItem>(
  props: SortableListProps<T> & { ref?: Ref<HTMLDivElement> },
) => ReactElement | null;
