import { createContext, useContext } from "react";

import type { TodoItem } from "@/services/todo.service";

import type { TodoPriority } from "./data/use-todo-mutations";

// Context, hook and helper of TodoActions (ALY-149.10), apart from the provider component so fast refresh keeps both.

const TITLE_MAX = 200;
const COPY_SUFFIX = " (copy)";

/** "<title> (copy)", the original shortened when the suffix would pass the API's 200 characters. */
export function copyTitleOf(title: string): string {
  return title.length + COPY_SUFFIX.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - COPY_SUFFIX.length)}${COPY_SUFFIX}` : `${title}${COPY_SUFFIX}`;
}

export interface TodoActions {
  /** Local calendar date, YYYY-MM-DD. */
  today: string;
  open: (todo: TodoItem) => void;
  /** Complete, or reopen when the todo is completed or cancelled. */
  toggleDone: (todo: TodoItem) => Promise<void>;
  /** null clears the date (Someday). */
  schedule: (todo: TodoItem, date: string | null) => Promise<void>;
  setPriority: (todo: TodoItem, priority: TodoPriority) => Promise<void>;
  duplicate: (todo: TodoItem) => Promise<void>;
  copyLink: (todo: TodoItem) => Promise<void>;
  copyTitle: (todo: TodoItem) => Promise<void>;
  /** Asks for confirmation, then deletes optimistically. */
  remove: (todo: TodoItem) => void;
  /** A duplicate of this todo is in flight (double submit is blocked). */
  isDuplicating: (id: string) => boolean;
}

export const TodoActionsContext = createContext<TodoActions | null>(null);

/** The actions of the enclosing TodosScreen, or null outside it. */
export function useTodoActions(): TodoActions | null {
  return useContext(TodoActionsContext);
}
