// Project route group (ALY-72.3: AC-02, AC-10, AC-12). Replaces v1 ProjectPage: header
// (KB link, actions, app chips), tabs and the tab body, with NO <Outlet>. The tab is chosen from the
// pathname (overview, specs, tasks, settings); the bare group path redirects to overview as v1's index
// route does, and the graph is the tasks tab with ?view=graph (v1 ProjectTasksTab). `?task=` opens the task
// drawer on every tab. Registered by ALY-72.12 as the `project` route id.
import { useMemo } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { useMediaQuery } from "@/hooks/use-media-query";
import { useProject } from "@/hooks/use-projects";
import { useProjectsRealtime } from "@/hooks/use-projects-realtime";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { PROJECT_TABS, projectPath, projectsPath, type ProjectTab } from "@/lib/projects/routes";
import { RequirePermission, useCanProject } from "@v2/access";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Button, EmptyState, ErrorState, isNotFoundError, Skeleton } from "@v2/ui";

import { CreateHost } from "./create/CreateHost";
import { ProjectHeader } from "./group/ProjectHeader";
import { ProjectOverview } from "./ProjectOverview";
import { ProjectScreenContext, type ProjectScreenContextValue } from "./project-context";
import { ProjectSettings } from "./ProjectSettings";
import { parseProjectSearch, serializeProjectSearch } from "./search-params";
import { SpecsTab } from "./SpecsTab";
import { TaskDrawer } from "./task/TaskDrawer";
import { TasksTab } from "./TasksTab";

/** `/projects/:projectKey/<tab>`: the tab segment, or null for the bare group path (and anything else). */
function tabFromPathname(pathname: string): ProjectTab | null {
  const segment = pathname.split("/").filter(Boolean)[2];
  return PROJECT_TABS.find((tab) => tab === segment) ?? null;
}

function ProjectGroupBody() {
  const { projectKey = "" } = useParams<{ projectKey: string }>();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const mobile = !useMediaQuery(MD_MEDIA_QUERY);
  const { data: project, isLoading, isError, error, refetch } = useProject(projectKey);
  const { can } = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });

  useProjectsRealtime(project?.id);

  const context = useMemo<ProjectScreenContextValue | null>(() => (project ? { project, can } : null), [project, can]);

  if (isLoading) {
    return (
      <div className="flex h-full flex-col gap-ay-16 p-ay-24" role="status" aria-label="Loading project">
        <Skeleton shape="block" className="h-ay-52" />
        <Skeleton shape="block" className="h-ay-52" />
      </div>
    );
  }

  const backToProjects = (
    <Button asChild variant="secondary" size="sm">
      <Link to={projectsPath()}>Back to projects</Link>
    </Button>
  );

  if (isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-ay-12 p-ay-24">
        <ErrorState
          error={error}
          context={{ operation: "project.load", projectKey }}
          onRetry={() => void refetch()}
          retryable={!isNotFoundError(error)}
          onNavigate={navigate}
        />
        {backToProjects}
      </div>
    );
  }

  if (!project || !context) {
    return (
      <div className="flex h-full items-center justify-center p-ay-24">
        <EmptyState
          title={PROJECTS_LABELS.projectNotFound}
          description={`No project with key "${projectKey}" is available.`}
          action={backToProjects}
        />
      </div>
    );
  }

  const tab = tabFromPathname(pathname);
  if (!tab) return <Navigate to={projectPath(project.key, "overview")} replace />;

  const search = parseProjectSearch(searchParams);
  const tabProps = { projectKey: project.key, project };
  const closeTask = () =>
    setSearchParams((prev) => serializeProjectSearch({ task: undefined }, prev), { replace: true });

  return (
    <ProjectScreenContext.Provider value={context}>
      <div className="flex h-full flex-col" data-testid="project-group">
        <ProjectHeader
          project={project}
          tab={tab}
          mobile={mobile}
          onSelectTab={(next) => navigate(projectPath(project.key, next))}
        />
        <div role="tabpanel" aria-label={`Project ${tab}`} className="min-h-0 flex-1 overflow-auto">
          {tab === "overview" ? <ProjectOverview {...tabProps} /> : null}
          {tab === "specs" ? <SpecsTab {...tabProps} /> : null}
          {tab === "tasks" ? <TasksTab {...tabProps} /> : null}
          {tab === "settings" ? <ProjectSettings {...tabProps} /> : null}
        </div>
        {search.task ? (
          <TaskDrawer
            projectKey={project.key}
            taskKey={search.task}
            onClose={closeTask}
            canUpdate={can("project.task.update")}
          />
        ) : null}
        <CreateHost />
      </div>
    </ProjectScreenContext.Provider>
  );
}

export function ProjectGroup() {
  return (
    <RequirePermission gate="route.project">
      <ProjectGroupBody />
    </RequirePermission>
  );
}

export default ProjectGroup;
