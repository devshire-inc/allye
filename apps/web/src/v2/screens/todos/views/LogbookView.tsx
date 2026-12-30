import { useCallback, useMemo } from "react";

import { Button, notifyError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { useVirtualRows } from "@v2/ui/use-virtual-rows";

import type { TodoItem } from "@/services/todo.service";

import { useLocalToday } from "../data/use-local-today";
import { useReopenTodo } from "../data/use-todo-mutations";
import { useTodoView } from "../data/use-todo-queries";
import { groupLogbook } from "../model/classify";
import { formatShortDate } from "../model/labels";
import { todoQueryState } from "../todo-states";
import { TodoStateBoundary } from "../TodosStates";
import type { TodosViewContext } from "../todos-types";
import { TodoRowMenu } from "../TodoRowMenu";
import { TodoRow } from "./TodoRow";

// Logbook view (ALY-149.6, AC-07, AC-16, BR-04): closed todos grouped by LOCAL day (newest day first, counts in
// the header), in the order the server returns them (closed time only; no sort). Completed rows show a check,
// cancelled rows a cross. Reopen removes the row optimistically (the mutation hook) and restores it on failure.
// "Load more" asks for the next 50; a failed page keeps the loaded pages and offers Retry through the boundary.
// Above 100 entries the list is virtualized with the same engine and fixed 52 px rows as Today.

const ROW_HEIGHT = 52;

type Entry =
  | { kind: "header"; key: string; day: string; count: number }
  | { kind: "todo"; key: string; todo: TodoItem };

function toEntries(items: readonly TodoItem[]): Entry[] {
  return groupLogbook(items).flatMap((group) => [
    { kind: "header", key: `header:${group.day}`, day: group.day, count: group.count } as Entry,
    ...group.items.map((todo): Entry => ({ kind: "todo", key: todo.id, todo })),
  ]);
}

function DayHeader({ day, count, today, fixed }: { day: string; count: number; today: string; fixed: boolean }) {
  return (
    <div className={cn("flex items-center gap-ay-10 px-ay-4 py-ay-8", fixed && "h-ay-52")}>
      <h3 className="font-mono text-ay-sm font-bold tracking-wider text-ay-t">{formatShortDate(day, today)}</h3>
      <span className="font-mono text-ay-xs text-ay-m">{count}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-ay-b" />
    </div>
  );
}

interface LogbookListProps {
  entries: Entry[];
  today: string;
  ctx: TodosViewContext;
  onReopen: (todo: TodoItem) => void;
}

function LogbookList({ entries, today, ctx, onReopen }: LogbookListProps) {
  const getRowKey = useCallback((entry: Entry) => entry.key, []);
  const { scrollRef, virtualized, indexes, totalSize, getRowProps } = useVirtualRows({
    rows: entries,
    getRowKey,
    rowHeight: ROW_HEIGHT,
  });
  return (
    <div ref={scrollRef} className={cn(virtualized && "h-dvh overflow-y-auto")}>
      <div
        role="list"
        aria-label="Logbook"
        className={cn("relative", !virtualized && "flex flex-col gap-ay-2")}
        style={virtualized ? { height: totalSize } : undefined}
      >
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
              className={cn(virtualized && "absolute inset-x-0 top-0 h-ay-52")}
            >
              {entry.kind === "header" ? (
                <DayHeader day={entry.day} count={entry.count} today={today} fixed={virtualized} />
              ) : (
                <TodoRow
                  todo={entry.todo}
                  today={today}
                  variant="logbook"
                  density={ctx.density}
                  selected={ctx.openTodoId === entry.todo.id}
                  fixedHeight={virtualized}
                  onOpen={ctx.setOpenTodoId}
                  onToggle={() => undefined}
                  renderMenu={(todo) => (
                    <div className="flex items-center gap-ay-4">
                      <Button variant="ghost" size="sm" aria-label={`Reopen ${todo.title}`} onClick={() => onReopen(todo)}>
                        Reopen
                      </Button>
                      <TodoRowMenu todo={todo} />
                    </div>
                  )}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Logbook list view: the TodosScreen default for the `logbook` view. */
export function LogbookView({ ctx }: { ctx: TodosViewContext }) {
  const result = useTodoView("logbook", ctx.viewFilters);
  const { today } = useLocalToday();
  const { mutate: reopenMutate } = useReopenTodo();
  const entries = useMemo(() => toEntries(result.items), [result.items]);

  const reopen = useCallback(
    (todo: TodoItem) => {
      reopenMutate(todo.id, { onError: (error) => notifyError(error, { operation: "todos.reopen" }) });
    },
    [reopenMutate],
  );

  // A failure with pages already loaded retries the next page; the loaded pages stay visible meanwhile.
  const base = todoQueryState(result);
  const { loadMore } = result;
  const state = result.items.length > 0 && result.hasMore ? { ...base, retry: loadMore } : base;

  return (
    <TodoStateBoundary view="logbook" state={state} filtered={ctx.filtersActive} onClearFilters={ctx.clearFilters}>
      <LogbookList entries={entries} today={today} ctx={ctx} onReopen={reopen} />
      {result.hasMore ? (
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          disabled={result.isLoadingMore}
          onClick={() => void result.loadMore()}
        >
          {result.isLoadingMore ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </TodoStateBoundary>
  );
}
