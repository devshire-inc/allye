import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { SortableList, type SortableMove } from "@v2/patterns";
import { EmptyState, notifyError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { useVirtualRows } from "@v2/ui/use-virtual-rows";

import type { TodoItem } from "@/services/todo.service";

import { useLocalToday } from "../data/use-local-today";
import { useCompleteTodo, useReopenTodo } from "../data/use-todo-mutations";
import { useTodoView } from "../data/use-todo-queries";
import { groupToday, type TodayGroup } from "../model/classify";
import { reorderDisabledReason } from "../model/reorder";
import { todoQueryState } from "../todo-states";
import { TodoStateBoundary } from "../TodosStates";
import type { TodosViewContext } from "../todos-types";
import { renderTodoRowMenu } from "../todo-slots";
import { useTodoReorder } from "../use-todo-reorder";
import { TodoRow } from "./TodoRow";

// Today view (ALY-149.4, AC-04, AC-16, BR-04, BR-05). Groups OVERDUE, NOW and LATER TODAY in the prototype's
// order, each with a header and a count. A todo completed here stays in its place, struck through, until the next
// refetch of the view (the optimistic update already moved it out of the cached Today). Above 100 entries the
// list is virtualized with the shared engine (fixed 52 px rows).
// Reorder (ALY-150.2, BR-01, D-05): each group is a SortableList (no drag between groups, which are derived from
// dates and status); neighbours are the visible rows of the group. Off with a filter, a search or a non-manual sort
// (the reason is shown in the row menu), for closed rows, and in a virtualized list (the pattern renders every row).

const GROUP_ORDER: readonly TodayGroup[] = ["overdue", "now", "later"];

const GROUP_META: Record<TodayGroup, { title: string; glyph: string; tone: string }> = {
  overdue: { title: "OVERDUE", glyph: "!", tone: "text-ay-red" },
  now: { title: "NOW · IN PROGRESS", glyph: "▸", tone: "text-ay-blue" },
  later: { title: "LATER TODAY", glyph: "◷", tone: "text-ay-a" },
};

const CLEARED_MESSAGE = "Day cleared. Nice.";
const ROW_HEIGHT = 52;
const VIRTUALIZED_REORDER_REASON = "Reorder is unavailable in a long list";

interface SortableTodo {
  id: string;
  reorderable: boolean;
  todo: TodoItem;
}

type Entry =
  | { kind: "header"; key: string; group: TodayGroup; count: number }
  | { kind: "todo"; key: string; todo: TodoItem };

interface Kept {
  todo: TodoItem;
  group: TodayGroup;
  index: number;
}

/** Live groups plus the rows completed in this window, each back at the position it had. */
function mergeKept(
  live: Record<TodayGroup, TodoItem[]>,
  kept: ReadonlyMap<string, Kept>,
): Record<TodayGroup, TodoItem[]> {
  const liveIds = new Set(GROUP_ORDER.flatMap((g) => live[g].map((t) => t.id)));
  const out: Record<TodayGroup, TodoItem[]> = { overdue: [...live.overdue], now: [...live.now], later: [...live.later] };
  const pending = [...kept.entries()].filter(([id]) => !liveIds.has(id)).sort((a, b) => a[1].index - b[1].index);
  for (const [, entry] of pending) {
    const list = out[entry.group];
    list.splice(Math.min(entry.index, list.length), 0, entry.todo);
  }
  return out;
}

function toEntries(groups: Record<TodayGroup, TodoItem[]>): Entry[] {
  return GROUP_ORDER.flatMap((group) =>
    groups[group].length === 0
      ? []
      : [
          { kind: "header", key: `header:${group}`, group, count: groups[group].length } as Entry,
          ...groups[group].map((todo): Entry => ({ kind: "todo", key: todo.id, todo })),
        ],
  );
}

function GroupHeader({ group, count, fixed }: { group: TodayGroup; count: number; fixed: boolean }) {
  const meta = GROUP_META[group];
  return (
    <div className={cn("flex items-center gap-ay-10 px-ay-4 py-ay-8", fixed && "h-ay-52")}>
      <span
        aria-hidden="true"
        className={cn(
          "flex size-ay-24 items-center justify-center rounded-ay-8 border border-ay-b bg-ay-p font-mono text-ay-xs",
          meta.tone,
        )}
      >
        {meta.glyph}
      </span>
      <h3 className="font-mono text-ay-sm font-bold tracking-wider text-ay-t">{meta.title}</h3>
      <span className="font-mono text-ay-xs text-ay-m">{count}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-ay-b" />
    </div>
  );
}

interface TodayListProps {
  groups: Record<TodayGroup, TodoItem[]>;
  entries: Entry[];
  today: string;
  ctx: TodosViewContext;
  disabledReason?: string;
  onMove: (move: SortableMove) => Promise<void>;
  onToggle: (todo: TodoItem, next: boolean) => void;
}

const isClosed = (todo: TodoItem) => todo.status === "completed" || todo.status === "cancelled";

function TodayGroupList({
  group,
  todos,
  today,
  ctx,
  disabledReason,
  onMove,
  onToggle,
}: Omit<TodayListProps, "groups" | "entries"> & { group: TodayGroup; todos: TodoItem[] }) {
  const items = useMemo<SortableTodo[]>(
    () => todos.map((todo) => ({ id: todo.id, reorderable: !isClosed(todo) && todos.length > 1, todo })),
    [todos],
  );
  return (
    <section aria-label={GROUP_META[group].title} className="flex flex-col gap-ay-2">
      <GroupHeader group={group} count={todos.length} fixed={false} />
      <SortableList
        items={items}
        label={GROUP_META[group].title}
        handleLabel={(item) => `Reorder ${item.todo.title}`}
        disabledReason={disabledReason}
        onMove={onMove}
        renderItem={(item, row) => (
          <TodoRow
            todo={item.todo}
            today={today}
            density={ctx.density}
            selected={ctx.openTodoId === item.todo.id}
            onOpen={ctx.setOpenTodoId}
            onToggle={onToggle}
            renderMenu={renderTodoRowMenu}
            reorder={{ reason: row.disabledReason, moveUp: row.moveUp, moveDown: row.moveDown }}
          />
        )}
      />
    </section>
  );
}

function TodayList({ groups, entries, today, ctx, disabledReason, onMove, onToggle }: TodayListProps) {
  const getRowKey = useCallback((entry: Entry) => entry.key, []);
  const { scrollRef, virtualized, indexes, totalSize, getRowProps } = useVirtualRows({
    rows: entries,
    getRowKey,
    rowHeight: ROW_HEIGHT,
  });
  if (!virtualized) {
    return (
      <div className="flex flex-col gap-ay-2">
        {GROUP_ORDER.map((group) =>
          groups[group].length === 0 ? null : (
            <TodayGroupList
              key={group}
              group={group}
              todos={groups[group]}
              today={today}
              ctx={ctx}
              disabledReason={disabledReason}
              onMove={onMove}
              onToggle={onToggle}
            />
          ),
        )}
      </div>
    );
  }
  return (
    <div ref={scrollRef} className="h-dvh overflow-y-auto">
      <div role="list" aria-label="Today" className="relative" style={{ height: totalSize }}>
        {indexes.map((index) => {
          const entry = entries[index];
          const { style, ...rowProps } = getRowProps(index);
          return (
            <div
              key={entry.key}
              role="listitem"
              aria-posinset={index + 1}
              aria-setsize={entries.length}
              {...rowProps}
              style={style}
              className="absolute inset-x-0 top-0 h-ay-52"
            >
              {entry.kind === "header" ? (
                <GroupHeader group={entry.group} count={entry.count} fixed />
              ) : (
                <TodoRow
                  todo={entry.todo}
                  today={today}
                  density={ctx.density}
                  selected={ctx.openTodoId === entry.todo.id}
                  fixedHeight
                  onOpen={ctx.setOpenTodoId}
                  onToggle={onToggle}
                  renderMenu={renderTodoRowMenu}
                  reorder={{ reason: disabledReason ?? VIRTUALIZED_REORDER_REASON }}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Today list view: the TodosScreen default for the `today` view. */
export function TodayView({ ctx }: { ctx: TodosViewContext }) {
  const result = useTodoView("today", ctx.viewFilters);
  const { today } = useLocalToday();
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const onMove = useTodoReorder();
  const disabledReason = reorderDisabledReason(ctx);
  const [kept, setKept] = useState<ReadonlyMap<string, Kept>>(() => new Map());

  const live = useMemo(() => groupToday(result.items, today), [result.items, today]);
  const merged = useMemo(() => mergeKept(live, kept), [live, kept]);
  const entries = useMemo(() => toEntries(merged), [merged]);
  const rows = GROUP_ORDER.flatMap((g) => merged[g]);

  // BR-05: kept rows go when the view is refetched AFTER the toggles settled. A fetch already in flight when the
  // user toggled (cancelled by the mutation) or one that ends while a toggle is pending must not clear them.
  const pendingToggles = useRef(0);
  const armed = useRef(false);
  const wasFetching = useRef(result.isFetching);
  useEffect(() => {
    if (wasFetching.current && !result.isFetching && armed.current && pendingToggles.current === 0) {
      armed.current = false;
      setKept((prev) => (prev.size === 0 ? prev : new Map()));
    }
    wasFetching.current = result.isFetching;
  }, [result.isFetching]);

  const { mutate: completeMutate } = complete;
  const { mutate: reopenMutate } = reopen;
  const patchKept = useCallback((id: string, status: TodoItem["status"]) => {
    setKept((prev) => {
      const entry = prev.get(id);
      return entry ? new Map(prev).set(id, { ...entry, todo: { ...entry.todo, status } }) : prev;
    });
  }, []);
  const toggle = useCallback(
    (todo: TodoItem, next: boolean) => {
      const operation = next ? "todos.complete" : "todos.reopen";
      pendingToggles.current += 1;
      armed.current = false;
      const onSettled = () => {
        pendingToggles.current = Math.max(0, pendingToggles.current - 1);
        if (pendingToggles.current === 0) armed.current = true;
      };
      if (next) {
        const group = GROUP_ORDER.find((g) => merged[g].some((t) => t.id === todo.id));
        if (group) {
          const index = merged[group].findIndex((t) => t.id === todo.id);
          setKept((prev) => new Map(prev).set(todo.id, { todo: { ...todo, status: "completed" }, group, index }));
        }
        completeMutate(todo.id, {
          onError: (error) => {
            setKept((prev) => {
              const out = new Map(prev);
              out.delete(todo.id);
              return out;
            });
            notifyError(error, { operation });
          },
          onSettled,
        });
      } else {
        patchKept(todo.id, "pending");
        reopenMutate(todo.id, {
          onError: (error) => {
            patchKept(todo.id, "completed");
            notifyError(error, { operation });
          },
          onSettled,
        });
      }
    },
    [merged, completeMutate, reopenMutate, patchKept],
  );

  // BR-04: with nothing left to show, todos closed today (the screen's counts) keep the cleared state.
  const closedToday = ctx.counts?.today.closed_today ?? 0;
  const persistentCleared =
    entries.length === 0 && closedToday > 0 && !ctx.filtersActive && !result.isLoading && !result.isError;
  const cleared = rows.every((t) => t.status === "completed" || t.status === "cancelled");

  return (
    <TodayBoundary ctx={ctx} result={result} hasKept={kept.size > 0 || persistentCleared}>
      {entries.length > 0 ? (
        <TodayList
          groups={merged}
          entries={entries}
          today={today}
          ctx={ctx}
          disabledReason={disabledReason}
          onMove={onMove}
          onToggle={toggle}
        />
      ) : null}
      {cleared ? (
        <div data-state="cleared">
          <EmptyState title={CLEARED_MESSAGE} />
        </div>
      ) : null}
    </TodayBoundary>
  );
}

function TodayBoundary({
  ctx,
  result,
  hasKept,
  children,
}: {
  ctx: TodosViewContext;
  result: ReturnType<typeof useTodoView>;
  hasKept: boolean;
  children: ReactNode;
}) {
  const state = todoQueryState(result);
  return (
    <TodoStateBoundary
      view="today"
      state={{ ...state, hasData: state.count > 0 || hasKept }}
      filtered={ctx.filtersActive}
      onClearFilters={ctx.clearFilters}
    >
      {children}
    </TodoStateBoundary>
  );
}
