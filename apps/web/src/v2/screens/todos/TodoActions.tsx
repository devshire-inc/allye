import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";

import { notifyError, toast, toUserError, useConfirm } from "@v2/ui";

import { useAppUrl } from "@/hooks/use-app-url";
import { todoService, type TodoItem } from "@/services/todo.service";

import { useLocalToday } from "./data/use-local-today";
import {
  todoDetailKey,
  useAddChecklistItem,
  useCompleteTodo,
  useCreateTodo,
  useDeleteTodo,
  useReopenTodo,
  useRescheduleTodo,
  useSetPriority,
  type CreateTodoInput,
  type TodoPriority,
} from "./data/use-todo-mutations";
import { useTodoUserId } from "./data/use-todo-queries";
import { scheduledDay } from "./model/classify";
import { copyTitleOf, TodoActionsContext, type TodoActions } from "./todo-actions-context";
import type { TodosViewContext } from "./todos-types";

// Todo actions (ALY-149.10, AC-09, AC-13, AC-14, BR-08): the one set of handlers behind the row menu of the views and
// the actions menu of the detail panel. Mounted once by TodosScreen so a long list does not create a set of mutation
// hooks per row; a row menu rendered outside the provider (a view tested alone) renders nothing. Every failure goes
// through notifyError (the server message); optimistic updates and rollbacks are the mutation hooks' own.

async function writeClipboard(text: string, ok: string, failed: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(ok);
  } catch {
    toast.error(failed);
  }
}

/** Mounted only while a delete waits for its answer, so the screen needs a ConfirmProvider only then. */
function DeleteGate({ todo, onAnswer }: { todo: TodoItem; onAnswer: (todo: TodoItem, confirmed: boolean) => void }) {
  const confirm = useConfirm();
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void confirm({
      title: "Delete this todo?",
      description: `"${todo.title}" will be removed. This cannot be undone.`,
      confirmLabel: "Delete",
      tone: "danger",
    }).then((confirmed) => onAnswer(todo, confirmed));
  }, [confirm, onAnswer, todo]);
  return null;
}

export function TodoActionsProvider({ ctx, children }: { ctx: TodosViewContext; children: ReactNode }) {
  const queryClient = useQueryClient();
  const userId = useTodoUserId();
  const { today } = useLocalToday();
  const appUrl = useAppUrl();
  const { pathname } = useLocation();
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const reschedule = useRescheduleTodo();
  const priority = useSetPriority();
  const create = useCreateTodo();
  const addItem = useAddChecklistItem();
  const del = useDeleteTodo();
  const [deleting, setDeleting] = useState<TodoItem | null>(null);
  const [duplicating, setDuplicating] = useState<ReadonlySet<string>>(() => new Set());

  // The latest values behind stable handlers (rows must not rerender for a new context object).
  const latest = useRef({ ctx, today, userId, appUrl, pathname, complete, reopen, reschedule, priority, create, addItem, del });
  latest.current = { ctx, today, userId, appUrl, pathname, complete, reopen, reschedule, priority, create, addItem, del };
  const inFlight = useRef(new Set<string>());

  const onAnswer = useMemo(
    () => (todo: TodoItem, confirmed: boolean) => {
      setDeleting(null);
      if (!confirmed) return;
      const { ctx: c, del: remove } = latest.current;
      const wasOpen = c.openTodoId === todo.id;
      // The panel closes first: the todo is gone from every cache at once.
      if (wasOpen) c.setOpenTodoId(null);
      remove.mutateAsync(todo.id).then(
        () => toast.success("Todo deleted"),
        (error: unknown) => {
          if (wasOpen) latest.current.ctx.setOpenTodoId(todo.id);
          notifyError(error, { operation: "todos.delete" });
        },
      );
    },
    [],
  );

  const actions = useMemo<Omit<TodoActions, "today" | "isDuplicating">>(
    () => ({
      open: (todo) => latest.current.ctx.setOpenTodoId(todo.id),
      toggleDone: async (todo) => {
        const closed = todo.status === "completed" || todo.status === "cancelled";
        const hook = closed ? latest.current.reopen : latest.current.complete;
        try {
          await hook.mutateAsync(todo.id);
        } catch (error) {
          notifyError(error, { operation: closed ? "todos.reopen" : "todos.complete" });
        }
      },
      schedule: async (todo, date) => {
        try {
          await latest.current.reschedule.mutateAsync({ id: todo.id, scheduledFor: date });
        } catch (error) {
          notifyError(error, { operation: "todos.schedule" });
        }
      },
      setPriority: async (todo, next) => {
        try {
          await latest.current.priority.mutateAsync({ id: todo.id, priority: next });
        } catch (error) {
          notifyError(error, { operation: "todos.priority" });
        }
      },
      duplicate: async (todo) => {
        if (inFlight.current.has(todo.id)) return;
        inFlight.current.add(todo.id);
        setDuplicating(new Set(inFlight.current));
        try {
          const { today: now, userId: user, create: createHook, addItem: addHook } = latest.current;
          // The checklist only comes with the single-todo read; a failed read stops before anything is created.
          let texts: string[] = [];
          if ((todo.checklist_total ?? 0) > 0 && user !== null) {
            try {
              const detail = await queryClient.fetchQuery({
                queryKey: todoDetailKey(user, todo.id),
                queryFn: () => todoService.getTodo(todo.id),
                staleTime: 0,
              });
              texts = [...(detail.checklist ?? [])].sort((a, b) => a.position - b.position).map((item) => item.text);
            } catch (error) {
              notifyError(error, { operation: "todos.duplicate" });
              return;
            }
          }
          const day = scheduledDay(todo);
          const input: CreateTodoInput = {
            title: copyTitleOf(todo.title),
            priority: todo.priority,
            tags: todo.tags ?? [],
            content: todo.content ?? "",
            // A past date would be refused by the API: the copy keeps the date only when it is today or later.
            ...(day !== null && day >= now ? { scheduledFor: day } : {}),
            ...(todo.category ? { category: todo.category } : {}),
            ...(todo.spec?.state === "ok" ? { specKey: todo.spec.key } : {}),
          };
          let created: TodoItem;
          try {
            created = await createHook.mutateAsync(input);
          } catch (error) {
            notifyError(error, { operation: "todos.duplicate" });
            return;
          }
          let added = 0;
          for (const text of texts) {
            try {
              await addHook.mutateAsync({ todoId: created.id, text });
              added += 1;
            } catch (error) {
              const failure = toUserError(error, { operation: "todos.duplicate" });
              toast.error(`The copy was created with ${added} of ${texts.length} checklist items`, {
                description: failure?.message ?? failure?.title,
              });
              return;
            }
          }
          toast.success("Todo duplicated");
        } finally {
          inFlight.current.delete(todo.id);
          setDuplicating(new Set(inFlight.current));
        }
      },
      copyLink: (todo) => {
        const { appUrl: toUrl, pathname: path, ctx: c } = latest.current;
        // Only the view name (a closed set) and the id: no user text in the URL.
        const query = new URLSearchParams({ view: c.view, todo: todo.id });
        return writeClipboard(toUrl(`${path}?${query.toString()}`), "Link copied", "Could not copy the link");
      },
      copyTitle: (todo) => writeClipboard(todo.title, "Title copied", "Could not copy the title"),
      remove: (todo) => setDeleting(todo),
    }),
    [queryClient],
  );

  const value = useMemo<TodoActions>(
    () => ({ ...actions, today, isDuplicating: (id) => duplicating.has(id) }),
    [actions, today, duplicating],
  );

  return (
    <TodoActionsContext.Provider value={value}>
      {children}
      {deleting ? <DeleteGate key={deleting.id} todo={deleting} onAnswer={onAnswer} /> : null}
    </TodoActionsContext.Provider>
  );
}
