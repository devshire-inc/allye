// Project group context (ALY-72.3). The v1 `useProjectOutlet` equivalent: the group has no Outlet, so it
// hands the loaded project and the project-scoped gate resolver to its tab bodies through this context.
import { createContext, useContext } from "react";

import type { GateContext, ProjectGateId } from "@v2/access";
import type { Project } from "@/types/projects.types";

export interface ProjectScreenContextValue {
  project: Project;
  /** `useCanProject(...).can` bound to the project's team and status (the only way tabs gate actions). */
  can: (gate: ProjectGateId, state?: Pick<GateContext, "epicStatus" | "specStatus">) => boolean;
}

export const ProjectScreenContext = createContext<ProjectScreenContextValue | null>(null);

export function useProjectScreenContext(): ProjectScreenContextValue {
  const value = useContext(ProjectScreenContext);
  if (!value) throw new Error("useProjectScreenContext must be used inside the project group.");
  return value;
}
