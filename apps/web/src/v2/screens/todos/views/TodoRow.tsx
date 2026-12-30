import { cva } from "class-variance-authority";
import { useLayoutEffect, useRef, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";
import { ChecklistTicks, DueChip, PriorityMark, TodoCheck } from "@v2/patterns";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { TodoItem } from "@/services/todo.service";

import { scheduledDay } from "../model/classify";
import { isPriority } from "../model/constants";
import { dayLabel } from "../model/labels";
import type { TodoRowReorder } from "../TodoRowMenu";
import { publishTodoRow } from "../use-todo-shortcuts";
import type { TodosDensity } from "../use-todos-prefs";

// Todo row (ALY-149.4, AC-04, BR-05): the shared row of the list views. Presentational: the screen passes the
// todo, the local date and the intents. User content (title, tags, spec key) is rendered as React text only.
// The spec pill shows only when the spec state is "ok" (BR-06): an unavailable spec shows nothing identifying.

const row = cva("flex items-start gap-ay-12 rounded-ay-12 px-ay-12 hover:bg-ay-r", {
  variants: {
    density: { compact: "py-ay-8", normal: "py-ay-12", comfortable: "py-ay-16" },
    // Fixed-height rows of a virtualized list: the content is clipped to the row.
    fixed: { true: "h-ay-52 items-center overflow-hidden py-ay-6", false: "" },
    closed: { true: "opacity-60", false: "" },
  },
  defaultVariants: { density: "normal", fixed: false, closed: false },
});

const ICON_CLOSED = 14;

export interface TodoRowProps {
  todo: TodoItem;
  /** Local calendar date, YYYY-MM-DD (the due chip is red before it). */
  today: string;
  density?: TodosDensity;
  /** Click on the row and Enter/Space on its title button. */
  onOpen: (id: string) => void;
  /** The state the user asks for through the check. The caller runs the mutation. */
  onToggle: (todo: TodoItem, next: boolean) => void;
  /** Highlights the row whose detail is open. */
  selected?: boolean;
  /** Fixed 52 px height with clipped content (virtualized lists). */
  fixedHeight?: boolean;
  /** Slot for the row menu (ALY-149.10), rendered at the end of the row. */
  renderMenu?: (todo: TodoItem, reorder?: TodoRowReorder) => ReactNode;
  /** Reorder state for the row menu's Move up / Move down (ALY-150.2) (a closed row's menu explains it cannot be moved). */
  reorder?: TodoRowReorder;
  /**
   * `logbook` (ALY-149.6): a closed row. The leading control is a static mark (check when completed, cross when
   * cancelled) instead of the toggle, so a cancelled todo never shows an empty "Mark as done" box.
   */
  variant?: "list" | "logbook";
  className?: string;
}

export function TodoRow({
  todo,
  today,
  density = "normal",
  onOpen,
  onToggle,
  selected = false,
  fixedHeight = false,
  renderMenu,
  reorder,
  variant = "list",
  className,
}: TodoRowProps) {
  const done = todo.status === "completed";
  const closed = done || todo.status === "cancelled";
  const priority = isPriority(todo.priority) ? todo.priority : "medium";
  const day = scheduledDay(todo);
  const tags = todo.tags ?? [];
  const spec = todo.spec?.state === "ok" ? todo.spec : null;

  // Keyboard shortcuts (ALY-150.4): the region handler reads the todo and the reorder state from the element.
  // The tabindex of the row is managed by that hook (roving), never rendered here.
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return undefined;
    publishTodoRow(node, { todo, reorder });
    return () => publishTodoRow(node, null);
  }, [todo, reorder]);

  return (
    <div
      ref={element}
      data-todo-row=""
      data-todo-id={todo.id}
      data-done={done ? "true" : "false"}
      aria-current={selected ? "true" : undefined}
      className={cn(row({ density, fixed: fixedHeight, closed }), FOCUS_RING, selected && "bg-ay-r", className)}
    >
      {variant === "logbook" ? (
        <span
          role="img"
          aria-label={done ? "Completed" : "Cancelled"}
          data-closed-mark={done ? "completed" : "cancelled"}
          className={cn(
            "mt-ay-2 flex size-ay-24 shrink-0 items-center justify-center rounded-ay-8",
            done ? "bg-ay-g text-ay-ai" : "border-2 border-ay-b2 text-ay-m",
          )}
        >
          <PixelIcon name={done ? "check" : "close"} size={ICON_CLOSED} />
        </span>
      ) : (
        <TodoCheck
          done={done}
          inProgress={todo.status === "in_progress"}
          priority={priority}
          label={done ? `Mark "${todo.title}" as not done` : `Mark "${todo.title}" as done`}
          onToggle={(next) => onToggle(todo, next)}
          className="mt-ay-2"
        />
      )}
      <button
        type="button"
        aria-label={`Open ${todo.title}`}
        onClick={() => onOpen(todo.id)}
        className={cn("flex min-w-ay-0 flex-1 flex-col gap-ay-4 rounded-ay-8 text-left", FOCUS_RING)}
      >
        <span className={cn("truncate text-ay-base font-medium text-ay-t", closed && "text-ay-m line-through")}>
          {todo.title}
        </span>
        <span className="flex flex-wrap items-center gap-ay-6">
          {day ? <DueChip label={dayLabel(day, today)} overdue={day < today} today={day === today} done={closed} /> : null}
          <PriorityMark priority={priority} />
          {spec ? (
            <span className="rounded-ay-pill border border-ay-b2 px-ay-8 font-mono text-ay-2xs text-ay-vio">{`⌁ ${spec.key}`}</span>
          ) : null}
          <ChecklistTicks done={todo.checklist_done ?? 0} total={todo.checklist_total ?? 0} />
          {tags.map((tag) => (
            <span key={tag} className="font-mono text-ay-2xs text-ay-m">{`#${tag}`}</span>
          ))}
        </span>
      </button>
      {renderMenu ? <div className="shrink-0">{renderMenu(todo, reorder)}</div> : null}
    </div>
  );
}
