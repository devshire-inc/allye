import { useMemo, useState } from "react";

import { useAuth } from "@/contexts/auth.context";
import { useArchiveProject, useProjects, useUnarchiveProject } from "@/hooks/use-projects";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useProjectsRealtime } from "@/hooks/use-projects-realtime";
import { matchesProjectSearch } from "@/lib/projects/board";
import { ALL_TEAMS } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import type { ProjectFilterDto, ProjectSummary } from "@/types/projects.types";
import { RequirePermission, useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { FilterBar, type FilterBarValue, type FilterDefinition } from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import {
  Button,
  Card,
  DotGrid,
  EmptyState,
  ErrorState,
  IconButton,
  MonoTitle,
  Skeleton,
  Tabs,
  TabsList,
  TabsTrigger,
  useConfirm,
} from "@v2/ui";

import { CreateHost } from "./create/CreateHost";
import { useCreateFlow } from "./create/create-flow";
import { ProjectCard } from "./list/ProjectCard";

type StatusFilter = "active" | "archived" | "all";

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
  { value: "all", label: "All statuses" },
] as const;

const SKELETON_COUNT = 3;
const PLUS = 16 as const;

/** The projects list (P-List / PM-List). Gated by `route.projects`; the content mounts only when allowed. */
export function ProjectsList() {
  return (
    <RequirePermission gate="route.projects">
      <ProjectsListContent />
    </RequirePermission>
  );
}

function ProjectsListContent() {
  const { teams, currentTeamId } = useAuth();
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const confirm = useConfirm();
  const createFlow = useCreateFlow();
  const archive = useArchiveProject();
  const unarchive = useUnarchiveProject();

  // The team filter defaults to the active team; a manual choice is dropped when the active team changes
  // (v1 pages/Projects.tsx:26-41).
  const [base, setBase] = useState<{ status: StatusFilter; q: string }>({ status: "active", q: "" });
  const [teamChoice, setTeamChoice] = useState<{ teamId: string; activeTeamId: string | null } | null>(null);
  const activeTeamId = currentTeamId ?? null;
  const teamId = teamChoice && teamChoice.activeTeamId === activeTeamId ? teamChoice.teamId : (activeTeamId ?? ALL_TEAMS);

  useProjectsRealtime();

  const apiFilters: ProjectFilterDto = {
    ...(teamId !== ALL_TEAMS ? { team_id: teamId } : {}),
    ...(base.status !== "all" ? { status: base.status } : {}),
  };
  // "All teams" opts out of the selected-team default (ALY-156 D-03, BR-10).
  const { data: projects = [], isLoading, isError, error, refetch } = useProjects(
    apiFilters,
    teamId === ALL_TEAMS ? { allTeams: true } : {},
  );

  const canCreate = useCan("projects.create", {
    projectTeamId: teamId !== ALL_TEAMS ? teamId : (currentTeamId ?? null),
    projectStatus: undefined,
  });

  const visible = useMemo(() => projects.filter((p) => matchesProjectSearch(p, base.q)), [projects, base.q]);
  const teamName = teamId !== ALL_TEAMS ? (teams ?? []).find((t) => t.id === teamId)?.name : undefined;

  const teamList = teams ?? [];
  const definitions: FilterDefinition[] = [
    ...(teamList.length > 0
      ? [{ id: "team", label: "team", options: [{ value: ALL_TEAMS, label: "All teams" }, ...teamList.map((t) => ({ value: t.id, label: t.name }))] }]
      : []),
    // Below md the status is the segmented control of PM-List, not a filter chip.
    ...(desktop ? [{ id: "status", label: "status", options: STATUS_OPTIONS }] : []),
  ];
  const barValue: FilterBarValue = {
    search: base.q,
    filters: {
      ...(teamList.length > 0 ? { team: teamId } : {}),
      ...(desktop ? { status: base.status } : {}),
    },
  };
  const onFilterChange = (next: FilterBarValue) => {
    setBase((prev) => ({
      q: next.search,
      status: desktop ? ((next.filters.status as StatusFilter | undefined) ?? "all") : prev.status,
    }));
    if (teamList.length > 0) setTeamChoice({ teamId: next.filters.team ?? ALL_TEAMS, activeTeamId });
  };

  const toggleArchive = async (project: ProjectSummary) => {
    const archived = project.status === "archived";
    const ok = await confirm({
      title: archived ? PROJECTS_LABELS.unarchiveProjectTitle : PROJECTS_LABELS.archiveProjectTitle,
      description: `${project.name} (${project.key}) — ${
        archived ? PROJECTS_LABELS.unarchiveProjectDescription : PROJECTS_LABELS.archiveProjectDescription
      }`,
      confirmLabel: archived ? PROJECTS_LABELS.unarchive : PROJECTS_LABELS.archive,
    });
    if (!ok) return;
    // The hooks own the success toast and the error toast (one surface per failure).
    (archived ? unarchive : archive).mutate(project.key);
  };

  const newProject = canCreate ? (
    <Button onClick={() => createFlow.openProject()} leadingIcon={<PixelIcon name="plus" size={PLUS} />}>
      {PROJECTS_LABELS.newProject}
    </Button>
  ) : null;

  const eyebrow = desktop
    ? `$ ${teamName ? `${teamName.toLowerCase()} / ` : ""}projects`
    : `$ ${teamName ? teamName.toLowerCase() : "projects"}`;

  return (
    <div className="relative isolate flex min-h-full flex-col gap-ay-24 px-ay-16 pb-ay-40 pt-ay-24 md:px-ay-40 md:pt-ay-40">
      {desktop ? <DotGrid page className="-z-10" /> : null}
      <header className="relative flex items-end gap-ay-16">
        <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-10">
          <span className="font-mono text-ay-md text-ay-a">{eyebrow}</span>
          <div className="flex items-baseline gap-ay-12">
            <MonoTitle size={desktop ? "5xl" : "4xl"} cursor>
              projects
            </MonoTitle>
            {desktop ? (
              <span aria-label={`${visible.length} projects`} className="font-mono text-ay-lg font-medium text-ay-m">
                {visible.length}
              </span>
            ) : null}
          </div>
        </div>
        {desktop ? (
          newProject
        ) : canCreate ? (
          <IconButton
            label={PROJECTS_LABELS.newProject}
            variant="primary"
            icon={<PixelIcon name="plus" size={PLUS} />}
            onClick={() => createFlow.openProject()}
          />
        ) : null}
      </header>

      <div className="relative flex flex-col gap-ay-12">
        <FilterBar
          filters={definitions}
          value={barValue}
          onChange={onFilterChange}
          searchLabel="Search projects"
          searchPlaceholder="search by name or key…"
          resultsLabel={`Show ${visible.length} projects`}
        />
        {desktop ? null : (
          <Tabs value={base.status} onValueChange={(status) => setBase((prev) => ({ ...prev, status: status as StatusFilter }))}>
            <TabsList aria-label="Status" className="grid w-full grid-cols-3">
              {STATUS_OPTIONS.map((option) => (
                <TabsTrigger key={option.value} value={option.value}>
                  {option.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
      </div>

      <section aria-label="Projects" className="relative">
        {isLoading ? (
          <div className="grid grid-cols-1 gap-ay-16 md:grid-cols-2 xl:grid-cols-3" role="status" aria-label="Loading projects">
            {Array.from({ length: SKELETON_COUNT }).map((_, i) => (
              <Card key={i} data-testid="project-skeleton" padding="16">
                <Skeleton shape="block" />
                <Skeleton className="w-1/2" />
                <Skeleton />
                <Skeleton />
              </Card>
            ))}
          </div>
        ) : isError ? (
          <ErrorState error={error} context={{ operation: "project.list" }} onRetry={() => void refetch()} />
        ) : visible.length === 0 ? (
          <EmptyState
            icon={<PixelIcon name="projects" size={PLUS} />}
            title={base.q ? "No projects match your search" : "No projects yet"}
            description={base.q ? "Try a different name or key." : "Create a project to start writing specs and tracking tasks."}
            action={!base.q ? newProject : undefined}
          />
        ) : (
          <div className="grid grid-cols-1 gap-ay-16 md:grid-cols-2 xl:grid-cols-3">
            {visible.map((project) => (
              <ProjectCard key={project.id} project={project} compact={!desktop} onToggleArchive={toggleArchive} />
            ))}
          </div>
        )}
      </section>
      <CreateHost />
    </div>
  );
}

export default ProjectsList;
