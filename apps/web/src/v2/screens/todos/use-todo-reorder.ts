import { useCallback } from "react";

import type { SortableMove } from "@v2/patterns";
import { notifyError, toast, toUserError } from "@v2/ui";

import { TodoClosedMoveError, useMoveTodo } from "./data/use-todo-mutations";

// Reorder glue of the list views (ALY-150.2, BR-01, BR-07, D-05). One place for the rule "when may a list be
// reordered" and for the intent -> mutation mapping, so Today, Upcoming and Someday cannot drift apart.

const MOVE_OPERATION = "todos.move";

/**
 * The `onMove` of a SortableList. The mutation updates the cached order optimistically and restores it on failure;
 * a failure is reported with the server message and rejected, so the list returns to the caller's order.
 */
export function useTodoReorder(): (move: SortableMove) => Promise<void> {
  const { mutateAsync } = useMoveTodo();
  return useCallback(
    async ({ id, beforeId, afterId }: SortableMove) => {
      try {
        await mutateAsync({ id, ...(afterId ? { afterId } : {}), ...(beforeId ? { beforeId } : {}) });
      } catch (error) {
        // The client-side closed-todo error has no HTTP response: its message is the contract's own (409 TODO_CLOSED).
        if (error instanceof TodoClosedMoveError) {
          toast.error(error.message);
          throw error;
        }
        notifyError(error, { operation: MOVE_OPERATION });
        throw toUserError(error, { operation: MOVE_OPERATION }) ?? error;
      }
    },
    [mutateAsync],
  );
}
