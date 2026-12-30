import { RowMenu, type RowMenuEntry } from "@v2/ui";

import type { TodoItem } from "@/services/todo.service";

import { useTodoActions } from "./todo-actions-context";
import { addDays } from "./model/classify";
import { PRIORITY_LABEL, TODO_PRIORITIES } from "./model/constants";
import { REORDER_CLOSED_REASON } from "./model/reorder";
import { nextWeekDate } from "./views/next-week";

// Row menu (ALY-149.10, AC-09): Open, Complete or Reopen, Schedule, Priority, Duplicate, Copy link, Copy title,
// Delete. One component for the rows of the views and the detail panel header; the handlers come from the
// TodosScreen's TodoActions (outside it the menu renders nothing). RowMenu has no submenu, so Schedule and
// Priority are flat entries; the date picker is the panel's date pill.

/**
 * Reorder state of the row (ALY-150.2, BR-02). Present only in lists that can be reordered (or that explain why not):
 * the menu then shows "Move up" and "Move down", disabled with `reason`, or at the edge of the list.
 */
export interface TodoRowReorder {
  /** Why reorder is off for the list. */
  reason?: string;
  moveUp?: () => void;
  moveDown?: () => void;
}

export interface TodoRowMenuProps {
  todo: TodoItem;
  reorder?: TodoRowReorder;
  /** The detail panel already shows the todo: hide "Open". */
  hideOpen?: boolean;
}

export function TodoRowMenu({ todo, hideOpen = false, reorder: reorderProp }: TodoRowMenuProps) {
  const actions = useTodoActions();
  if (!actions) return null;
  const closed = todo.status === "completed" || todo.status === "cancelled";
  const { today } = actions;
  const scheduleChoices: { id: string; label: string; date: string | null }[] = [
    { id: "schedule-today", label: "Schedule: Today", date: today },
    { id: "schedule-tomorrow", label: "Schedule: Tomorrow", date: addDays(today, 1) },
    { id: "schedule-next-week", label: "Schedule: Next week", date: nextWeekDate(today) },
    { id: "schedule-none", label: "Schedule: No date", date: null },
  ];
  // A closed todo (the Logbook, ALY-150.2) is never reorderable: its menu always explains why.
  const reorder = reorderProp ?? (closed ? {} : undefined);
  const moveReason = reorder ? (closed ? REORDER_CLOSED_REASON : reorder.reason) : undefined;
  const moveEntries: RowMenuEntry[] = reorder
    ? [
        { type: "separator" },
        {
          id: "move-up",
          label: "Move up",
          disabled: moveReason !== undefined || !reorder.moveUp,
          disabledReason: moveReason ?? "Already first",
          onSelect: () => reorder.moveUp?.(),
        },
        {
          id: "move-down",
          label: "Move down",
          disabled: moveReason !== undefined || !reorder.moveDown,
          disabledReason: moveReason ?? "Already last",
          onSelect: () => reorder.moveDown?.(),
        },
      ]
    : [];
  const items: RowMenuEntry[] = [
    ...(hideOpen ? [] : [{ id: "open", label: "Open", onSelect: () => actions.open(todo) }]),
    {
      id: "toggle",
      label: closed ? "Reopen" : "Complete",
      onSelect: () => void actions.toggleDone(todo),
    },
    ...moveEntries,
    { type: "separator" },
    ...scheduleChoices.map((choice) => ({
      id: choice.id,
      label: choice.label,
      onSelect: () => void actions.schedule(todo, choice.date),
    })),
    { type: "separator" },
    ...TODO_PRIORITIES.map((priority) => ({
      id: `priority-${priority}`,
      label: `Priority: ${PRIORITY_LABEL[priority]}`,
      disabled: todo.priority === priority,
      disabledReason: "Current priority",
      onSelect: () => void actions.setPriority(todo, priority),
    })),
    { type: "separator" },
    {
      id: "duplicate",
      label: "Duplicate",
      disabled: actions.isDuplicating(todo.id),
      disabledReason: "Duplicating",
      onSelect: () => void actions.duplicate(todo),
    },
    { id: "copy-link", label: "Copy link", onSelect: () => void actions.copyLink(todo) },
    { id: "copy-title", label: "Copy title", onSelect: () => void actions.copyTitle(todo) },
    { type: "separator" },
    { id: "delete", label: "Delete", danger: true, onSelect: () => actions.remove(todo) },
  ];
  return <RowMenu items={items} label={`Actions for ${todo.title}`} />;
}
