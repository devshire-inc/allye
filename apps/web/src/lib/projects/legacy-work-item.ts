import { epicPath, specPath, taskPagePath } from "@/lib/projects/routes";
import { epicService } from "@/services/epic.service";
import { projectService } from "@/services/project.service";
import { specService } from "@/services/spec.service";
import { taskService } from "@/services/task.service";

type Found = { kind: "spec" | "epic" | "task"; key: string; projectId: string };

/** Path of the entity a legacy work-item key was migrated to, or null when nothing matches. */
export async function resolveLegacyWorkItem(key: string): Promise<string | null> {
  const [spec, epic, task] = await Promise.allSettled([specService.get(key), epicService.get(key), taskService.get(key)]);
  const found: Found | null =
    spec.status === "fulfilled" && spec.value
      ? { kind: "spec", key: spec.value.key, projectId: spec.value.project_id }
      : epic.status === "fulfilled" && epic.value
        ? { kind: "epic", key: epic.value.key, projectId: epic.value.project_id }
        : task.status === "fulfilled" && task.value
          ? { kind: "task", key: task.value.key, projectId: task.value.project_id }
          : null;
  if (!found) return null;
  const project = await projectService.get(found.projectId);
  if (found.kind === "spec") return specPath(project.key, found.key);
  if (found.kind === "epic") return epicPath(project.key, found.key);
  return taskPagePath(project.key, found.key);
}
