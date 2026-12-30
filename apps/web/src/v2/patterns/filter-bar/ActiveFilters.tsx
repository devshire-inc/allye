import { useRef, type RefObject } from "react";

import { Button, Pill } from "@v2/ui";

import type { FilterBarValue, FilterDefinition } from "./FilterBar";
import { activeFilters, withFilter } from "./filter-value";

// Active filters row (ALY-70.7, AC-09, D-07): one removable Pill per set filter (keys without a definition
// included, shown cleaned and capped: filter-value.ts) and "Clear all", in both layouts. Focus: removing a
// Pill moves focus to the next Pill's remove button; removing the last Pill or Clear all moves it to
// `fallbackFocusRef`: the search input at md and up, the Filters button below md (focusing a text field
// there would pop the keyboard).
// Prototype Memories.dc.html sector row: h30 pills, gap 8, then the accent `clear` text button (h30, 0 10
// padding, 12px). Normalized: pill 30 -> Pill md (32), clear h30 -> Button sm (32). Copy: AC-09 names the
// action "Clear all" (the prototype says `clear`).

interface ActiveFiltersProps {
  filters: readonly FilterDefinition[];
  value: FilterBarValue;
  onChange: (next: FilterBarValue) => void;
  /** Focus target after the last Pill or Clear all. */
  fallbackFocusRef: RefObject<HTMLElement>;
}

export function ActiveFilters({ filters, value, onChange, fallbackFocusRef }: ActiveFiltersProps) {
  const pills = useRef(new Map<string, HTMLSpanElement>());
  const active = activeFilters(filters, value);
  if (active.length === 0 && value.search === "") return null;

  const remove = (index: number) => {
    const next = active[index + 1];
    onChange(withFilter(value, active[index].id, undefined));
    const target = next ? pills.current.get(next.id)?.querySelector("button") : null;
    (target ?? fallbackFocusRef.current)?.focus();
  };

  return (
    <div role="group" aria-label="Active filters" className="flex flex-wrap items-center gap-ay-8">
      {active.map((filter, index) => (
        <Pill
          key={filter.id}
          ref={(node) => {
            if (node) pills.current.set(filter.id, node);
            else pills.current.delete(filter.id);
          }}
          onRemove={() => remove(index)}
        >
          {filter.text}
        </Pill>
      ))}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          onChange({ search: "", filters: {} });
          fallbackFocusRef.current?.focus();
        }}
        className="px-ay-10 font-normal text-ay-a hover:text-ay-a"
      >
        Clear all
      </Button>
    </div>
  );
}
