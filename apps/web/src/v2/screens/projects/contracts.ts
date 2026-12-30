// Cross-slice contract of the Projects screens (ALY-72.1). Stable names: later slices replace the
// implementations behind it, never the exports.
import type { Project } from "@/types/projects.types";

/** Props every project tab (overview, specs, tasks, graph, settings) receives from the project group. */
export interface ProjectTabProps {
  projectKey: string;
  project: Project;
}

// Other stable signatures (stubs replaced by later slices, names and props never change):
// - panels/SpecPanels.tsx: `SpecPanels(props: SpecPanelsProps)` with `{ projectKey, specKey, spec: SpecDetail, canEdit }`
//   (ALY-72.6; the types package has no `Spec`, the detail type is `SpecDetail`).
// - task/TaskDrawer.tsx: `TaskDrawer({ projectKey, taskKey, onClose, canUpdate? })` (ALY-72.9); canUpdate = `can("project.task.update")`, read-only when absent.
// - create/create-flow.ts: `useCreateFlow()` and `create/CreateHost.tsx` (ALY-72.11). `openTask({ projectKey, specKey, refs? })`: `refs` are spec anchors the composer prefills (stored on the request).
// - SpecsTab.tsx, TasksTab.tsx, TaskGraph.tsx: `(props: ProjectTabProps)` (ALY-72.4, .7, .8).
