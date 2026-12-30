import type { CoverageSummary } from "@/lib/projects/anchors";
import type { Participant } from "@/lib/projects/participants";
import type { ActivityEvent } from "@/types/activity-event";
import type { SpecApproval, SpecCoverage, SpecDetail, Task } from "@/types/projects.types";
import { SideCard } from "@v2/patterns";

import { CommentsPanel } from "../panels/CommentsPanel";
import { SpecCoveragePanel } from "../panels/SpecCoveragePanel";
import { SpecDependenciesPanel } from "../panels/SpecDependenciesPanel";
import { SpecTasksPanel } from "../panels/SpecTasksPanel";
import { SpecHistory } from "./SpecHistory";
import { specPanelCounts, specPanelMeta, specPanelTitle, type SpecPanelId } from "./spec-model";
import { SpecActivity, SpecApprovals, SpecParticipants } from "./SpecTabBodies";

// The spec's floating sidebar card (ALY-131.2; AC-03, AC-05..AC-10, BR-05, D-05, D-10, D-12): one panel at a
// time, picked by the dock. Presentational: props in, intents out; gates arrive as booleans resolved by the
// screen through @v2/access. The wrapper never covers the dock (bottom-ay-dock-clear) and nothing animates.

export interface SpecSidebarProps {
  projectKey: string;
  specKey: string;
  spec: SpecDetail;
  /** Every task of the spec, cancelled included (the Tasks panel filters with its toggles). */
  tasks: Task[];
  coverage?: SpecCoverage | null;
  summary: CoverageSummary | null;
  events: ActivityEvent[];
  eventsLoading?: boolean;
  approvals: SpecApproval[];
  participants: Participant[];
  /** Open comment threads, for the header count. */
  openComments: number;
  panel: SpecPanelId;
  onSelectPanel?: (panel: SpecPanelId) => void;
  onClose?: () => void;
  /** `spec.task.create`. */
  canCreateTask: boolean;
  /** `spec.update`: dependency links and resolving comments. */
  canUpdate: boolean;
  /** `spec.content.edit`: revert a version. */
  canEditContent: boolean;
  onCreateTask: () => void;
  onCreateTaskFor: (anchor: string) => void;
  onOpenTask: (taskKey: string) => void;
  onView: (version: number) => void;
  onCompare?: (from: number, to: number) => void;
}

export function SpecSidebar(props: SpecSidebarProps) {
  const { projectKey, specKey, spec, tasks, coverage, events, panel } = props;
  const counts = specPanelCounts({ tasks, spec, events, openComments: props.openComments });
  const meta = specPanelMeta(panel, { tasks, spec, coverage: props.summary });

  const body = () => {
    switch (panel) {
      case "tasks":
        return (
          <SpecTasksPanel
            projectKey={projectKey}
            specKey={specKey}
            taskStats={spec.task_stats}
            tasks={tasks}
            canCreate={props.canCreateTask}
            onCreateTask={props.onCreateTask}
          />
        );
      case "deps":
        return (
          <div className="flex flex-col gap-ay-16">
            <SpecDependenciesPanel
              projectId={spec.project_id}
              projectKey={projectKey}
              specKey={specKey}
              dependencies={spec.dependencies ?? { depends_on: [], consumers: [] }}
              canEdit={props.canUpdate}
            />
            <SpecCoveragePanel
              projectKey={projectKey}
              specKey={specKey}
              coverage={coverage}
              canCreateTask={props.canCreateTask}
              onCreateTaskFor={props.onCreateTaskFor}
              onOpenTask={props.onOpenTask}
            />
          </div>
        );
      case "approvals":
        return (
          <div className="flex flex-col gap-ay-16">
            <SpecApprovals approvals={props.approvals} currentVersion={spec.current_version} />
            <section aria-labelledby="spec-sidebar-participants" className="flex flex-col gap-ay-8">
              <h3 id="spec-sidebar-participants" className="m-ay-0 font-mono text-ay-xs uppercase text-ay-m">
                Participants
              </h3>
              <SpecParticipants participants={props.participants} />
            </section>
          </div>
        );
      case "activity":
        return <SpecActivity events={events} isLoading={props.eventsLoading} />;
      case "comments":
        return <CommentsPanel entityType="spec" entityId={spec.id} resolvable canResolve={props.canUpdate} />;
      case "history":
        return (
          <SpecHistory
            spec={spec}
            projectKey={projectKey}
            canRevert={props.canEditContent}
            compact
            dense
            onView={props.onView}
            onCompare={props.onCompare}
          />
        );
    }
  };

  return (
    <SideCard label="Spec sidebar" title={specPanelTitle(panel, counts)} meta={meta}>
      {body()}
    </SideCard>
  );
}
