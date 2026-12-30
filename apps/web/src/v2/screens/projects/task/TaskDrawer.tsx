import { useCallback, useEffect, useMemo } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { useEntityProjectKey } from "@/hooks/use-canonical-entity-route";
import { useProject } from "@/hooks/use-projects";
import { useTask, useTasks } from "@/hooks/use-tasks";
import { projectPath, taskPagePath } from "@/lib/projects/routes";
import { queryKeys } from "@/lib/query-keys";
import { PixelIcon } from "@v2/assets";
import { runGuarded } from "@v2/patterns/document/leave-registry";
import {
  Button,
  ErrorState,
  IconButton,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  Skeleton,
} from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";
import { TaskDetail } from "./TaskDetail";
import { useTaskSiblings } from "./useTaskSiblings";

// Task drawer opened by `?task=KEY` on any project / spec / epic route (ALY-72.9; TK-08, TK-19, TK-20, TK-32).
// Sheet: a right drawer from `md`, a full-height sheet below it. "Open in full page" goes to the task route
// (same TaskDetail). A legacy key is replaced by the canonical one in the URL; links use the task's own
// project. Esc keeps the drawer open while an inline field is being edited.

export interface TaskDrawerProps {
  projectKey: string;
  taskKey: string;
  onClose: () => void;
  /** `can("project.task.update")` (canUpdate and project active). Omitted means read-only. */
  canUpdate?: boolean;
}

/** Esc from an inline field (`data-inline-editing`) or the Notes editor only cancels the field. */
function keepDrawerOpenWhileEditing(event: KeyboardEvent) {
  const target = event.target;
  if (target instanceof Element && target.closest("[data-inline-editing], .ProseMirror")) event.preventDefault();
}

export function TaskDrawer({ projectKey, taskKey, onClose, canUpdate = false }: TaskDrawerProps) {
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const { data: task, isLoading, isError, error, refetch } = useTask(taskKey);
  const { projectKey: taskProjectKey } = useEntityProjectKey(task?.project_id, projectKey);
  const linkProjectKey = taskProjectKey ?? projectKey;
  const { data: project } = useProject(linkProjectKey);

  const setTask = useCallback(
    (key: string, replace: boolean) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("task", key);
          return next;
        },
        { replace },
      ),
    [setSearchParams],
  );
  // `goTo` stays raw for the automatic canonical-key redirect (it must never prompt). Previous / next and the
  // dependency links leave the drawer's task, so they ask over unsaved notes (ALY-292.1, D-02).
  const goTo = useCallback((key: string) => setTask(key, true), [setTask]);
  const guardedGoTo = useCallback((key: string) => void runGuarded(() => setTask(key, true)), [setTask]);
  const openTask = useCallback((key: string) => void runGuarded(() => setTask(key, false)), [setTask]);

  // Legacy key (migrated item): show the task's canonical key in the URL (J / K and "Copy link" follow it).
  const canonicalKey = task && task.key !== taskKey ? task.key : undefined;
  useEffect(() => {
    if (canonicalKey) goTo(canonicalKey);
  }, [canonicalKey, goTo]);

  const specFilters = useMemo(
    () => ({ spec_id: task?.spec.id ?? "", include_done: true, include_cancelled: true }),
    [task?.spec.id],
  );
  const { data: specTasks } = useTasks(specFilters, { enabled: !!task?.spec.id });
  const fallback = useMemo(() => ({ queryKey: queryKeys.tasks.list(specFilters), tasks: specTasks }), [specFilters, specTasks]);
  const siblings = useTaskSiblings(canonicalKey ? undefined : taskKey, guardedGoTo, fallback);

  const close = (
    <SheetClose asChild>
      <IconButton variant="ghost" size="sm" label="Close task" icon={<PixelIcon name="close" size={ICON_SM} />} />
    </SheetClose>
  );

  let body;
  if (isLoading) {
    body = (
      <div role="status" aria-label="Loading task" className="flex flex-col gap-ay-12 p-ay-16">
        <Skeleton className="w-1/3" />
        <Skeleton className="w-2/3" />
      </div>
    );
  } else if (isError) {
    body = (
      <div className="flex flex-col items-start gap-ay-12 p-ay-16">
        <ErrorState
          error={error}
          context={{ operation: "task.get", projectKey, entityKey: taskKey }}
          onRetry={() => void refetch()}
          onNavigate={navigate}
          className="w-full"
        />
        <Button size="sm" variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  } else if (!task) {
    body = (
      <div className="flex flex-col items-start gap-ay-8 p-ay-16">
        <p className="m-ay-0 text-ay-base font-semibold">Task not found</p>
        <p className="m-ay-0 text-ay-sm text-ay-m">{`${taskKey} doesn't exist or you don't have access to it.`}</p>
        <Button asChild size="sm" variant="secondary">
          <a href={projectPath(projectKey, "tasks")} onClick={(e) => { e.preventDefault(); onClose(); navigate(projectPath(projectKey, "tasks")); }}>
            Go to tasks
          </a>
        </Button>
      </div>
    );
  } else {
    body = (
      <TaskDetail
        key={task.id}
        variant="drawer"
        task={task}
        projectKey={linkProjectKey}
        project={project}
        canUpdate={canUpdate}
        siblings={siblings}
        onOpenTask={openTask}
        fullPagePath={taskPagePath(linkProjectKey, task.key)}
        toolbarEnd={close}
      />
    );
  }

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="h-ay-dvh-safe max-h-ay-dvh-safe md:h-dvh md:max-h-dvh" onEscapeKeyDown={keepDrawerOpenWhileEditing}>
        <SheetTitle className="sr-only">{taskKey}</SheetTitle>
        <SheetDescription className="sr-only">Task details</SheetDescription>
        {isLoading || isError || !task ? <div className="flex justify-end p-ay-8">{close}</div> : null}
        {body}
      </SheetContent>
    </Sheet>
  );
}
