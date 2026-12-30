import { useCallback, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";

import { PixelIcon } from "@v2/assets";
import { ChecklistEditor, SpecLinkField, TodoDetailPanel, type TodoDetailData, type TodoDetailField, type TodoDetailSpec } from "@v2/patterns";
import {
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Skeleton,
  toUserError,
  type UserError,
} from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { useAppUrl } from "@/hooks/use-app-url";
import { useIsMobile } from "@/hooks/use-mobile";
import { specPath } from "@/lib/projects/routes";
import { todoService, type TodoItem } from "@/services/todo.service";

import { useLocalToday } from "./data/use-local-today";
import {
  todoDetailKey,
  useAddChecklistItem,
  useDeleteChecklistItem,
  useEditChecklistItem,
  useEditTodo,
  useLinkSpec,
  useMoveChecklistItem,
  useRescheduleTodo,
  useSetPriority,
  useSetTags,
  useSetTodoStatus,
  useToggleChecklistItem,
} from "./data/use-todo-mutations";
import { todoRetry, useTodoUserId } from "./data/use-todo-queries";
import { scheduledDay } from "./model/classify";
import { isPriority } from "./model/constants";
import { TodoRowMenu } from "./TodoRowMenu";
import type { TodosViewContext } from "./todos-types";
import { ScheduleMenu } from "./views/ScheduleMenu";

// Detail host (ALY-149.10, AC-09, AC-13..AC-15, BR-08): shows the todo named by `?todo=` in TodoDetailPanel.
// Desktop (the shell's useIsMobile is false, >= 1024): a right panel over the content, which covers the rail area as
// the prototype does; below it: a Sheet (a bottom sheet on phones). The id is untrusted text: it must look like a
// UUID before any request, and an id that is malformed, unknown or foreign shows the SAME neutral "Todo not found"
// panel (the id and the server text are never rendered). The panel is keyed by the todo id.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The API answers 404 for an unknown and a foreign id; these never reveal which.
const NOT_FOUND_STATUSES = new Set([400, 403, 404]);

function statusOf(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

function toDetailData(item: TodoItem): TodoDetailData {
  const spec = item.spec;
  return {
    id: item.id,
    title: item.title,
    content: item.content ?? "",
    status: item.status,
    priority: isPriority(item.priority) ? item.priority : "medium",
    category: item.category ? item.category : null,
    tags: item.tags ?? [],
    scheduledFor: scheduledDay(item),
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    closedAt: item.closed_at ?? item.completed_at ?? null,
    spec: spec?.state === "ok" ? { state: "ok", key: spec.key, title: spec.title, status: spec.status } : spec ? { state: "unavailable" } : null,
    checklistDone: item.checklist_done ?? 0,
    checklistTotal: item.checklist_total ?? 0,
  };
}

function NotFound({ onClose }: { onClose: () => void }) {
  return (
    <EmptyState
      title="Todo not found"
      description="This todo does not exist or is not available to you."
      action={
        <Button variant="secondary" size="sm" onClick={onClose}>
          Close
        </Button>
      }
    />
  );
}

function DetailSkeleton() {
  return (
    <div role="status" aria-label="Loading todo" className="flex flex-col gap-ay-12 p-ay-20">
      <Skeleton shape="block" />
      <Skeleton />
      <Skeleton />
      <Skeleton shape="block" />
    </div>
  );
}

interface DetailBodyProps {
  id: string;
  layout: "panel" | "sheet";
  onClose: () => void;
}

function DetailBody({ id, layout, onClose }: DetailBodyProps) {
  const userId = useTodoUserId();
  const { today } = useLocalToday();
  const appUrl = useAppUrl();
  const valid = UUID.test(id);
  const query = useQuery({
    queryKey: todoDetailKey(userId ?? "", id),
    queryFn: () => todoService.getTodo(id),
    enabled: valid && userId !== null,
    retry: todoRetry,
  });
  const setStatus = useSetTodoStatus();
  const setPriority = useSetPriority();
  const setTags = useSetTags();
  const edit = useEditTodo();
  const reschedule = useRescheduleTodo();
  const linkSpec = useLinkSpec();
  const addItem = useAddChecklistItem();
  const toggleItem = useToggleChecklistItem();
  const editItem = useEditChecklistItem();
  const deleteItem = useDeleteChecklistItem();
  const moveItem = useMoveChecklistItem();
  const [pending, setPending] = useState<Partial<Record<TodoDetailField, boolean>>>({});
  const [error, setError] = useState<UserError | undefined>();

  // One field's save: pending flag while in flight, the failure converted for the panel (under the field), and the
  // rejection handed back so the panel restores the edited input. The mutation hooks restore the cache.
  const save = useCallback(async (field: TodoDetailField, operation: string, run: () => Promise<unknown>) => {
    setPending((prev) => ({ ...prev, [field]: true }));
    setError(undefined);
    try {
      await run();
    } catch (failure) {
      const user = toUserError(failure, { operation });
      if (user) setError({ ...user, fields: { ...user.fields, [field]: user.message ?? user.title } });
      throw failure;
    } finally {
      setPending((prev) => ({ ...prev, [field]: false }));
    }
  }, []);

  if (!valid) return <NotFound onClose={onClose} />;
  if (query.isError) {
    const status = statusOf(query.error);
    if (status !== undefined && NOT_FOUND_STATUSES.has(status)) return <NotFound onClose={onClose} />;
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} context={{ operation: "todos.detail" }} />;
  }
  const item = query.data;
  if (!item) return <DetailSkeleton />;

  const specLink = item.spec?.state === "ok" ? item.spec : null;
  const hrefForSpec = (spec: TodoDetailSpec) => (specLink ? appUrl(specPath(specLink.project_key, spec.key)) : "#");
  const renderSchedule = (trigger: ReactElement): ReactNode => (
    <ScheduleMenu
      today={today}
      allowClear
      onPick={(date) =>
        void save("schedule", "todos.schedule", () => reschedule.mutateAsync({ id, scheduledFor: date })).catch(() => undefined)
      }
    >
      {trigger}
    </ScheduleMenu>
  );

  const items = item.checklist ?? [];
  const doneOf = (itemId: string) => items.find((i) => i.id === itemId)?.done;
  const checklist = (
    <ChecklistEditor
      items={items.map((i) => ({ id: i.id, text: i.text, done: i.done }))}
      onAdd={(text) => save("checklist", "todos.checklist.add", () => addItem.mutateAsync({ todoId: id, text }))}
      onToggle={(itemId, done) =>
        save("checklist", "todos.checklist.toggle", () =>
          toggleItem.mutateAsync({ todoId: id, itemId, done, wasDone: doneOf(itemId) }),
        )
      }
      onEdit={(itemId, text) => save("checklist", "todos.checklist.edit", () => editItem.mutateAsync({ todoId: id, itemId, text }))}
      onRemove={(itemId) =>
        save("checklist", "todos.checklist.remove", () => deleteItem.mutateAsync({ todoId: id, itemId, wasDone: doneOf(itemId) }))
      }
      onMove={(move) => save("checklist", "todos.checklist.move", () => moveItem.mutateAsync({ todoId: id, ...move }))}
    />
  );
  const specField = (
    <SpecLinkField
      spec={toDetailData(item).spec}
      hrefForSpec={hrefForSpec}
      onLink={(specKey) => save("spec", "todos.link", () => linkSpec.mutateAsync({ id, specKey }))}
      onUnlink={() => save("spec", "todos.unlink", () => linkSpec.mutateAsync({ id, specKey: null }))}
    />
  );

  return (
    <TodoDetailPanel
      key={item.id}
      todo={toDetailData(item)}
      today={today}
      layout={layout}
      pending={pending}
      error={error}
      hrefForSpec={hrefForSpec}
      specField={specField}
      checklist={checklist}
      renderSchedule={renderSchedule}
      actions={<TodoRowMenu todo={item} hideOpen />}
      onTitleChange={(title) => save("title", "todos.rename", () => edit.mutateAsync({ id, title }))}
      onNotesChange={(content) => save("notes", "todos.notes", () => edit.mutateAsync({ id, content }))}
      onCategoryChange={(category) => save("category", "todos.category", () => edit.mutateAsync({ id, category }))}
      onStatusChange={(status) => save("status", "todos.status", () => setStatus.mutateAsync({ id, status }))}
      onPriorityChange={(priority) => save("priority", "todos.priority", () => setPriority.mutateAsync({ id, priority }))}
      onTagsChange={(tags) => save("tags", "todos.tags", () => setTags.mutateAsync({ id, tags }))}
      onUnlinkSpec={() => save("spec", "todos.unlink", () => linkSpec.mutateAsync({ id, specKey: null }))}
    />
  );
}

export function TodoDetailHost({ ctx }: { ctx: TodosViewContext }) {
  const mobile = useIsMobile();
  const id = ctx.openTodoId;
  const { setOpenTodoId } = ctx;
  const close = useCallback(() => setOpenTodoId(null), [setOpenTodoId]);
  if (!id) return null;

  if (mobile) {
    return (
      <Sheet open onOpenChange={(open) => (open ? undefined : close())}>
        <SheetContent aria-describedby={undefined} className="p-ay-0 pb-ay-safe-bottom pl-ay-safe-left pr-ay-safe-right md:pt-ay-safe-top">
          <SheetHeader>
            <SheetTitle>Todo</SheetTitle>
            <SheetClose asChild>
              <Button variant="ghost" size="sm">
                Close
              </Button>
            </SheetClose>
          </SheetHeader>
          <DetailBody key={id} id={id} layout="sheet" onClose={close} />
        </SheetContent>
      </Sheet>
    );
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented) close();
  };
  return (
    <aside
      aria-label="Todo"
      onKeyDown={onKeyDown}
      className={cn(
        "fixed bottom-ay-12 right-ay-12 top-ay-12 z-10 flex w-full max-w-lg flex-col overflow-y-auto",
        "rounded-ay-16 border border-ay-b2 bg-ay-p shadow-ay-drawer animate-ay-drawer",
      )}
    >
      <div className="flex justify-end px-ay-12 pt-ay-12">
        <IconButton label="Close" size="sm" icon={<PixelIcon name="close" />} onClick={close} />
      </div>
      <DetailBody key={id} id={id} layout="panel" onClose={close} />
    </aside>
  );
}
