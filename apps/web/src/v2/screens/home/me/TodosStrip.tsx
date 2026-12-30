import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { DueChip } from "@v2/patterns/todo/DueChip";
import { PriorityMark } from "@v2/patterns/todo/PriorityMark";
import { TodoCheck } from "@v2/patterns/todo/TodoCheck";
import { ErrorState, notifyError, Skeleton } from "@v2/ui";

import { queryKeys } from "@/lib/query-keys";
import { todoService, type TodoItem } from "@/services/todo.service";

import { ICON_INLINE } from "../home-utils";
import type { LaneQuery } from "../lanes/lane-types";
import { dueChip, pendingTodos, stripPriority } from "./todos-model";

// "my todos" strip below the lanes (`todos_strip` in `lanes_me`, d2.py; AC-05, BR-04): per user, no team, from the
// same `GET /todo-items` the lanes already read. The existing quick add and "only you see these".
// Its own failure never touches the lanes.

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const ICON_TITLE = 14;
const SKELETONS = [0, 1, 2] as const;

function useTodoActions() {
  const client = useQueryClient();
  const settled = () => void client.invalidateQueries({ queryKey: queryKeys.todos.all });
  const create = useMutation({
    mutationFn: (title: string) => todoService.createTodo({ title, content: "" }),
    onSuccess: settled,
    onError: (error) => notifyError(error, { operation: "home.todo.create" }),
  });
  const toggle = useMutation({
    mutationFn: (todo: TodoItem) => todoService.updateTodoStatus(todo.id, todo.status === "completed" ? "pending" : "completed"),
    onSuccess: settled,
    onError: (error, todo) => notifyError(error, { operation: "home.todo.status", entityKey: todo.id }),
  });
  return { create, toggle };
}

function TodoRow({ todo, onToggle, compact }: { todo: TodoItem; onToggle: (todo: TodoItem) => void; compact: boolean }) {
  const priority = stripPriority(todo.priority);
  const due = dueChip(todo.due_date);
  return (
    <li className="flex min-w-0 items-start gap-ay-10 rounded-ay-8 px-ay-6 py-ay-8 transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none">
      <TodoCheck
        done={false}
        inProgress={todo.status === "in_progress"}
        priority={priority}
        label={`Complete ${todo.title}`}
        // Phone: the 16px box keeps its look, its hit area grows to the 40 tap-target token (ALY-188, ALY-178).
        className={`mt-ay-2 size-ay-16 rounded-ay-4 ${compact ? "relative after:absolute after:-inset-ay-12" : ""}`}
        onToggle={() => onToggle(todo)}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-ay-4">
        <span className="truncate text-ay-md text-ay-t">{todo.title}</span>
        <span className="flex items-center gap-ay-6">
          <PriorityMark priority={priority} />
          {due ? <DueChip label={due.label} overdue={due.overdue} today={due.today} /> : null}
        </span>
      </span>
    </li>
  );
}

function QuickAdd({ onAdd, busy }: { onAdd: (title: string) => Promise<unknown>; busy: boolean }) {
  const [title, setTitle] = useState("");
  const submit = async () => {
    const next = title.trim();
    if (!next || busy) return;
    try {
      await onAdd(next);
      setTitle("");
    } catch {
      // The mutation toasts the failure; the text stays so nothing typed is lost.
    }
  };
  return (
    <label className="flex h-ay-control min-w-0 flex-1 items-center gap-ay-10 rounded-ay-8 border border-ay-b2 bg-ay-bg px-ay-12">
      <span aria-hidden="true" className="font-mono text-ay-base text-ay-a">
        &gt;
      </span>
      <span className="sr-only">New todo</span>
      <input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void submit();
        }}
        placeholder="add a todo… ↵"
        className="min-w-0 flex-1 border-0 bg-transparent font-mono text-ay-sm text-ay-t outline-none placeholder:text-ay-m"
      />
    </label>
  );
}

interface TodosStripProps {
  todos: LaneQuery<TodoItem>;
  /** Phone strip (`m_todos` in d2.py): one column, "All →", no "only you see these". */
  compact?: boolean;
  /** Rows shown (default six; the phone boards draw four in Team and three in Me). */
  maxRows?: number;
}

export function TodosStrip({ todos, compact = false, maxRows }: TodosStripProps) {
  const { create, toggle } = useTodoActions();
  const { rows, total } = pendingTodos(todos.rows, maxRows);
  return (
    <section
      aria-label="My todos"
      className={`flex flex-col rounded-ay-16 border border-ay-b bg-ay-p ${compact ? "gap-ay-4 px-ay-10 py-ay-12" : "gap-ay-10 px-ay-20 py-ay-16"}`}
    >
      <div className={`flex min-w-0 items-center gap-ay-10 ${compact ? "px-ay-4" : ""}`}>
        <span className="inline-flex text-ay-a">
          <PixelIcon name="todos" size={ICON_TITLE} />
        </span>
        <h2 className={`m-ay-0 whitespace-nowrap font-semibold text-ay-t ${compact ? "text-ay-base" : "text-ay-lg"}`}>my todos</h2>
        {todos.status === "success" ? <span className="rounded-ay-pill bg-ay-r px-ay-6 font-mono text-ay-xs text-ay-m">{total}</span> : null}
        <span aria-hidden="true" className="flex-1" />
        <Link
          to="/todos"
          className={`shrink-0 whitespace-nowrap font-mono text-ay-a no-underline ${FOCUS} ${compact ? "inline-flex min-h-ay-40 items-center text-ay-xs" : "text-ay-sm"}`}
        >
          {compact ? "All →" : "All todos →"}
        </Link>
      </div>
      {todos.status === "pending" ? (
        <div className={`grid grid-cols-1 gap-x-ay-24 gap-y-ay-2 ${compact ? "" : "lg:grid-cols-3"}`} aria-busy="true">
          {SKELETONS.map((n) => (
            <Skeleton key={n} className="h-ay-40 w-full bg-ay-b2" />
          ))}
        </div>
      ) : null}
      {todos.status === "error" ? (
        <ErrorState variant="inline" error={todos.error} context={{ operation: "home.todos.list" }} onRetry={todos.refetch} />
      ) : null}
      {todos.status === "success" ? (
        <ul className={`m-ay-0 grid list-none grid-cols-1 gap-x-ay-24 gap-y-ay-2 p-ay-0 ${compact ? "" : "lg:grid-cols-3"}`}>
          {rows.map((todo) => (
            <TodoRow key={todo.id} todo={todo} compact={compact} onToggle={(item) => toggle.mutate(item)} />
          ))}
        </ul>
      ) : null}
      {todos.status === "success" && rows.length === 0 ? <span className="text-ay-sm text-ay-m">No pending todos</span> : null}
      <div className="flex items-center gap-ay-12">
        <QuickAdd onAdd={(title) => create.mutateAsync(title)} busy={create.isPending} />
        {compact ? null : <span className="shrink-0 font-mono text-ay-xs text-ay-m">only you see these</span>}
      </div>
    </section>
  );
}

