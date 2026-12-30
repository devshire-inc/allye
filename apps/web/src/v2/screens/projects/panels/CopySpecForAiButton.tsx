import { useQueryClient } from "@tanstack/react-query";

import { useAppUrl } from "@/hooks/use-app-url";
import { TASK_SAVE_KEY, useTasks } from "@/hooks/use-tasks";
import { specPath } from "@/lib/projects/routes";
import type { SpecDetail } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, notifyError, toast } from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";
import { buildSpecForAi } from "./spec-for-ai";

// "Copy for AI" beside "Copy link" (ALY-319, D-04): the published spec and its tasks as Markdown. The tasks come
// from the screen's own query (same filter, one cache entry), so loading, refreshing and failure are known here
// and an incomplete or out-of-date copy is refused on click, never by disabling the button (ALY-322). The write happens inside the click: Safari refuses it after an await (D-03).
// The text only goes to the clipboard, never to a log or an error context (NFR-02).

/** One toast for both "not now" messages, so repeated clicks do not pile up. */
const HELD_TOAST = "copy-for-ai-held";

export interface CopySpecForAiButtonProps {
  spec: SpecDetail;
  projectKey: string;
  /** Asked at the click: does this person have unpublished text? The success message says it is left out. */
  hasUnpublishedDraft?: () => boolean;
}

export function CopySpecForAiButton({ spec, projectKey, hasUnpublishedDraft }: CopySpecForAiButtonProps) {
  const appUrl = useAppUrl();
  const queryClient = useQueryClient();
  const tasks = useTasks({ spec_id: spec.id, include_done: true, include_cancelled: true }, { enabled: !!spec.id });
  // Read during render: the query re-renders this button only for the fields read here.
  const { fetchStatus, isError } = tasks;
  const reason = !spec.content?.trim()
    ? "There is no content to copy yet."
    : !tasks.data && !tasks.isError
      ? "Tasks are still loading."
      : undefined;

  const askAgain = () => {
    notifyError(tasks.error, { operation: "task.list", specKey: spec.key, projectKey });
    void tasks.refetch();
  };

  const hold = (title: string, description: string) => toast.info(title, { id: HELD_TOAST, description });

  const copy = () => {
    if (!tasks.data) return askAgain();
    if (fetchStatus === "paused") {
      return hold("You seem to be offline", "The tasks could not be refreshed, so nothing was copied. Try again when you are back online.");
    }
    // A pending save counts too: its optimistic change cancels a running refresh, so the list only looks quiet.
    if (fetchStatus === "fetching" || queryClient.isMutating({ mutationKey: TASK_SAVE_KEY }) > 0) {
      return hold("Tasks are still updating", "Nothing was copied. Try again in a moment.");
    }
    if (isError) return askAgain();
    const failed = (error: unknown) => notifyError(error, { operation: "copy", entityKey: spec.key, projectKey });
    const draftLeftOut = hasUnpublishedDraft?.() ?? false;
    try {
      // Inside the try: the image check parses the content, and very deeply nested Markdown makes it throw.
      const text = buildSpecForAi(spec, tasks.data, appUrl(specPath(projectKey, spec.key)));
      navigator.clipboard.writeText(text).then(
        () =>
          toast.success(`${spec.key} v${spec.current_version} copied for AI`, {
            description: draftLeftOut ? "Your unpublished draft is not included." : undefined,
          }),
        failed,
      );
    } catch (error) {
      // No text to copy, or no Clipboard API at all (insecure context, old browser).
      failed(error);
    }
  };

  return (
    <Button
      size="sm"
      variant="secondary"
      className="shrink-0"
      disabled={!!reason}
      disabledReason={reason}
      leadingIcon={<PixelIcon name="copy" size={ICON_SM} />}
      onClick={copy}
    >
      Copy for AI
    </Button>
  );
}
