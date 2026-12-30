import type { UseTodoViewResult } from "./data/use-todo-queries";
import type { TodoViewId } from "./todos-types";

/** A list view or the Board. */
export type TodoStateView = TodoViewId | "board";

/** The 16-case state matrix (AC-17): copy for the empty state of each view. */
export const TODO_EMPTY_COPY: Record<TodoStateView, { title: string; description?: string }> = {
  today: { title: "Nothing planned.", description: "Add a todo above." },
  upcoming: { title: "Nothing scheduled." },
  someday: { title: "Parked ideas live here." },
  logbook: { title: "Closed todos will appear here." },
  board: { title: "Nothing on the board.", description: "Add a todo above." },
};

/** What the boundary needs from a query: a count, flags and a retry. */
export interface TodoQueryState {
  count: number;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  retry: () => unknown;
  /**
   * Data was loaded before. Defaults to `count > 0`. Pass it when the query exposes its own data presence:
   * a failed refetch then keeps the loaded content (stale) instead of replacing it with the error.
   */
  hasData?: boolean;
}

export function todoQueryState(result: UseTodoViewResult): TodoQueryState {
  return {
    count: result.items.length,
    isLoading: result.isLoading,
    isError: result.isError,
    error: result.error,
    retry: result.retry,
  };
}

/** Folds the four Board columns into one state: loading until nothing is left loading, first error wins. */
export function combineTodoStates(states: TodoQueryState[]): TodoQueryState {
  const failed = states.find((s) => s.isError);
  return {
    count: states.reduce((sum, s) => sum + s.count, 0),
    isLoading: states.some((s) => s.isLoading),
    isError: failed !== undefined,
    error: failed?.error,
    retry: () => Promise.all(states.filter((s) => s.isError).map((s) => s.retry())),
    hasData: states.some((s) => (s.hasData ?? s.count > 0)),
  };
}
