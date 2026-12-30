import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";

import { useAuth } from "@/contexts/auth.context";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useComments } from "@/hooks/use-comments";
import { useProject } from "@/hooks/use-projects";
import { useSpecCoverage } from "@/hooks/use-specs";
import { useTasks } from "@/hooks/use-tasks";
import { kbStrings } from "@/lib/kb-strings";
import { coverageSummary } from "@/lib/projects/anchors";
import type { SpecDetail } from "@/types/projects.types";
import { useCan, useCanProject } from "@v2/access";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { useCreateFlow } from "../create/create-flow";
import { serializeProjectSearch } from "../search-params";
import { CommentsPanel } from "./CommentsPanel";
import { KbSpecPages } from "./KbSpecPages";
import { PanelSection } from "./PanelSection";
import { SpecActionsBar } from "./SpecActionsBar";
import { SpecCoveragePanel } from "./SpecCoveragePanel";
import { SpecDependenciesPanel } from "./SpecDependenciesPanel";
import { SpecEpicField } from "./SpecEpicField";
import { SpecTasksPanel } from "./SpecTasksPanel";
import { useKbSpecPages } from "./use-kb-spec-pages";

// The spec's side panels (ALY-72.6; AC-05, AC-16, BR-03): the lifecycle actions, then Epic, Tasks, Coverage,
// Dependencies, Comments and KB pages with counters from the live lists. Every control is gated through
// @v2/access: `spec.content.edit` (the `canEdit` prop) for the epic, `spec.task.create` for New task,
// `spec.update` for state actions, links and resolving, `kb.spec-pages` for the KB panel. The screen mounts
// this in its side slot (desktop) and in the "Tasks and panels" section (phone).

export interface SpecPanelsProps {
  projectKey: string;
  specKey: string;
  spec: SpecDetail;
  /** The spec-content edit gate (`spec.content.edit`), resolved by the screen through @v2/access. */
  canEdit: boolean;
  /** Phone only: the screen renders the actions bar itself, outside the scroll area, so it never covers a panel. */
  hideBar?: boolean;
}

export function SpecPanels({ projectKey, specKey, spec, canEdit, hideBar = false }: SpecPanelsProps) {
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const [, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const createFlow = useCreateFlow();
  const { data: project } = useProject(projectKey);
  const access = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const canUpdate = access.can("spec.update");
  const canCreateTask = access.can("spec.task.create", { specStatus: spec.status });

  const { data: tasks = [] } = useTasks({ spec_id: spec.id, include_done: true, include_cancelled: true }, { enabled: !!spec.id });
  const { data: coverage } = useSpecCoverage(spec.key);
  const { data: comments = [] } = useComments("spec", spec.id);
  const kbPages = useKbSpecPages(spec.id);
  const showKbPages = useCan("kb.spec-pages", { kbCapabilities: { read: !kbPages.forbidden } });

  const actions = useMemo(() => access.specActions(spec), [access, spec]);
  const summary = useMemo(() => coverageSummary(coverage), [coverage]);

  const openTask = (key: string) => setSearchParams((prev) => serializeProjectSearch({ task: key }, prev));
  // `refs` prefill the composer's refs; the create flow reads them (a plain object, so it stays assignable).
  const createTask = (refs?: string[]) => {
    const request = { projectKey, specKey, ...(refs ? { refs } : {}) };
    createFlow.openTask(request);
  };

  // Counters from the live lists (the detail's task_stats can lag a just-created task).
  const activeTasks = tasks.length > 0 ? tasks.filter((task) => task.status !== "cancelled").length : spec.task_stats?.total;
  const coverageBadge = summary && summary.total > 0 ? `${summary.covered}/${summary.total}` : undefined;
  const openComments = comments.filter((comment) => !comment.resolved_at).length;

  const bar = (
    <SpecActionsBar spec={spec} projectKey={projectKey} actions={actions} userId={user?.id} phone={!desktop} />
  );

  return (
    <div className="flex flex-col gap-ay-16">
      {desktop ? bar : null}
      <PanelSection title="Epic">
        <SpecEpicField projectKey={projectKey} spec={spec} canEdit={canEdit} />
      </PanelSection>
      <PanelSection title="Tasks" count={activeTasks}>
        <SpecTasksPanel
          projectKey={projectKey}
          specKey={specKey}
          taskStats={spec.task_stats}
          tasks={tasks}
          canCreate={canCreateTask}
          onCreateTask={() => createTask()}
        />
      </PanelSection>
      <PanelSection title="Coverage" badge={coverageBadge}>
        <SpecCoveragePanel
          projectKey={projectKey}
          specKey={specKey}
          coverage={coverage}
          canCreateTask={canCreateTask}
          onCreateTaskFor={(anchor) => createTask([anchor])}
          onOpenTask={openTask}
        />
      </PanelSection>
      <PanelSection title="Dependencies">
        <SpecDependenciesPanel
          projectId={spec.project_id}
          projectKey={projectKey}
          specKey={specKey}
          dependencies={spec.dependencies ?? { depends_on: [], consumers: [] }}
          canEdit={canUpdate}
        />
      </PanelSection>
      <PanelSection title="Comments" count={openComments}>
        <CommentsPanel entityType="spec" entityId={spec.id} resolvable canResolve={canUpdate} />
      </PanelSection>
      {showKbPages ? (
        <PanelSection title={kbStrings.rail.specPages.title}>
          <KbSpecPages query={kbPages.query} />
        </PanelSection>
      ) : null}
      {desktop || hideBar ? null : bar}
    </div>
  );
}
