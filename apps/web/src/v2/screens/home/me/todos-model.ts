import { format, isPast, isToday, parseISO } from "date-fns";

import type { PriorityMarkProps } from "@v2/patterns/todo/PriorityMark";

import type { TodoItem } from "@/services/todo.service";

// Pure helpers of the Me todos strip (ALY-187.4, BR-04). The strip lists pending todos only; the Todos screen
// owns everything else (filters, detail, reorder).

/** Rows of the strip (board: six, three columns of two). */
export const STRIP_ROWS = 6;

const RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export type StripPriority = PriorityMarkProps["priority"];

export function stripPriority(priority: string): StripPriority {
  return priority === "urgent" || priority === "high" || priority === "low" ? priority : "medium";
}

const isPending = (todo: TodoItem) => todo.status === "pending" || todo.status === "in_progress";

/** Pending todos, most urgent first (stable inside a priority), and how many there are. Never mutates the input. */
export function pendingTodos(todos: readonly TodoItem[], max = STRIP_ROWS): { rows: TodoItem[]; total: number } {
  const pending = todos.filter(isPending);
  const rows = pending
    .map((todo, index) => ({ todo, index }))
    .sort((a, b) => (RANK[a.todo.priority] ?? 2) - (RANK[b.todo.priority] ?? 2) || a.index - b.index)
    .slice(0, max)
    .map((entry) => entry.todo);
  return { rows, total: pending.length };
}

/** "Today", "Overdue" or "Oct 16" from a due date; null when absent or unparsable. */
export function dueChip(value: string | null | undefined): { label: string; overdue: boolean; today: boolean } | null {
  if (!value) return null;
  const date = parseISO(value);
  if (Number.isNaN(date.getTime())) return null;
  if (isToday(date)) return { label: "Today", overdue: false, today: true };
  if (isPast(date)) return { label: "Overdue", overdue: true, today: false };
  return { label: format(date, "MMM d"), overdue: false, today: false };
}
