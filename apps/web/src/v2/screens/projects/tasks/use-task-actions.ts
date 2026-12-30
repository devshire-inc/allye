// Row and card actions of a task (ALY-72.7, TT-12, TT-22): one place for the Cancel confirmation and the
// transition mutation, shared by the board card menu and the list row menu. The hook owns the optimistic
// patch, the rollback, the error toast (with the blocking-task links) and the invalidation (BR-05).
import { useCallback } from "react";

import { useTaskTransition } from "@/hooks/use-tasks";
import type { Task, TaskAction } from "@/types/projects.types";
import { useConfirm } from "@v2/ui";

export function useTaskActions(projectKey: string) {
  const confirm = useConfirm();
  const transition = useTaskTransition();
  const run = useCallback(
    async (task: Task, action: TaskAction) => {
      if (action === "cancel") {
        const ok = await confirm({
          title: `Cancel ${task.key}?`,
          description: "The task becomes read-only and leaves the active columns. Nothing is deleted; you can reopen it later.",
          confirmLabel: "Cancel task",
          cancelLabel: "Keep task",
          tone: "danger",
        });
        if (!ok) return;
      }
      transition.mutate({ idOrKey: task.key, action, from: task.status, projectKey, specKey: task.spec.key });
    },
    [confirm, transition, projectKey],
  );
  return { run, isPending: transition.isPending };
}
