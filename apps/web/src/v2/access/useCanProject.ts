/**
 * Project-scoped gates and the v1 action resolvers (ALY-67: AC-07, D-06). Wraps
 * `useProjectPermissions` and lib/projects/{spec-actions,task-transitions}; each action list is driven by
 * the inventory gate v1 feeds it (`spec.update`, `project.spec.update`, `epic.update`, `task.update`).
 */
import { useMemo } from "react";
import { useAuth } from "@/contexts/auth.context";
import {
  resolveEpicActions,
  resolveSpecActions,
  specRowActions as resolveSpecRowActions,
  type EpicUiAction,
  type ResolvedAction,
  type SpecUiAction,
} from "@/lib/projects/spec-actions";
import { resolveTaskActions } from "@/lib/projects/task-transitions";
import type { SpecStatus, TaskAction } from "@/types/projects.types";
import { gateRow, type ProjectGateId } from "./gates";
import { resolveGate, useGateSources, type GateContext, type ProjectGateContext } from "./useCan";

interface CanProject {
  can: (gate: ProjectGateId, state?: Pick<GateContext, "epicStatus" | "specStatus">) => boolean;
  /** Spec page actions (Copy link always; state actions behind `spec.update`). */
  specActions: (spec: Parameters<typeof resolveSpecActions>[0]) => ResolvedAction<SpecUiAction>[];
  /** Spec list row actions (behind `project.spec.update`). */
  specRowActions: (status: SpecStatus) => ReturnType<typeof resolveSpecRowActions>;
  /** Epic Cancel / Reopen (behind `epic.update`). */
  epicActions: (epic: Parameters<typeof resolveEpicActions>[0]) => ResolvedAction<EpicUiAction>[];
  /** Task menu actions (behind `task.update`). */
  taskActions: (task: Parameters<typeof resolveTaskActions>[0]) => ResolvedAction<TaskAction>[];
}

/** Pass `projectTeamId: project?.team?.id` and `projectStatus: project?.status` (both required keys). */
export function useCanProject({ projectTeamId, projectStatus }: Pick<ProjectGateContext, "projectTeamId" | "projectStatus">): CanProject {
  const sources = useGateSources(projectTeamId);
  const { user } = useAuth();
  const userId = user?.id;

  return useMemo(() => {
    const can: CanProject["can"] = (gate, state = {}) =>
      resolveGate(gateRow(gate), sources, { projectTeamId, projectStatus, ...state }) === "allowed";
    return {
      can,
      specActions: (spec) => resolveSpecActions(spec, { canUpdate: can("spec.update"), userId }),
      specRowActions: (specStatus) => resolveSpecRowActions(specStatus, can("project.spec.update")),
      epicActions: (epic) => resolveEpicActions(epic, { canUpdate: can("epic.update") }),
      taskActions: (task) => resolveTaskActions(task, { canUpdate: can("task.update") }),
    };
  }, [sources, projectTeamId, projectStatus, userId]);
}
