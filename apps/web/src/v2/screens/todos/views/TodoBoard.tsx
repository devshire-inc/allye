import { useCallback, useMemo, useRef } from "react";

import { Board, ChecklistTicks, DueChip, PriorityMark, TodoCheck, type BoardColumn, type BoardMove } from "@v2/patterns";
import { Button, notifyError, toUserError, type PillTone } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { useIsMobile } from "@/hooks/use-mobile";
import type { TodoItem } from "@/services/todo.service";

import { useLocalToday } from "../data/use-local-today";
import { useMoveTodo, useSetTodoStatus } from "../data/use-todo-mutations";
import { useTodosByStatus, type TodoStatusValue, type UseTodoViewResult } from "../data/use-todo-queries";
import { scheduledDay } from "../model/classify";
import { isPriority } from "../model/constants";
import { dayLabel } from "../model/labels";
import { combineTodoStates, todoQueryState } from "../todo-states";
import { TodoStateBoundary } from "../TodosStates";
import type { TodosViewContext } from "../todos-types";

// Board layout (ALY-149.12, AC-08, BR-04, D-03): the status Board on the shared Board pattern. Columns Backlog
// (pending), In progress, Done (completed) and Cancelled, each fed by useTodosByStatus in the server's position
// order (no client sort). Moving a card to another column changes its STATUS only (never its position, BR-04):
// into Done or Cancelled that is complete or cancel, out of them a reopen. Dropping a card inside its own column
// reorders it with the move endpoint; a closed todo cannot be reordered (TodoClosedMoveError, 409 TODO_CLOSED) and
// the server message is shown. Below md the Board shows one column at a time and a "Move to" menu per card (the
// keyboard/touch alternative to drag); that switch is the pattern's own media query. onMove returns the mutation's
// promise and rejects with a UserError so the pattern rolls the card back and announces the title.
// The Done and Cancelled columns (and any column with more pages) load 50 more per request under the board.

interface ColumnSpec {
  status: TodoStatusValue;
  title: string;
  tone: PillTone;
}

const COLUMN_SPECS: readonly ColumnSpec[] = [
  { status: "pending", title: "Backlog", tone: "neutral" },
  { status: "in_progress", title: "In progress", tone: "blue" },
  { status: "completed", title: "Done", tone: "green" },
  { status: "cancelled", title: "Cancelled", tone: "neutral" },
];

const MOVE_OPERATION = "todos.board.move";

function isClosed(status: TodoItem["status"]): boolean {
  return status === "completed" || status === "cancelled";
}

function statusOf(columnId: string): TodoStatusValue | null {
  return COLUMN_SPECS.find((c) => c.status === columnId)?.status ?? null;
}

interface TodoBoardCardProps {
  todo: TodoItem;
  today: string;
  onToggle: (todo: TodoItem, next: boolean) => void;
}

/** Card body (the Board draws the frame and the status bar). User content is React text only. */
function TodoBoardCard({ todo, today, onToggle }: TodoBoardCardProps) {
  const done = todo.status === "completed";
  const closed = isClosed(todo.status);
  const priority = isPriority(todo.priority) ? todo.priority : "medium";
  const day = scheduledDay(todo);
  const tags = todo.tags ?? [];
  const spec = todo.spec?.state === "ok" ? todo.spec : null;
  return (
    <div data-todo-id={todo.id} className={cn("flex items-start gap-ay-8", closed && "opacity-60")}>
      {todo.status === "cancelled" ? null : (
        <TodoCheck
          done={done}
          inProgress={todo.status === "in_progress"}
          priority={priority}
          label={done ? `Mark "${todo.title}" as not done` : `Mark "${todo.title}" as done`}
          onToggle={(next) => onToggle(todo, next)}
          className="mt-ay-2"
        />
      )}
      <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-6">
        <span className={cn("break-words text-ay-base font-medium text-ay-t", closed && "text-ay-m line-through")}>
          {todo.title}
        </span>
        <span className="flex flex-wrap items-center gap-ay-6">
          {day ? <DueChip label={dayLabel(day, today)} overdue={day < today} today={day === today} done={closed} /> : null}
          <PriorityMark priority={priority} />
          {spec ? (
            <span className="rounded-ay-pill border border-ay-b2 px-ay-8 font-mono text-ay-2xs text-ay-vio">{`⌁ ${spec.key}`}</span>
          ) : null}
          <ChecklistTicks done={todo.checklist_done ?? 0} total={todo.checklist_total ?? 0} />
          {tags.map((tag) => (
            <span key={tag} className="font-mono text-ay-2xs text-ay-m">{`#${tag}`}</span>
          ))}
        </span>
      </div>
    </div>
  );
}

function describeCard(todo: TodoItem): string {
  return todo.title;
}

function cardMenuLabel(todo: TodoItem): string {
  return `Move ${todo.title}`;
}

function movedAnnouncement(todo: TodoItem, column: BoardColumn<TodoItem>): string {
  return `${todo.title} moved to ${column.title}`;
}

function moveToLabel(column: BoardColumn<TodoItem>): string {
  return `Move to ${column.title}`;
}

/** Status Board: the TodosScreen default for the Board layout. A stable module-level component (slot). */
export function TodoBoard({ ctx }: { ctx: TodosViewContext }) {
  const results: UseTodoViewResult[] = [
    useTodosByStatus("pending", ctx.statusFilters),
    useTodosByStatus("in_progress", ctx.statusFilters),
    useTodosByStatus("completed", ctx.statusFilters),
    useTodosByStatus("cancelled", ctx.statusFilters),
  ];
  const { today } = useLocalToday();
  // The shell's phone breakpoint (<1024), wider than the pattern's md: the Board follows the shell (AC-18).
  const mobile = useIsMobile();
  const { mutateAsync: setStatus, mutate: setStatusFire } = useSetTodoStatus();
  const { mutateAsync: moveTodo } = useMoveTodo();

  const columns = useMemo<BoardColumn<TodoItem>[]>(
    () => COLUMN_SPECS.map((spec, i) => ({ id: spec.status, title: spec.title, tone: spec.tone, cards: results[i].items })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the four items arrays are the real inputs
    results.map((r) => r.items),
  );
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  const onMove = useCallback(
    async ({ id, toColumn, toIndex }: BoardMove) => {
      const from = columnsRef.current.find((c) => c.cards.some((card) => card.id === id));
      const target = statusOf(toColumn);
      if (!from || !target) return;
      try {
        if (from.id === toColumn) {
          // Reorder inside the column (the endpoint refuses a closed todo with TodoClosedMoveError).
          const others = from.cards.filter((card) => card.id !== id);
          // Dropped where it already is, or alone in the column: nothing to move (the server would answer 400).
          if (toIndex === from.cards.findIndex((card) => card.id === id)) return;
          const after = others[toIndex - 1]?.id;
          const before = others[toIndex]?.id;
          if (!after && !before) return;
          await moveTodo(after ? { id, afterId: after } : { id, beforeId: before });
          return;
        }
        // A status move: status only, the server decides the position (BR-04).
        await setStatus({ id, status: target });
      } catch (error) {
        notifyError(error, { operation: MOVE_OPERATION });
        throw toUserError(error, { operation: MOVE_OPERATION }) ?? error;
      }
    },
    [moveTodo, setStatus],
  );

  const onToggle = useCallback(
    (todo: TodoItem, next: boolean) =>
      setStatusFire(
        { id: todo.id, status: next ? "completed" : "pending" },
        { onError: (error) => notifyError(error, { operation: "todos.board.toggle" }) },
      ),
    [setStatusFire],
  );

  const renderCard = useCallback(
    (todo: TodoItem) => <TodoBoardCard todo={todo} today={today} onToggle={onToggle} />,
    [today, onToggle],
  );

  const state = combineTodoStates(results.map(todoQueryState));
  const more = COLUMN_SPECS.map((spec, i) => ({ spec, result: results[i] })).filter(({ result }) => result.hasMore);

  return (
    <TodoStateBoundary view="board" state={state} filtered={ctx.filtersActive} onClearFilters={ctx.clearFilters}>
      <div className="flex h-dvh min-h-0 flex-col">
        <Board<TodoItem>
          columns={columns}
          renderCard={renderCard}
          onMove={onMove}
          onOpen={(todo) => ctx.setOpenTodoId(todo.id)}
          cardNoun="Todo"
          describeCard={describeCard}
          cardMenuLabel={cardMenuLabel}
          moveToLabel={moveToLabel}
          movedAnnouncement={movedAnnouncement}
          columnSwitcherLabel="Board columns"
          aria-label="Todo board"
          compact={mobile}
        />
      </div>
      {more.length > 0 ? (
        <div className="flex flex-wrap items-center gap-ay-8">
          {more.map(({ spec, result }) => (
            <Button
              key={spec.status}
              variant="secondary"
              size="sm"
              disabled={result.isLoadingMore}
              onClick={() => void result.loadMore()}
            >
              {result.isLoadingMore ? `Loading ${spec.title}…` : `Load more ${spec.title}`}
            </Button>
          ))}
        </div>
      ) : null}
    </TodoStateBoundary>
  );
}
