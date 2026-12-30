import {
  closestCenter,
  DndContext,
  DragOverlay,
  pointerWithin,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from "react";

import { EmptyState, ErrorState, Skeleton } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { assignScrollRef, useVirtualRows } from "@v2/ui/use-virtual-rows";

import { attempt, callerText } from "../shared/caller";
import { dropModeAt, pointerClientY } from "./drop";
import { DEFAULT_LABELS } from "./labels";
import type { RowDrop } from "./TreeRow";
import { TreeRow } from "./TreeRow";
import { useTreeSensors } from "./sensors";
import type { TreeDropMode, TreeMove, TreeNode, TreeProps } from "./types";

// Tree (ALY-73.19, AC-01, BR-03, D-03): ARIA tree for the KB sidebar (spaces -> pages). Presentational: the
// caller passes the FLAT list of visible nodes and gets intents (`onToggle`, `onSelect`, `onMove`); it owns
// the hierarchy math, the optimistic order and the error. Built on the shared virtual-rows engine of List
// (virtualized above 100 rows, roving tabindex, 52px rows on touch).
// - Semantics: role tree, flat role treeitem rows with aria-level/setsize/posinset/expanded/selected. A
//   virtualized tree cannot nest `group` elements, so levels are carried by aria-level (valid ARIA).
// - Keys: Arrow Up/Down/Home/End (engine), Right (expand, then first child), Left (collapse, then parent),
//   Enter/Space select, Alt+Arrow moves the row: Up/Down before the previous / after the next row,
//   Right nests into the previous row, Left outdents after the parent.
// - Pointer and touch drag (dnd-kit): from the handle; the top quarter of the target row is "before", the
//   bottom quarter "after", the middle "inside". A forbidden target (`canDrop`) is marked and never emitted.
// - `variant` (ALY-253.1): `kb` / `kb-touch` draw the KB folder tree rows (folder/page glyph, depth-8 indent,
//   1 px row gap); keys and ARIA are the same in every look.
// - A move in flight sets aria-busy and blocks new drags; a rejected or throwing `onMove` clears it and is
//   announced; the caller shows the reason through `error`.

const LIVE_CLASS = "sr-only";
const SKELETON_ROWS = [0, 1, 2, 3, 4, 5];

interface DragState {
  id: string;
  overId: string | null;
  mode: TreeDropMode;
}

const collision: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  return within.length > 0 ? within : closestCenter(args);
};

export const Tree = forwardRef<HTMLDivElement, TreeProps>(function Tree(
  {
    nodes,
    onToggle,
    onSelect,
    onMove,
    canDrop,
    renderActions,
    getHref,
    mode = "tree",
    onBack,
    onRoot,
    wrapLabel = false,
    variant = "default",
    quietControls = false,
    density = "compact",
    virtualizeAbove,
    scrollParent = null,
    overscan,
    loading = false,
    error,
    onRetry,
    empty,
    labels: labelOverrides,
    selection,
    onSelectionChange,
    className,
    ...rest
  },
  ref,
) {
  const labels = useMemo(() => ({ ...DEFAULT_LABELS, ...labelOverrides }), [labelOverrides]);
  const sensors = useTreeSensors();

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) map.set(node.id, callerText(() => node.label, "") || labels.untitled);
    return map;
  }, [nodes, labels.untitled]);
  const nameOf = useCallback((id: string | number) => names.get(String(id)) ?? labels.untitled, [names, labels.untitled]);

  // Sibling counts for aria-setsize/posinset (the list is flat, every sibling of an open node is in it).
  const positions = useMemo(() => {
    const totals = new Map<string | null, number>();
    for (const node of nodes) totals.set(node.parentId, (totals.get(node.parentId) ?? 0) + 1);
    const seen = new Map<string | null, number>();
    return nodes.map((node) => {
      const position = (seen.get(node.parentId) ?? 0) + 1;
      seen.set(node.parentId, position);
      return { setSize: totals.get(node.parentId) ?? 1, position };
    });
  }, [nodes]);

  const indexById = useMemo(() => new Map(nodes.map((node, index) => [node.id, index])), [nodes]);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  const [drag, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const setDrag = (next: DragState | null) => {
    dragRef.current = next;
    setDragState(next);
  };

  const allowed = useCallback(
    (move: TreeMove) =>
      move.id !== move.targetId && attempt(() => (canDrop ? canDrop(move.id, move.targetId, move.mode) === true : true), false),
    [canDrop],
  );

  const submit = useCallback(
    async (move: TreeMove) => {
      if (!onMove || busyRef.current) return;
      const label = nameOf(move.id);
      if (!allowed(move)) {
        setAnnouncement(labels.blocked(label));
        return;
      }
      busyRef.current = true;
      setBusy(true);
      try {
        await onMove(move);
        setAnnouncement(labels.moved(label, nameOf(move.targetId), move.mode));
      } catch {
        // The caller shows the reason through `error`; the tree only clears its state and says it failed.
        setAnnouncement(labels.failed(label));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [onMove, allowed, labels, nameOf],
  );

  const draggableNode = useCallback(
    (node: TreeNode) => Boolean(onMove) && !busy && node.disabled !== true && node.draggable !== false,
    [onMove, busy],
  );

  const drill = mode === "drill";

  // Multi-selection (ALY-161.1): ranges are computed on node ids against the full list, never the DOM window.
  const selectionMode = selection !== undefined;
  const checked = useMemo(() => new Set(selection ?? []), [selection]);
  const anchorRef = useRef<string | null>(null);
  const extentRef = useRef<string[]>([]);
  const emitSelection = useCallback(
    (set: Set<string>) => onSelectionChange?.(nodes.filter((n) => set.has(n.id)).map((n) => n.id)),
    [nodes, onSelectionChange],
  );
  const toggleCheck = useCallback(
    (id: string) => {
      const target = nodes[indexById.get(id) ?? -1];
      if (!target || target.disabled === true || target.selectable === false) return;
      const next = new Set(checked);
      if (!next.delete(id)) next.add(id);
      anchorRef.current = id;
      extentRef.current = [];
      emitSelection(next);
    },
    [nodes, indexById, checked, emitSelection],
  );
  // `shrink`: keyboard extension re-computes the last extent, so Shift+Up after Shift+Down gives rows back.
  const selectRange = useCallback(
    (targetId: string, fallbackId: string, shrink: boolean) => {
      const to = indexById.get(targetId);
      if (to === undefined) return;
      const anchor = anchorRef.current !== null && indexById.has(anchorRef.current) ? anchorRef.current : fallbackId;
      anchorRef.current = anchor;
      const from = indexById.get(anchor) ?? to;
      const ids = nodes
        .slice(Math.min(from, to), Math.max(from, to) + 1)
        .filter((n) => n.disabled !== true && n.selectable !== false)
        .map((n) => n.id);
      const next = new Set(checked);
      if (shrink) for (const id of extentRef.current) next.delete(id);
      for (const id of ids) next.add(id);
      extentRef.current = shrink ? ids : [];
      emitSelection(next);
    },
    [nodes, indexById, checked, emitSelection],
  );

  // Polite "N selected", once per change of the count (not on mount).
  const [selectionNote, setSelectionNote] = useState("");
  const countRef = useRef(checked.size);
  const selectedLabel = labels.selected;
  useEffect(() => {
    if (!selectionMode || countRef.current === checked.size) return;
    countRef.current = checked.size;
    setSelectionNote(selectedLabel(checked.size));
  }, [selectionMode, checked, selectedLabel]);
  const activate = useCallback(
    (node: TreeNode) => {
      if (node.disabled === true) return;
      if (drill && node.hasChildren) onToggle(node.id);
      else onSelect(node.id);
    },
    [onSelect, onToggle, drill],
  );
  // Drill mode pins the selected row: it stays mounted off-window and holds the roving tab stop.
  const pinnedIndex = useMemo(() => {
    const index = drill ? nodes.findIndex((node) => node.selected === true) : -1;
    return index < 0 ? undefined : index;
  }, [nodes, drill]);
  const pinnedKey = pinnedIndex === undefined ? undefined : nodes[pinnedIndex].id;

  // External scroll container (ALY-253.3): rows window against it, offset by where this tree starts inside it.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const { scrollRef, virtualized, rowHeight, indexes, totalSize, getRowProps, focusRow } = useVirtualRows({
    rows: nodes,
    getRowKey: (node) => node.id,
    // The touch KB look (rows 44) sits in the 52 slot so a virtualized list never overlaps its rows.
    rowHeight: wrapLabel || variant === "kb-touch" ? 52 : density === "comfortable" ? 40 : 32,
    pinnedIndex,
    pinnedKey,
    overscan,
    virtualizeAbove,
    keyboardNav: true,
    onRowActivate: activate,
    headerHeight: scrollParent ? scrollOffset : 0,
  });
  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      if (!scrollParent) {
        assignScrollRef(scrollRef, ref, node);
        return;
      }
      // The virtualizer scrolls the parent; the caller's ref still gets the tree element.
      assignScrollRef(scrollRef, ref, node);
      scrollRef.current = scrollParent as HTMLDivElement;
    },
    [ref, scrollRef, scrollParent],
  );
  // The tree's top inside the parent's content, through the offsetParent chain (the parent is positioned). Trees
  // above it grow and shrink when rows change, and the caller then passes new nodes: measured again (no-op when equal).
  useLayoutEffect(() => {
    if (!scrollParent) return;
    let offset = 0;
    let el: HTMLElement | null = rootRef.current;
    while (el && el !== scrollParent) {
      offset += el.offsetTop;
      el = el.offsetParent as HTMLElement | null;
    }
    const next = el === scrollParent ? offset : 0;
    setScrollOffset((prev) => (prev === next ? prev : next));
  }, [scrollParent, nodes]);

  const keyboardMove = (index: number, key: string) => {
    const node = nodes[index];
    if (!onMove || !draggableNode(node)) return;
    const previous = nodes[index - 1];
    const next = nodes[index + 1];
    const parent = node.parentId === null ? undefined : nodes[indexById.get(node.parentId) ?? -1];
    let target: TreeNode | undefined;
    let mode: TreeDropMode = "after";
    if (key === "ArrowUp") {
      target = previous;
      mode = "before";
    } else if (key === "ArrowDown") {
      target = next;
    } else if (key === "ArrowRight") {
      target = previous;
      mode = "inside";
    } else if (key === "ArrowLeft") {
      target = parent;
    }
    if (target) void submit({ id: node.id, targetId: target.id, mode });
  };

  const onRowKeyDown = (event: KeyboardEvent<HTMLElement>, index: number) => {
    // Keys typed in a control inside the row (an actions menu) are not tree navigation.
    if (event.target !== event.currentTarget) return;
    const node = nodes[index];
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key.startsWith("Arrow")) {
        event.preventDefault();
        keyboardMove(index, event.key);
      }
      return;
    }
    if (selectionMode && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        // Never falls through to the row engine (its own ArrowUp/Down moves focus without selecting).
        event.preventDefault();
        event.stopPropagation();
        const target = nodes[index + (event.key === "ArrowDown" ? 1 : -1)];
        if (target) {
          selectRange(target.id, node.id, true);
          focusRow(index + (event.key === "ArrowDown" ? 1 : -1));
        }
        return;
      }
      // A row without a checkbox (`selectable: false`) keeps Space as its activation key.
      if (!event.shiftKey && event.key === " " && node.selectable !== false) {
        event.preventDefault();
        if (!event.repeat) toggleCheck(node.id);
        return;
      }
      if (!event.shiftKey && event.key === "Escape" && checked.size > 0) {
        event.preventDefault();
        extentRef.current = [];
        onSelectionChange?.([]);
        return;
      }
    }
    if (drill) {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key === "ArrowUp") {
        event.preventDefault();
        onRoot?.();
        return;
      }
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === "ArrowLeft" || event.key === "Backspace") {
          event.preventDefault();
          if (!event.repeat) onBack?.();
          return;
        }
        if (event.key === "ArrowRight") {
          event.preventDefault();
          activate(node);
          return;
        }
      }
      getRowProps(index).onKeyDown?.(event);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (node.disabled || !node.hasChildren) return;
        if (!node.expanded) onToggle(node.id);
        else if (nodes[index + 1]?.parentId === node.id) focusRow(index + 1);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (node.hasChildren && node.expanded && !node.disabled) onToggle(node.id);
        else if (node.parentId !== null) {
          const parentIndex = indexById.get(node.parentId);
          if (parentIndex !== undefined) focusRow(parentIndex);
        }
        return;
      }
    }
    getRowProps(index).onKeyDown?.(event);
  };

  // Focus that lands on a row by click or Tab makes it the roving tab stop.
  const onFocusRow = (event: FocusEvent<HTMLElement>, index: number, tabIndex: number | undefined) => {
    if (event.target === event.currentTarget && tabIndex !== 0) focusRow(index);
  };

  // dnd-kit handlers
  const announcements = useMemo<Announcements>(
    () => ({
      onDragStart: ({ active }) => labels.pickedUp(nameOf(active.id)),
      onDragOver: ({ active, over }) =>
        over ? labels.over(nameOf(active.id), nameOf(over.id), dragRef.current?.mode ?? "inside") : undefined,
      onDragEnd: ({ active }) => labels.dropped(nameOf(active.id)),
      onDragCancel: ({ active }) => labels.cancelled(nameOf(active.id)),
    }),
    [labels, nameOf],
  );

  const onDragStart = (event: DragStartEvent) => setDrag({ id: String(event.active.id), overId: null, mode: "inside" });
  const onDragMove = (event: DragMoveEvent) => {
    const current = dragRef.current;
    if (!current) return;
    const { over } = event;
    if (!over) {
      if (current.overId !== null) setDrag({ ...current, overId: null });
      return;
    }
    const y = pointerClientY(event.activatorEvent);
    const mode = y === null ? "after" : dropModeAt(over.rect, y + (event.delta?.y ?? 0));
    if (current.overId !== String(over.id) || current.mode !== mode) setDrag({ ...current, overId: String(over.id), mode });
  };
  const onDragOver = (event: DragOverEvent) => {
    const current = dragRef.current;
    if (current && !event.over && current.overId !== null) setDrag({ ...current, overId: null });
  };
  const onDragEnd = (event: DragEndEvent) => {
    const current = dragRef.current;
    setDrag(null);
    if (!current || !event.over) return;
    const targetId = String(event.over.id);
    if (targetId === current.id) return;
    void submit({ id: current.id, targetId, mode: current.overId === targetId ? current.mode : "after" });
  };

  // A new node list can drop the dragged node (a refetch): never keep a stale drag.
  useEffect(() => {
    if (drag && !indexById.has(drag.id)) setDrag(null);
  }, [drag, indexById]);

  const rowDrop = (node: TreeNode): RowDrop => {
    if (!drag || drag.overId !== node.id || node.id === drag.id) return "none";
    return allowed({ id: drag.id, targetId: node.id, mode: drag.mode }) ? drag.mode : "forbidden";
  };

  const live = (
    <div data-testid="tree-live" role="status" aria-live="polite" className={LIVE_CLASS}>
      {announcement}
    </div>
  );

  if (loading) {
    return (
      <div
        data-testid="tree-loading"
        role="status"
        aria-busy="true"
        aria-label={labels.loading}
        className={cn("flex flex-col gap-ay-8 px-ay-8 py-ay-8", className)}
      >
        {SKELETON_ROWS.map((row) => (
          <Skeleton key={row} className={row % 2 ? "w-3/4" : undefined} />
        ))}
      </div>
    );
  }

  if (nodes.length === 0) {
    if (error) return <ErrorState error={error} variant="section" onRetry={onRetry} className={className} />;
    if (empty) {
      return (
        <EmptyState
          className={className}
          icon={empty.icon}
          title={empty.title}
          description={empty.description}
          action={empty.action}
        />
      );
    }
    return null;
  }

  const dragged = drag ? nodes[indexById.get(drag.id) ?? -1] : undefined;

  return (
    <>
      {error ? <ErrorState error={error} variant="inline" onRetry={onRetry} /> : null}
      <DndContext
        sensors={sensors}
        collisionDetection={collision}
        accessibility={{ announcements, screenReaderInstructions: { draggable: labels.dragInstructions } }}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={() => setDrag(null)}
      >
        <div
          {...rest}
          ref={setRefs}
          role="tree"
          aria-multiselectable={selectionMode ? true : undefined}
          aria-busy={busy ? true : undefined}
          className={cn("overflow-y-auto", className)}
        >
          <div
            className={cn("relative", !virtualized && "flex flex-col", !virtualized && variant !== "default" && "gap-ay-tree-gap")}
            style={virtualized ? { height: totalSize } : undefined}
          >
            {indexes.map((index) => {
              const node = nodes[index];
              const { setSize, position } = positions[index];
              return (
                <TreeRow
                  key={node.id}
                  node={node}
                  label={nameOf(node.id)}
                  index={index}
                  level={node.depth + 1}
                  setSize={setSize}
                  position={position}
                  rowHeight={rowHeight}
                  virtualized={virtualized}
                  drill={drill}
                  wrapLabel={wrapLabel}
                  variant={variant}
                  quiet={quietControls}
                  drop={rowDrop(node)}
                  dragging={drag?.id === node.id}
                  canDrag={draggableNode(node)}
                  labels={labels}
                  href={getHref ? attempt(() => getHref(node) ?? undefined, undefined) : undefined}
                  actions={renderActions ? attempt(() => renderActions(node), null) : null}
                  selectionMode={selectionMode}
                  checked={checked.has(node.id)}
                  selectionActive={checked.size > 0}
                  onCheck={toggleCheck}
                  onRange={(id) => selectRange(id, id, false)}
                  virtualProps={getRowProps(index)}
                  onSelect={onSelect}
                  onToggle={onToggle}
                  onActivate={activate}
                  onKeyDown={onRowKeyDown}
                  onFocusRow={onFocusRow}
                />
              );
            })}
          </div>
        </div>
        <DragOverlay dropAnimation={null}>
          {dragged ? (
            <div className="flex h-ay-32 items-center rounded-ay-8 border border-ay-b bg-ay-r px-ay-12 text-ay-md text-ay-t">
              {nameOf(dragged.id)}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
      {live}
      {selectionMode ? (
        <div data-testid="tree-selection-live" role="status" aria-live="polite" className={LIVE_CLASS}>
          {selectionNote}
        </div>
      ) : null}
    </>
  );
});
