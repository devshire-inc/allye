import { useMemo } from "react";
import { Link, useParams } from "react-router-dom";

import { useActivityEvents } from "@/hooks/use-activity-events";
import { useCanonicalEntityRoute } from "@/hooks/use-canonical-entity-route";
import { useComments } from "@/hooks/use-comments";
import { useProject } from "@/hooks/use-projects";
import { useProjectsRealtime } from "@/hooks/use-projects-realtime";
import { useSpec, useSpecAnchors, useSpecCoverage } from "@/hooks/use-specs";
import { useTasks } from "@/hooks/use-tasks";
import { coverageSummary } from "@/lib/projects/anchors";
import { collectParticipants } from "@/lib/projects/participants";
import { projectPath, specPath } from "@/lib/projects/routes";
import { queryKeys } from "@/lib/query-keys";
import { RequirePermission, useCanProject } from "@v2/access";
import { Button, EmptyState, ErrorState, isNotFoundError, Skeleton } from "@v2/ui";

import { SpecView } from "./spec/SpecView";

// v2 spec screen (ALY-72.5; AC-04, AC-12, AC-16, BR-04, D-02). `/projects/:projectKey/specs/:specKey`:
// the Document pattern with the spec content (anchors, inline markdown editor), properties, tabs
// (Content, Approvals, Activity, Participants, History with the version diff) and `<SpecPanels>` in the side
// slot. Lifecycle actions, tasks, coverage, dependencies and comments are ALY-72.6; the task drawer is
// ALY-72.9. Gating only through @v2/access; data through the existing hooks.

const canonicalSpecPath = (projectKey: string, specKey: string) => specPath(projectKey, specKey);

function SpecScreenBody() {
  const { projectKey = "", specKey = "" } = useParams<{ projectKey: string; specKey: string }>();
  const { data: spec, isLoading, isError, error, refetch } = useSpec(specKey);
  const { data: project } = useProject(projectKey);
  const access = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const specId = spec?.id;
  const { data: tasks = [] } = useTasks({ spec_id: specId ?? "", include_done: true, include_cancelled: true }, { enabled: !!specId });
  // Route key, not spec.key: starts in the same render as useSpec (no waterfall, ALY-118 AC-13). The cache key
  // is per route key, so navigating A -> B never shows A's data; when the route key already equals spec.key
  // (the common case) there is no duplicate entry, and a legacy key redirects to spec.key (same API resolution).
  const { data: anchors = [] } = useSpecAnchors(specKey, true);
  const { data: coverage } = useSpecCoverage(specKey);
  const { data: events = [], isLoading: eventsLoading } = useActivityEvents("spec", specId ?? "", "changes");
  const { data: comments = [] } = useComments("spec", specId ?? "");

  useProjectsRealtime(spec?.project_id);
  // Legacy / other-project keys (migrated items): continue on the spec's canonical URL.
  const { redirecting } = useCanonicalEntityRoute({
    entity: spec,
    routeKey: specKey,
    routeProjectKey: projectKey,
    buildPath: canonicalSpecPath,
    detailKey: queryKeys.specs.detail,
  });

  const participants = useMemo(
    () => (spec ? collectParticipants(spec, tasks, comments.map((c) => ({ id: c.author.id, name: c.author.name }))) : []),
    [spec, tasks, comments],
  );
  const summary = useMemo(() => coverageSummary(coverage), [coverage]);

  if (isLoading || redirecting) {
    return (
      <div role="status" aria-label="Loading spec" className="flex h-full flex-col gap-ay-12 p-ay-24">
        <Skeleton className="w-1/3" />
        <Skeleton className="w-2/3" />
        <Skeleton className="w-1/2" />
      </div>
    );
  }

  const backToSpecs = (
    <Button asChild size="sm" variant="secondary">
      <Link to={projectPath(projectKey, "specs")}>Back to specs</Link>
    </Button>
  );

  if (isError) {
    return (
      <div className="flex h-full flex-col items-start gap-ay-12 p-ay-24">
        <ErrorState error={error} context={{ operation: "spec.get", projectKey, entityKey: specKey }} onRetry={() => void refetch()} retryable={!isNotFoundError(error)} className="w-full" />
        {backToSpecs}
      </div>
    );
  }
  if (!spec) {
    return (
      <div className="h-full p-ay-24">
        <EmptyState title="Spec not found" description={`No spec with key "${specKey}" is available.`} action={backToSpecs} />
      </div>
    );
  }

  return (
    <SpecView
      key={spec.id}
      projectKey={projectKey}
      spec={spec}
      project={project}
      anchors={anchors}
      coverage={coverage}
      summary={summary}
      tasks={tasks}
      events={events}
      eventsLoading={eventsLoading}
      participants={participants}
      openComments={comments.filter((comment) => !comment.resolved_at).length}
      canEditContent={access.can("spec.content.edit", { specStatus: spec.status })}
      canEditLinks={access.can("spec.update", { specStatus: spec.status })}
    />
  );
}

export function SpecScreen() {
  return (
    <RequirePermission gate="route.spec">
      <SpecScreenBody />
    </RequirePermission>
  );
}

export default SpecScreen;
