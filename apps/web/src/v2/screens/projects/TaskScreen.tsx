import { useCallback, useMemo } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { useCanonicalEntityRoute } from "@/hooks/use-canonical-entity-route";
import { useProject } from "@/hooks/use-projects";
import { useProjectsRealtime } from "@/hooks/use-projects-realtime";
import { useTask, useTasks } from "@/hooks/use-tasks";
import { projectPath, specPath, taskPagePath } from "@/lib/projects/routes";
import { queryKeys } from "@/lib/query-keys";
import { RequirePermission, useCanProject } from "@v2/access";
import { runGuarded } from "@v2/patterns/document/leave-registry";
import { Button, EmptyState, ErrorState, isNotFoundError, Skeleton } from "@v2/ui";

import { TaskDetail } from "./task/TaskDetail";
import { useTaskSiblings } from "./task/useTaskSiblings";

// v2 task screen (ALY-72.9; AC-08, AC-12, AC-16, BR-03). `/projects/:projectKey/tasks/:taskKey`: the task
// drawer's content as a full page, shareable, with previous / next (J / K) over the list the user came from
// (falling back to the spec's tasks). Fields and transitions are gated in TaskDetail through @v2/access.

const CRUMB =
  "inline-flex h-ay-32 items-center rounded-ay-pill border border-ay-b2 bg-ay-bg px-ay-12 font-mono text-ay-sm text-ay-t2 no-underline";

function TaskScreenBody() {
  const { projectKey = "", taskKey = "" } = useParams<{ projectKey: string; taskKey: string }>();
  const navigate = useNavigate();
  const { data: task, isLoading, isError, error, refetch } = useTask(taskKey);
  const { data: project } = useProject(projectKey);
  const access = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  useProjectsRealtime(task?.project_id);
  // Legacy / other-project keys (migrated items): continue on the task's canonical URL.
  const { redirecting } = useCanonicalEntityRoute({
    entity: task,
    routeKey: taskKey,
    routeProjectKey: projectKey,
    buildPath: taskPagePath,
    detailKey: queryKeys.tasks.detail,
  });

  // Previous / next and the dependency links leave the page, so they ask over unsaved notes (ALY-292.1, D-02).
  const goTo = useCallback(
    (key: string) => void runGuarded(() => navigate(taskPagePath(projectKey, key), { replace: true })),
    [navigate, projectKey],
  );
  const openTask = useCallback(
    (key: string) => void runGuarded(() => navigate(taskPagePath(projectKey, key))),
    [navigate, projectKey],
  );
  // Opened by URL (no list to come from): previous / next follow the spec's task list.
  const specFilters = useMemo(
    () => ({ spec_id: task?.spec.id ?? "", include_done: true, include_cancelled: true }),
    [task?.spec.id],
  );
  const { data: specTasks } = useTasks(specFilters, { enabled: !!task?.spec.id });
  const fallback = useMemo(() => ({ queryKey: queryKeys.tasks.list(specFilters), tasks: specTasks }), [specFilters, specTasks]);
  const siblings = useTaskSiblings(task && !redirecting ? taskKey : undefined, goTo, fallback);

  if (isLoading || redirecting) {
    return (
      <div role="status" aria-label="Loading task" className="flex h-full flex-col gap-ay-12 p-ay-24">
        <Skeleton className="w-1/3" />
        <Skeleton className="w-2/3" />
        <Skeleton className="w-1/2" />
      </div>
    );
  }

  const toTasks = (
    <Button asChild size="sm" variant="secondary">
      <Link to={projectPath(projectKey, "tasks")}>Go to tasks</Link>
    </Button>
  );

  if (isError) {
    return (
      <div className="flex h-full flex-col items-start gap-ay-12 p-ay-24">
        <ErrorState
          error={error}
          context={{ operation: "task.get", projectKey, entityKey: taskKey }}
          onRetry={() => void refetch()}
          retryable={!isNotFoundError(error)}
          onNavigate={navigate}
          className="w-full"
        />
        {toTasks}
      </div>
    );
  }
  if (!task) {
    return (
      <div className="h-full p-ay-24">
        <EmptyState title="Task not found" description={`${taskKey} doesn't exist or you don't have access to it.`} action={toTasks} />
      </div>
    );
  }

  const breadcrumb = (
    <nav aria-label="Task location" className="flex min-w-ay-0 items-center gap-ay-6">
      <Link to={projectPath(projectKey, "overview")} className={`${CRUMB} truncate`}>
        {project?.name ?? projectKey}
      </Link>
      <Link to={projectPath(projectKey, "tasks")} className={CRUMB}>
        Tasks
      </Link>
      <Link to={specPath(projectKey, task.spec.key)} className={`${CRUMB} text-ay-blue`}>
        {task.spec.key}
      </Link>
      <span aria-current="page" className={`${CRUMB} text-ay-a`}>
        {task.key}
      </span>
    </nav>
  );

  return (
    <TaskDetail
      key={task.id}
      variant="page"
      task={task}
      projectKey={projectKey}
      project={project}
      canUpdate={access.can("task.update")}
      siblings={siblings}
      onOpenTask={openTask}
      breadcrumb={breadcrumb}
    />
  );
}

export function TaskScreen() {
  return (
    <RequirePermission gate="route.task">
      <TaskScreenBody />
    </RequirePermission>
  );
}

export default TaskScreen;
