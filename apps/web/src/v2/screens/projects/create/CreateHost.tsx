// Create flows of the Projects screens (ALY-72.11, AC-11, AC-16, BR-02): renders the open `useCreateFlow()`
// request in the Composer. Every flow is gated through `@v2/access` (a request the user cannot perform
// closes at once) and waits for the data its form needs before opening, so the form's first values are its
// baseline (a late preselection would read as a user change). The screens mount `<CreateHost />` under a
// ConfirmProvider (the Composer's discard confirmation).
import { useEffect, useRef, type ReactNode } from "react";

import { useAuth } from "@/contexts/auth.context";
import { useEpics } from "@/hooks/use-epics";
import { useProject, useProjectApps } from "@/hooks/use-projects";
import { useSpec } from "@/hooks/use-specs";
import type { Project } from "@/types/projects.types";
import { useCan, useCanProject } from "@v2/access";

import { closeCreateFlow, useCreateFlow, type CreateFlowRequest } from "./create-flow";
import { EpicComposer } from "./EpicComposer";
import { ProjectComposer } from "./ProjectComposer";
import { SpecComposer } from "./SpecComposer";
import { TaskComposer } from "./TaskComposer";

/** Closes the request when the flow is refused (not allowed, or its data failed to load). */
function useCloseWhen(refused: boolean): void {
  useEffect(() => {
    if (refused) closeCreateFlow();
  }, [refused]);
}

function ProjectFlow() {
  const allowed = useCan("projects.create", { projectTeamId: undefined, projectStatus: undefined });
  useCloseWhen(!allowed);
  return allowed ? <ProjectComposer /> : null;
}

/** The project a flow belongs to, gated by `gate`; renders `children` once it is loaded and allowed. */
function ProjectGate({
  projectKey,
  gate,
  children,
}: {
  projectKey: string;
  gate: "project.epic.create" | "project.spec.create";
  children: (project: Project) => ReactNode;
}) {
  const { data: project, isError } = useProject(projectKey);
  const { can } = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const allowed = can(gate);
  useCloseWhen(isError || (project !== undefined && !allowed));
  return project && allowed ? <>{children(project)}</> : null;
}

// The epics and apps are requested here, with the route's project key, in the same render that ProjectGate
// requests the project (ALY-118 AC-10): no waterfall. The Composer still waits for all three.
function SpecFlow({ projectKey, epicKey }: { projectKey: string; epicKey?: string }) {
  const epics = useEpics(projectKey);
  const apps = useProjectApps(projectKey);
  return (
    <ProjectGate projectKey={projectKey} gate="project.spec.create">
      {(project) =>
        epics.isPending || apps.isPending ? null : (
          <SpecComposer project={project} epics={epics.data ?? []} apps={apps.data ?? []} epicKey={epicKey} />
        )
      }
    </ProjectGate>
  );
}

function TaskFlow({ projectKey, specKey, refs }: { projectKey: string; specKey: string; refs?: string[] }) {
  const { data: project, isError: projectFailed } = useProject(projectKey);
  const { data: spec, isError: specFailed } = useSpec(specKey);
  const { can } = useCanProject({ projectTeamId: project?.team?.id, projectStatus: project?.status });
  const allowed = spec !== undefined && can("spec.task.create", { specStatus: spec.status });
  useCloseWhen(projectFailed || specFailed || (project !== undefined && spec !== undefined && !allowed));
  return project && spec && allowed ? <TaskComposer project={project} spec={spec} refs={refs} /> : null;
}

function flowKey(request: CreateFlowRequest): string {
  return JSON.stringify(request);
}

export function CreateHost() {
  const { request } = useCreateFlow();
  const userId = useAuth().user?.id;
  // The request lives in a module store: it must not outlive the screen that shows it (only one CreateHost is
  // mounted per screen, so closing on unmount never drops another host's request) nor the signed-in user.
  useEffect(() => () => closeCreateFlow(), []);
  const lastUser = useRef(userId);
  useEffect(() => {
    if (lastUser.current !== userId) {
      lastUser.current = userId;
      closeCreateFlow();
    }
  }, [userId]);
  if (!request) return null;
  switch (request.kind) {
    case "project":
      return <ProjectFlow key={flowKey(request)} />;
    case "epic":
      return (
        <ProjectGate key={flowKey(request)} projectKey={request.projectKey} gate="project.epic.create">
          {(project) => <EpicComposer project={project} />}
        </ProjectGate>
      );
    case "spec":
      return <SpecFlow key={flowKey(request)} projectKey={request.projectKey} epicKey={request.epicKey} />;
    case "task":
      return <TaskFlow key={flowKey(request)} projectKey={request.projectKey} specKey={request.specKey} refs={request.refs} />;
  }
}
