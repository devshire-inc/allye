import { PixelIcon } from "@v2/assets";
import { Button, IconButton, MonoTitle } from "@v2/ui";

import { TODOS_LAYOUTS, type TodosLayout } from "./use-todos-prefs";

const ICON_ACTION = 16;

const LAYOUT_LABEL: Record<TodosLayout, string> = { list: "List", board: "Board" };

export interface TodosHeaderProps {
  live: boolean;
  onLiveChange: (live: boolean) => void;
  refreshing: boolean;
  onRefresh: () => void;
  layout: TodosLayout;
  onLayoutChange: (layout: TodosLayout) => void;
  /** Opens the New todo composer (ALY-149.8); no button when omitted. */
  onNewTodo?: () => void;
}

/**
 * Header of the Todos screen (ALY-149.2, AC-01, BR-01): `$ me / todos`, the `todos_` title, the live toggle,
 * refresh and the List/Board switch. Todos are the owner's only: there is no user, team, share or assign control.
 * Prototype Todos: mono 13 accent crumb, mono 44 title (40 on the scale), 34 high controls (32/40 on the scale).
 */
export function TodosHeader({ live, onLiveChange, refreshing, onRefresh, layout, onLayoutChange, onNewTodo }: TodosHeaderProps) {
  return (
    <header className="flex flex-wrap items-end gap-ay-8">
      <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-8">
        <span className="font-mono text-ay-md text-ay-a">$ me / todos</span>
        <MonoTitle size="5xl" cursor>
          todos
        </MonoTitle>
      </div>
      <Button
        variant="secondary"
        size="sm"
        aria-pressed={live}
        onClick={() => onLiveChange(!live)}
        className="font-mono"
      >
        <span aria-hidden="true" className={`size-ay-8 rounded-ay-pill ${live ? "bg-ay-g" : "bg-ay-m"}`} />
        {live ? "live · 1m" : "paused"}
      </Button>
      <IconButton
        variant="secondary"
        size="sm"
        label="Refresh"
        aria-busy={refreshing}
        disabled={refreshing}
        onClick={onRefresh}
        icon={<PixelIcon name="refresh" size={ICON_ACTION} className={refreshing ? "motion-safe:animate-spin" : ""} />}
      />
      <div
        role="group"
        aria-label="Layout"
        className="flex gap-ay-4 rounded-ay-12 border border-ay-b bg-ay-p p-ay-4"
      >
        {TODOS_LAYOUTS.map((value) => (
          <Button
            key={value}
            variant={layout === value ? "primary" : "ghost"}
            size="sm"
            aria-pressed={layout === value}
            onClick={() => onLayoutChange(value)}
          >
            {LAYOUT_LABEL[value]}
          </Button>
        ))}
      </div>
      {onNewTodo ? (
        <Button size="sm" onClick={onNewTodo}>
          New todo
        </Button>
      ) : null}
    </header>
  );
}
