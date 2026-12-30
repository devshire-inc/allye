import { useMemo } from "react";

import { PriorityMark, SortableList, type SortableMove } from "@v2/patterns";
import { Button } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { TodoItem } from "@/services/todo.service";

import { useLocalToday } from "../data/use-local-today";
import { laterThisMonth, weekStrip, type ScheduledDay } from "../model/classify";
import { isPriority, PRIORITY_LABEL } from "../model/constants";
import { formatShortDate } from "../model/labels";
import { reorderDisabledReason } from "../model/reorder";
import { TodoRowMenu, type TodoRowReorder } from "../TodoRowMenu";
import { TodoBucketHost } from "../TodosStates";
import type { TodosViewContext } from "../todos-types";
import { useTodoReorder } from "../use-todo-reorder";

// Upcoming view (ALY-149.5, AC-05, BR-11): the 7 days after today as a strip (one card per day with compact
// chips that open the detail and a "+" that asks for a new todo on that date), today as a highlighted lead
// (its todos live in Today), and the "later this month" list. Below `lg` the strip scrolls horizontally.
// The "+" only fires `ctx.requestNewTodo(date)`; the quick-add hero (ALY-149.7) owns the prefill and a typed
// date wins over it (BR-11). Titles and tags are React text only.
// Reorder (ALY-150.2, BR-01, D-05): one SortableList per day, so a row only moves among the visible rows of its
// own day (no cross-day drag, no handle that would suggest one); the neighbours sent are those same-day rows of the
// owner's single manual order. Off with a filter, a search or a non-manual sort.

const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;

function weekday(iso: string): (typeof WEEKDAYS)[number] {
  const [y, m, d] = iso.split("-").map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function dayOfMonth(iso: string): string {
  return String(Number(iso.slice(8, 10)));
}

function DayChip({ todo, onOpen }: { todo: TodoItem; onOpen: (id: string) => void }) {
  const priority = isPriority(todo.priority) ? todo.priority : "medium";
  return (
    <button
      type="button"
      data-todo-id={todo.id}
      data-priority={priority}
      aria-label={`Open ${todo.title}`}
      onClick={() => onOpen(todo.id)}
      className={cn(
        "flex w-full items-center gap-ay-6 rounded-ay-8 border border-ay-b bg-ay-bg px-ay-8 py-ay-4 text-left text-ay-sm text-ay-t hover:bg-ay-r",
        FOCUS_RING,
      )}
    >
      <span aria-hidden="true" className="size-ay-6 shrink-0 rounded-ay-pill bg-ay-a" />
      <span className="min-w-ay-0 flex-1 truncate">{todo.title}</span>
    </button>
  );
}

interface SortableDayTodo {
  id: string;
  reorderable: boolean;
  todo: TodoItem;
}

/** The rows of one day as sortable items; a lone row has nothing to move past. */
function dayItems(todos: readonly TodoItem[]): SortableDayTodo[] {
  return todos.map((todo) => ({ id: todo.id, reorderable: todos.length > 1, todo }));
}

interface ReorderProps {
  disabledReason?: string;
  onMove: (move: SortableMove) => Promise<void>;
}

function DayCard({
  day,
  onOpen,
  onAdd,
  disabledReason,
  onMove,
}: {
  day: ScheduledDay<TodoItem>;
  onOpen: (id: string) => void;
  onAdd?: (date: string) => void;
} & ReorderProps) {
  const label = formatShortDate(day.date);
  const items = useMemo(() => dayItems(day.items), [day.items]);
  return (
    <li
      data-date={day.date}
      className={cn(
        "flex min-h-ay-cover w-2/5 shrink-0 flex-col gap-ay-6 rounded-ay-12 border bg-ay-p p-ay-10 lg:w-auto lg:min-w-ay-0 lg:flex-1",
        "border-ay-b",
      )}
    >
      <span className="flex items-baseline justify-between">
        <span className="font-mono text-ay-xs text-ay-m">{weekday(day.date)}</span>
        <span className="font-mono text-ay-base font-bold text-ay-t">{dayOfMonth(day.date)}</span>
      </span>
      {items.length > 0 ? (
        <SortableList
          items={items}
          label={`${label} todos`}
          density="compact"
          handleLabel={(item) => `Reorder ${item.todo.title}`}
          disabledReason={disabledReason}
          onMove={onMove}
          renderItem={(item) => <DayChip todo={item.todo} onOpen={onOpen} />}
        />
      ) : null}
      <span className="flex-1" />
      {onAdd ? (
        <button
          type="button"
          aria-label={`Add a todo on ${label}`}
          onClick={() => onAdd(day.date)}
          className={cn("rounded-ay-8 text-center font-mono text-ay-sm text-ay-m hover:text-ay-t", FOCUS_RING)}
        >
          +
        </button>
      ) : null}
    </li>
  );
}

function LaterRow({
  date,
  todo,
  today,
  onOpen,
  reorder,
}: {
  date: string;
  todo: TodoItem;
  today: string;
  onOpen: (id: string) => void;
  reorder: TodoRowReorder;
}) {
  const priority = isPriority(todo.priority) ? todo.priority : "medium";
  return (
    <div
      data-todo-id={todo.id}
      className="flex items-center gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-p pr-ay-8 hover:bg-ay-r"
    >
      <button
        type="button"
        aria-label={`Open ${todo.title}`}
        onClick={() => onOpen(todo.id)}
        className={cn(
          "flex min-w-ay-0 flex-1 items-center gap-ay-14 rounded-ay-12 px-ay-14 py-ay-12 text-left text-ay-base text-ay-t",
          FOCUS_RING,
        )}
      >
        <span className="w-ay-40 shrink-0 font-mono text-ay-sm text-ay-a">{formatShortDate(date, today)}</span>
        <span className="min-w-ay-0 flex-1 truncate">{todo.title}</span>
        <PriorityMark priority={priority} aria-label={PRIORITY_LABEL[priority]} />
      </button>
      <TodoRowMenu todo={todo} reorder={reorder} />
    </div>
  );
}

function LaterDay({
  group,
  today,
  onOpen,
  disabledReason,
  onMove,
}: { group: ScheduledDay<TodoItem>; today: string; onOpen: (id: string) => void } & ReorderProps) {
  const items = useMemo(() => dayItems(group.items), [group.items]);
  return (
    <SortableList
      items={items}
      label={`${formatShortDate(group.date, today)} todos`}
      handleLabel={(item) => `Reorder ${item.todo.title}`}
      disabledReason={disabledReason}
      onMove={onMove}
      renderItem={(item, row) => (
        <LaterRow
          date={group.date}
          todo={item.todo}
          today={today}
          onOpen={onOpen}
          reorder={{ reason: row.disabledReason, moveUp: row.moveUp, moveDown: row.moveDown }}
        />
      )}
    />
  );
}

/** Upcoming list view: the TodosScreen default for the `upcoming` view. */
export function UpcomingView({ ctx }: { ctx: TodosViewContext }) {
  const { today } = useLocalToday();
  const { setOpenTodoId, setView, requestNewTodo } = ctx;
  const todayOpen = ctx.counts?.today.total;
  const onMove = useTodoReorder();
  const disabledReason = reorderDisabledReason(ctx);
  return (
    <TodoBucketHost bucket="upcoming" ctx={ctx}>
      {(items, result) => {
        const strip = weekStrip(today, items);
        const later = laterThisMonth(today, items);
        return (
          <div className="flex flex-col gap-ay-16">
            <button
              type="button"
              aria-current="date"
              onClick={() => setView("today")}
              className={cn(
                "flex items-center gap-ay-8 self-start rounded-ay-12 border border-ay-a bg-ay-p px-ay-12 py-ay-6 font-mono text-ay-sm text-ay-t",
                FOCUS_RING,
              )}
            >
              <span className="font-bold">{`Today · ${weekday(today)} ${formatShortDate(today)}`}</span>
              {todayOpen !== undefined ? <span className="text-ay-m">{`${todayOpen} open`}</span> : null}
              <span aria-hidden="true">▸</span>
            </button>
            <ul aria-label="Next 7 days" className="flex gap-ay-10 overflow-x-auto lg:overflow-visible">
              {strip.map((day) => (
                <DayCard
                  key={day.date}
                  day={day}
                  onOpen={setOpenTodoId}
                  onAdd={requestNewTodo}
                  disabledReason={disabledReason}
                  onMove={onMove}
                />
              ))}
            </ul>
            {later.length > 0 ? (
              <section aria-label="Later this month" className="flex flex-col gap-ay-6">
                <h3 className="pt-ay-8 font-mono text-ay-sm font-bold text-ay-t">later this month</h3>
                {later.map((group) => (
                  <LaterDay
                    key={group.date}
                    group={group}
                    today={today}
                    onOpen={setOpenTodoId}
                    disabledReason={disabledReason}
                    onMove={onMove}
                  />
                ))}
              </section>
            ) : null}
            {result.hasMore ? (
              <Button variant="secondary" size="sm" className="self-start" disabled={result.isLoadingMore} onClick={() => void result.loadMore()}>
                Load more
              </Button>
            ) : null}
          </div>
        );
      }}
    </TodoBucketHost>
  );
}
