import { Link, useNavigate, useParams } from "react-router-dom";

import { useCanonicalEntityRoute } from "@/hooks/use-canonical-entity-route";
import { useEpic } from "@/hooks/use-epics";
import { useProject } from "@/hooks/use-projects";
import { useProjectsRealtime } from "@/hooks/use-projects-realtime";
import { epicPath, projectPath } from "@/lib/projects/routes";
import { queryKeys } from "@/lib/query-keys";
import { RequirePermission } from "@v2/access";
import { Button, EmptyState, ErrorState, isNotFoundError, Skeleton } from "@v2/ui";

import { EpicView } from "./epic/EpicView";

// v2 epic screen (ALY-72.10; AC-09, AC-12, AC-16). `/projects/:projectKey/epics/:epicKey`: calculated
// status, description, specs with done / cancelled toggles, Cancel / Reopen, progress and activity. The
// route gate is `route.epic`; every action is gated in EpicView through @v2/access.

function EpicScreenBody() {
  const { projectKey = "", epicKey = "" } = useParams<{ projectKey: string; epicKey: string }>();
  const navigate = useNavigate();
  const { data: epic, isLoading, isError, error, refetch } = useEpic(epicKey);
  const { data: project } = useProject(projectKey);

  useProjectsRealtime(epic?.project_id);
  // Legacy / other-project keys (migrated items): continue on the epic's canonical URL.
  const { redirecting } = useCanonicalEntityRoute({
    entity: epic,
    routeKey: epicKey,
    routeProjectKey: projectKey,
    buildPath: epicPath,
    detailKey: queryKeys.epics.detail,
  });

  if (isLoading || redirecting) {
    return (
      <div role="status" aria-label="Loading epic" className="flex h-full flex-col gap-ay-12 p-ay-24">
        <Skeleton className="w-1/3" />
        <Skeleton className="w-2/3" />
        <Skeleton className="w-1/2" />
      </div>
    );
  }

  const back = (
    <Button asChild size="sm" variant="secondary">
      <Link to={projectPath(projectKey)}>Back to project</Link>
    </Button>
  );

  if (isError) {
    return (
      <div className="flex h-full flex-col items-start gap-ay-12 p-ay-24">
        <ErrorState
          error={error}
          context={{ operation: "epic.get", projectKey, entityKey: epicKey }}
          onRetry={() => void refetch()}
          retryable={!isNotFoundError(error)}
          onNavigate={navigate}
          className="w-full"
        />
        {back}
      </div>
    );
  }
  if (!epic) {
    return (
      <div className="h-full p-ay-24">
        <EmptyState title="Epic not found" description={`No epic with key "${epicKey}" is available.`} action={back} />
      </div>
    );
  }

  return <EpicView key={epic.id} projectKey={projectKey} epic={epic} project={project} />;
}

export function EpicScreen() {
  return (
    <RequirePermission gate="route.epic">
      <EpicScreenBody />
    </RequirePermission>
  );
}

export default EpicScreen;
