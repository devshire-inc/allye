import type { ReactNode } from "react";

import { Button, EmptyState, ErrorState, Skeleton } from "@v2/ui";

import type { TodoItem } from "@/services/todo.service";

import { useTodoView } from "./data/use-todo-queries";
import type { UseTodoViewResult } from "./data/use-todo-queries";
import { TODO_EMPTY_COPY, todoQueryState, type TodoQueryState, type TodoStateView } from "./todo-states";
import type { TodosViewContext, TodoViewId } from "./todos-types";

const FILTERED_EMPTY = { title: "No todos match", description: "Nothing fits the current filters." };

const SKELETON_ROWS = 5;
const BOARD_COLUMNS = 4;
const BOARD_CARDS = 3;
const ROW_KEYS = Array.from({ length: SKELETON_ROWS }, (_, i) => i);
const COLUMN_KEYS = Array.from({ length: BOARD_COLUMNS }, (_, i) => i);
const CARD_KEYS = Array.from({ length: BOARD_CARDS }, (_, i) => i);

function LoadingState({ view }: { view: TodoStateView }) {
  return (
    <div role="status" aria-busy="true" aria-label={`Loading ${view === "board" ? "board" : view}`} data-state="loading">
      {view === "board" ? (
        <div className="grid grid-cols-1 gap-ay-12 md:grid-cols-4">
          {COLUMN_KEYS.map((c) => (
            <div key={c} className="flex flex-col gap-ay-8">
              <Skeleton />
              {CARD_KEYS.map((k) => (
                <Skeleton key={k} shape="block" />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-ay-8">
          {ROW_KEYS.map((r) => (
            <Skeleton key={r} shape="block" />
          ))}
        </div>
      )}
    </div>
  );
}

export interface TodoStateBoundaryProps {
  view: TodoStateView;
  state: TodoQueryState;
  /** Filters are active: an empty result offers "Clear filters" instead of the view's empty copy. */
  filtered: boolean;
  onClearFilters: () => void;
  children: ReactNode;
}

/**
 * The single place that renders loading, empty, error and filtered-empty for the four views and the Board (AC-17).
 * With data present the children render; a failed refetch keeps them and adds an inline error with Retry (stale data).
 */
export function TodoStateBoundary({ view, state, filtered, onClearFilters, children }: TodoStateBoundaryProps) {
  const hasData = state.hasData ?? state.count > 0;
  const operation = `todos.${view}`;
  const retry = () => void state.retry();

  if (hasData) {
    return (
      <div data-state="ready" className="flex flex-col gap-ay-12">
        {state.isError ? <ErrorState variant="inline" error={state.error} context={{ operation }} onRetry={retry} /> : null}
        {children}
      </div>
    );
  }
  if (state.isLoading) return <LoadingState view={view} />;
  if (state.isError) {
    return (
      <div data-state="error">
        <ErrorState variant="section" error={state.error} context={{ operation }} onRetry={retry} />
      </div>
    );
  }
  if (filtered) {
    return (
      <div data-state="filtered-empty">
        <EmptyState
          title={FILTERED_EMPTY.title}
          description={FILTERED_EMPTY.description}
          action={
            <Button variant="secondary" size="sm" onClick={onClearFilters}>
              Clear filters
            </Button>
          }
        />
      </div>
    );
  }
  const copy = TODO_EMPTY_COPY[view];
  return (
    <div data-state="empty">
      <EmptyState title={copy.title} description={copy.description} />
    </div>
  );
}

export interface TodoBucketHostProps {
  bucket: TodoViewId;
  ctx: TodosViewContext;
  children: (items: TodoItem[], result: UseTodoViewResult) => ReactNode;
}

/** Reads one bucket with the screen's filters and wraps the render in the state boundary (list views). */
export function TodoBucketHost({ bucket, ctx, children }: TodoBucketHostProps) {
  const result = useTodoView(bucket, ctx.viewFilters);
  return (
    <TodoStateBoundary
      view={bucket}
      state={todoQueryState(result)}
      filtered={ctx.filtersActive}
      onClearFilters={ctx.clearFilters}
    >
      {children(result.items, result)}
    </TodoStateBoundary>
  );
}
