import type { TodoViewCounts } from "@/services/todo.service";
import type { TodoStatusFilters, TodoViewFilters } from "./data/use-todo-queries";
import type { TodoBucketValue, TodoCategoryValue, TodoPriorityValue } from "./model/constants";
import type { TodosDensity, TodosLayout, TodosSort } from "./use-todos-prefs";

/** The four list views; the Board layout is a layout, not a view (the URL keeps the view). */
export type TodoViewId = TodoBucketValue;

/** Filters chosen on the screen (owned by the filters slice, state owned by TodosScreen). */
export interface TodosFilterState {
  priority: TodoPriorityValue | null;
  /** A known category, or any stored value (unknown categories display verbatim). */
  category: TodoCategoryValue | string | null;
  /** Already debounced by the filters control. */
  search: string;
}

export const NO_FILTERS: TodosFilterState = { priority: null, category: null, search: "" };

export function hasActiveFilters(filters: TodosFilterState): boolean {
  return filters.priority !== null || filters.category !== null || filters.search.trim() !== "";
}

/**
 * What TodosScreen hands to every slot and view. Views read filters/sort from here and never from the URL.
 * `viewFilters` feeds `useTodoView` (no `today`: the data layer adds it); the Logbook never gets a sort.
 * `statusFilters` feeds `useTodosByStatus` (Board).
 */
export interface TodosViewContext {
  view: TodoViewId;
  setView: (view: TodoViewId) => void;
  layout: TodosLayout;
  density: TodosDensity;
  sort: TodosSort;
  setSort: (sort: TodosSort) => void;
  filters: TodosFilterState;
  setFilters: (next: TodosFilterState) => void;
  filtersActive: boolean;
  clearFilters: () => void;
  viewFilters: TodoViewFilters;
  statusFilters: TodoStatusFilters;
  /** `?todo=<id>`, or null. Opened and closed by rows and the detail host, never touched by the view tabs. */
  openTodoId: string | null;
  setOpenTodoId: (id: string | null) => void;
  setDensity: (density: TodosDensity) => void;
  /** The counts the screen already loaded (its single counts query); undefined until loaded. Views never query counts. */
  counts?: TodoViewCounts;
  /**
   * New-todo-with-date intent (ALY-149.5, Upcoming "+"): `date` is an ISO YYYY-MM-DD. TodosScreen stores it in
   * `quickAddPrefill` as `{ date, nonce }` (a new nonce per request, so asking twice for the same date still
   * reaches the hero); the quick-add hero (ALY-149.7) takes it over and a date typed in the input wins (BR-11).
   */
  requestNewTodo?: (date: string) => void;
  /** The last request of `requestNewTodo`, or null once consumed. Cleared on a view change. */
  quickAddPrefill?: QuickAddPrefill | null;
  /** Called by the hero once it took the prefill over; clears `quickAddPrefill`. */
  consumeQuickAddPrefill?: () => void;
  /** What the hero currently holds (text and the "+" date chip), written by the hero, read by the New todo composer (ALY-149.8). */
  quickAddDraft?: { current: QuickAddDraft };
  /** Changes when the hero must empty itself (the composer created the todo from its text). */
  quickAddClearNonce?: number;
  /** Opens the New todo composer prefilled from the hero's current draft (ALY-149.8, AC-03). */
  openComposer?: () => void;
}

/** The hero's text and the date of its removable "+" chip (null when none). */
export interface QuickAddDraft {
  text: string;
  date: string | null;
}

/** A pending "new todo on this date" request; `nonce` changes on every request. */
export interface QuickAddPrefill {
  date: string;
  nonce: number;
}
