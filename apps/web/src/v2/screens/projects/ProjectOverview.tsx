// Project overview tab (ALY-72.3: AC-02, AC-12). KPIs, specs by status, recently
// updated specs and epics progress, with the v1 empty, loading and failure states. Prototype P-Overview /
// PM-Overview: epics come first below `md`. Normalized: the 1fr / 520px split is a 2:1 grid (D-14).
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "./group/icon-sizes";
import { useNavigate } from "react-router-dom";

import { useProjectOverview } from "@/hooks/use-projects";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { useMediaQuery } from "@/hooks/use-media-query";
import { activeSpecsCount } from "@/lib/projects/format";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { projectPath } from "@/lib/projects/routes";
import type { SpecStatus } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, EmptyState, ErrorState, isNotFoundError, Skeleton } from "@v2/ui";

import type { ProjectTabProps } from "./contracts";
import { useCreateFlow } from "./create/create-flow";
import { EpicsCard } from "./group/overview/EpicsCard";
import { KpiGrid } from "./group/overview/KpiGrid";
import { RecentSpecs } from "./group/overview/RecentSpecs";
import { SpecsByStatus } from "./group/overview/SpecsByStatus";
import { useProjectScreenContext } from "./project-context";

export function ProjectOverview({ project }: ProjectTabProps) {
  const mobile = !useMediaQuery(MD_MEDIA_QUERY);
  const navigate = useNavigate();
  const { can } = useProjectScreenContext();
  const create = useCreateFlow();
  const { data: overview, isLoading, isError, error, refetch } = useProjectOverview(project.key);
  const canCreateEpic = can("project.epic.create");
  const openEpic = canCreateEpic ? () => create.openEpic({ projectKey: project.key }) : null;

  const newEpicButton = openEpic ? (
    <Button size="sm" variant="secondary" leadingIcon={<PixelIcon name="plus" size={ICON_XS} />} onClick={openEpic}>
      {PROJECTS_LABELS.newEpic}
    </Button>
  ) : null;

  const pad = mobile ? "p-ay-16 pb-ay-40" : "px-ay-40 py-ay-24 pb-ay-40";

  if (isLoading) {
    return (
      <div className={`flex flex-col gap-ay-16 ${pad}`} role="status" aria-label="Loading overview" data-layout={mobile ? "mobile" : "desktop"}>
        <div className="grid grid-cols-2 gap-ay-12 md:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} shape="block" className="h-ay-52" />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-ay-16 md:grid-cols-2">
          <Skeleton shape="block" className="h-ay-52" />
          <Skeleton shape="block" className="h-ay-52" />
        </div>
      </div>
    );
  }

  if (isError || !overview) {
    return (
      <div className={`flex flex-col items-start gap-ay-12 ${pad}`} data-layout={mobile ? "mobile" : "desktop"}>
        {isError ? (
          <ErrorState
            error={error}
            context={{ operation: "project.overview", projectKey: project.key }}
            onRetry={() => void refetch()}
            retryable={!isNotFoundError(error)}
            onNavigate={navigate}
            className="w-full"
          />
        ) : (
          <EmptyState
            icon={<PixelIcon name="barchart" size={ICON_LG} />}
            title={PROJECTS_LABELS.overviewUnavailable}
            className="w-full"
          />
        )}
        {newEpicButton}
      </div>
    );
  }

  if (overview.specs_total === 0 && overview.epics.length === 0) {
    return (
      <div className={pad} data-layout={mobile ? "mobile" : "desktop"}>
        <EmptyState
          icon={<PixelIcon name="barchart" size={ICON_LG} />}
          title="Nothing to show yet"
          description="Create an epic or a spec to start tracking progress."
          action={
            <div className="flex gap-ay-8">
              {newEpicButton}
              <Button size="sm" variant="secondary" onClick={() => navigate(projectPath(project.key, "specs"))}>
                Go to specs
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const { count, cancelled } = activeSpecsCount(overview);
  const openSpecsByStatus = (status: SpecStatus) =>
    navigate(
      projectPath(project.key, "specs", {
        view: "list",
        group: "status",
        status,
        ...(status === "cancelled" ? { cancelled: "1" } : {}),
      }),
    );

  return (
    <div className={`flex flex-col gap-ay-16 ${pad}`} data-layout={mobile ? "mobile" : "desktop"}>
      <KpiGrid overview={overview} />
      <div className="grid grid-cols-1 items-start gap-ay-16 md:grid-cols-3">
        {/* Below `md` the epics (the actionable list) come first, as in PM-Overview. */}
        <EpicsCard projectKey={project.key} epics={overview.epics} onNewEpic={openEpic} className="md:order-2" />
        <div className="flex flex-col gap-ay-16 md:order-1 md:col-span-2">
          <SpecsByStatus
            byStatus={overview.specs_by_status}
            total={count}
            cancelled={cancelled}
            onSelectStatus={openSpecsByStatus}
          />
          <RecentSpecs projectId={project.id} projectKey={project.key} />
        </div>
      </div>
    </div>
  );
}

export default ProjectOverview;
