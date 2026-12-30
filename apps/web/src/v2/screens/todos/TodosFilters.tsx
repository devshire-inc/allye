import { useCallback, useEffect, useRef, useState } from "react";

import { Button, Select } from "@v2/ui";
import { FilterBar, PriorityMark, type FilterBarValue, type FilterDefinition } from "@v2/patterns";

import { useIsMobile } from "@/hooks/use-mobile";

import { CATEGORY_LABEL, PRIORITY_LABEL, TODO_CATEGORIES, type TodoPriorityValue } from "./model/constants";
import { NO_FILTERS, type TodosFilterState, type TodosViewContext } from "./todos-types";
import { useOpenShortcutsHelp } from "./use-todo-shortcuts";
import { TODOS_DENSITIES, TODOS_SORTS, type TodosDensity, type TodosSort } from "./use-todos-prefs";

/** Search is sent to the server only after the user stops typing for this long (AC-12). */
const SEARCH_DEBOUNCE_MS = 250;

const DENSITY_LABEL: Record<TodosDensity, string> = { compact: "Compact", normal: "Normal", comfortable: "Comfortable" };

/** Manual order is the default; every other sort is labelled as replacing it (AC-12). */
const SORT_LABEL: Record<TodosSort, string> = {
  manual: "Manual order",
  priority: "Priority (not manual)",
  date: "Date (not manual)",
  created: "Created (not manual)",
  title: "Title (not manual)",
};

const CATEGORY_FILTER: FilterDefinition = {
  id: "category",
  label: "Category",
  options: TODO_CATEGORIES.map((value) => ({ value, label: CATEGORY_LABEL[value] })),
};
const FILTER_DEFINITIONS = [CATEGORY_FILTER] as const;
const PRIORITY_CHIPS: readonly TodoPriorityValue[] = ["urgent", "high", "medium", "low"];
const SORT_OPTIONS = TODOS_SORTS.map((value) => ({ value, label: SORT_LABEL[value] }));

export interface TodosFiltersProps {
  ctx: TodosViewContext;
}

/**
 * Filters of the Todos screen (ALY-149.3, AC-12, BR-03, D-08): priority chips, search (debounced, server-side `q`),
 * category (the 8 categories), sort (not on the Logbook) and density. The screen owns the filter state; this
 * control keeps only the typed draft and calls `ctx.setFilters` once the draft has been stable for 250 ms.
 * Search and category reuse the FilterBar pattern (its Filters sheet and active pills on phones); the other
 * controls are plain groups so the whole component can be re-hosted inside a Sheet (ALY-149.14).
 */
export function TodosFilters({ ctx }: TodosFiltersProps) {
  const { filters, setFilters, view } = ctx;
  // Touch layouts have no rail and no keyboard: the help is reached from this menu (ALY-150.4, AC-08).
  const mobile = useIsMobile();
  const openHelp = useOpenShortcutsHelp();
  const [draft, setDraft] = useState(filters.search);
  const latest = useRef(filters);
  latest.current = filters;
  // The last search value this control pushed (or saw); a different value from outside is a reset (Clear filters).
  const sent = useRef(filters.search);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancel = useCallback(() => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  useEffect(() => {
    if (filters.search === sent.current) return;
    sent.current = filters.search;
    cancel();
    setDraft(filters.search);
  }, [filters.search, cancel]);

  // Cleared from outside (clearFilters sets NO_FILTERS): drop a pending search even when the applied search was already empty.
  useEffect(() => {
    if (filters !== NO_FILTERS) return;
    sent.current = "";
    cancel();
    setDraft("");
  }, [filters, cancel]);

  useEffect(() => cancel, [cancel]);

  const push = (patch: Partial<TodosFilterState>) => {
    const next = { ...latest.current, ...patch };
    if (patch.search !== undefined) sent.current = patch.search;
    setFilters(next);
  };

  const onSearch = (search: string) => {
    setDraft(search);
    cancel();
    timer.current = setTimeout(() => {
      timer.current = undefined;
      if (search !== latest.current.search) push({ search });
    }, SEARCH_DEBOUNCE_MS);
  };

  const onBarChange = (next: FilterBarValue) => {
    const category = next.filters.category ?? null;
    if (category !== filters.category) {
      // A category change (or Clear all) applies at once, with the draft it carries.
      cancel();
      setDraft(next.search);
      push({ category, search: next.search });
      return;
    }
    if (next.search !== draft) onSearch(next.search);
  };

  const setPriority = (priority: TodoPriorityValue | null) => push({ priority });

  return (
    <div role="group" aria-label="Todo filters" className="flex flex-wrap items-center gap-ay-8">
      <FilterBar
        aria-label="Search and category"
        searchLabel="Search todos"
        searchPlaceholder="Search todos"
        filters={FILTER_DEFINITIONS}
        value={{ search: draft, filters: filters.category ? { category: filters.category } : {} }}
        onChange={onBarChange}
      />
      <div role="group" aria-label="Priority" className="flex flex-wrap items-center gap-ay-4">
        <Button
          variant={filters.priority === null ? "primary" : "ghost"}
          size="sm"
          aria-pressed={filters.priority === null}
          onClick={() => setPriority(null)}
        >
          All
        </Button>
        {PRIORITY_CHIPS.map((priority) => (
          <Button
            key={priority}
            variant={filters.priority === priority ? "primary" : "ghost"}
            size="sm"
            aria-label={PRIORITY_LABEL[priority]}
            aria-pressed={filters.priority === priority}
            onClick={() => setPriority(filters.priority === priority ? null : priority)}
          >
            <PriorityMark priority={priority} />
          </Button>
        ))}
      </div>
      {view === "logbook" || ctx.layout === "board" ? null : (
        <Select
          size="sm"
          aria-label="Sort"
          value={ctx.sort}
          onValueChange={(value) => {
            const next = TODOS_SORTS.find((sort) => sort === value);
            if (next) ctx.setSort(next);
          }}
          options={SORT_OPTIONS}
          wrapperClassName="w-auto min-w-ay-listbox"
        />
      )}
      <div role="group" aria-label="Density" className="flex gap-ay-4 rounded-ay-12 border border-ay-b bg-ay-p p-ay-4">
        {TODOS_DENSITIES.map((density) => (
          <Button
            key={density}
            variant={ctx.density === density ? "primary" : "ghost"}
            size="sm"
            aria-pressed={ctx.density === density}
            onClick={() => ctx.setDensity(density)}
          >
            {DENSITY_LABEL[density]}
          </Button>
        ))}
      </div>
      {mobile && openHelp ? (
        <Button variant="ghost" size="sm" onClick={openHelp}>
          Keyboard shortcuts
        </Button>
      ) : null}
    </div>
  );
}
