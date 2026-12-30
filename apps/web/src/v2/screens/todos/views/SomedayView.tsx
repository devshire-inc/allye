import { useCallback, useMemo } from "react";

import { PriorityMark, SortableList } from "@v2/patterns";
import { Button, notifyError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { TodoItem } from "@/services/todo.service";

import { useLocalToday } from "../data/use-local-today";
import { useRescheduleTodo } from "../data/use-todo-mutations";
import { isPriority } from "../model/constants";
import { reorderDisabledReason } from "../model/reorder";
import { TodoBucketHost } from "../TodosStates";
import type { TodosViewContext } from "../todos-types";
import { TodoRowMenu, type TodoRowReorder } from "../TodoRowMenu";
import { useTodoReorder } from "../use-todo-reorder";
import { ScheduleMenu } from "./ScheduleMenu";

// Someday view (ALY-149.5, AC-06): dashed cards (title, priority, tags) with a "schedule" action that opens the
// ScheduleMenu. Scheduling moves the card out of Someday through the optimistic update of useRescheduleTodo; a
// failure restores it and is reported with notifyError. User text is rendered as React text only.
// Reorder (ALY-150.2, BR-01, D-05): the cards are one SortableList in its grid layout (the prototype's 1, 2 and 3
// columns); neighbours are the visual predecessor and successor. Off with a filter, a search or a non-manual sort.

function SomedayCard({
  todo,
  today,
  selected,
  onOpen,
  onSchedule,
  reorder,
}: {
  todo: TodoItem;
  today: string;
  selected: boolean;
  onOpen: (id: string) => void;
  onSchedule: (todo: TodoItem, date: string | null) => void;
  reorder: TodoRowReorder;
}) {
  const priority = isPriority(todo.priority) ? todo.priority : "medium";
  const tags = todo.tags ?? [];
  return (
    <div
      data-todo-id={todo.id}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex flex-col gap-ay-10 rounded-ay-16 border border-dashed border-ay-b2 bg-ay-p p-ay-16",
        selected && "bg-ay-r",
      )}
    >
      <button
        type="button"
        aria-label={`Open ${todo.title}`}
        onClick={() => onOpen(todo.id)}
        className={cn("flex flex-col gap-ay-6 rounded-ay-8 text-left", FOCUS_RING)}
      >
        <span className="text-ay-base font-medium text-ay-t">{todo.title}</span>
        {tags.length > 0 ? (
          <span className="flex flex-wrap gap-ay-6">
            {tags.map((tag) => (
              <span key={tag} className="font-mono text-ay-2xs text-ay-m">{`#${tag}`}</span>
            ))}
          </span>
        ) : null}
      </button>
      <div className="flex items-center gap-ay-6">
        <PriorityMark priority={priority} />
        <span className="flex-1" />
        <ScheduleMenu today={today} onPick={(date) => onSchedule(todo, date)} label={`Schedule ${todo.title}`}>
          <Button variant="ghost" size="sm" aria-label={`Schedule ${todo.title}`}>
            {"schedule ▸"}
          </Button>
        </ScheduleMenu>
        <TodoRowMenu todo={todo} reorder={reorder} />
      </div>
    </div>
  );
}

/** Someday list view: the TodosScreen default for the `someday` view. */
export function SomedayView({ ctx }: { ctx: TodosViewContext }) {
  const { today } = useLocalToday();
  const { mutateAsync } = useRescheduleTodo();
  const { setOpenTodoId } = ctx;
  const onMove = useTodoReorder();
  const disabledReason = reorderDisabledReason(ctx);
  const schedule = useCallback(
    (todo: TodoItem, date: string | null) => {
      // mutateAsync (not a per-call onError): the report must survive the view unmounting while the request runs.
      mutateAsync({ id: todo.id, scheduledFor: date }).catch((error: unknown) =>
        notifyError(error, { operation: "todos.schedule" }),
      );
    },
    [mutateAsync],
  );
  return (
    <TodoBucketHost bucket="someday" ctx={ctx}>
      {(items) => (
        <SomedayList
          todos={items}
          today={today}
          openTodoId={ctx.openTodoId}
          disabledReason={disabledReason}
          onMove={onMove}
          onOpen={setOpenTodoId}
          onSchedule={schedule}
        />
      )}
    </TodoBucketHost>
  );
}

function SomedayList({
  todos,
  today,
  openTodoId,
  disabledReason,
  onMove,
  onOpen,
  onSchedule,
}: {
  todos: TodoItem[];
  today: string;
  openTodoId: string | null;
  disabledReason?: string;
  onMove: ReturnType<typeof useTodoReorder>;
  onOpen: (id: string) => void;
  onSchedule: (todo: TodoItem, date: string | null) => void;
}) {
  const items = useMemo(() => todos.map((todo) => ({ id: todo.id, reorderable: todos.length > 1, todo })), [todos]);
  return (
    <SortableList
      items={items}
      label="Someday"
      layout="grid"
      handleLabel={(item) => `Reorder ${item.todo.title}`}
      disabledReason={disabledReason}
      onMove={onMove}
      renderItem={(item, row) => (
        <SomedayCard
          todo={item.todo}
          today={today}
          selected={openTodoId === item.todo.id}
          onOpen={onOpen}
          onSchedule={onSchedule}
          reorder={{ reason: row.disabledReason, moveUp: row.moveUp, moveDown: row.moveDown }}
        />
      )}
    />
  );
}
