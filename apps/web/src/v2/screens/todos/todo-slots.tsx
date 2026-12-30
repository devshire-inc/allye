import type { ReactNode } from "react";

import type { TodoItem } from "@/services/todo.service";

import { TodoDetailHost } from "./TodoDetailHost";
import { TodoRowMenu, type TodoRowReorder } from "./TodoRowMenu";
import { TodosRail } from "./rail/TodosRail";
import type { TodosViewContext } from "./todos-types";

// Default slot functions (ALY-149.10, .13): plain functions returning an element, no hooks (hooks live in the
// components they render). Kept apart from those components so fast refresh keeps both.

/** Default `detail` slot of TodosScreen. */
export function renderTodoDetail(ctx: TodosViewContext): ReactNode {
  return <TodoDetailHost ctx={ctx} />;
}

/** Stable `renderMenu` of the rows (a module-level function, never an inline arrow). */
export function renderTodoRowMenu(todo: TodoItem, reorder?: TodoRowReorder): ReactNode {
  return <TodoRowMenu todo={todo} reorder={reorder} />;
}

/** Default `rail` slot of TodosScreen. */
export function renderTodosRail(ctx: TodosViewContext): ReactNode {
  return <TodosRail ctx={ctx} />;
}
