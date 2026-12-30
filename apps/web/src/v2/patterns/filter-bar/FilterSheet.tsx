import { cva } from "class-variance-authority";
import { useId, useMemo, useState, type Ref } from "react";

import {
  Badge,
  Button,
  Pill,
  Sheet,
  SheetClose,
  SheetCloseButton,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import type { FilterBarValue, FilterDefinition } from "./FilterBar";
import { OptionsFooter, OptionsSearch, useBoundedOptions } from "../shared/bounded-options";

import { activeFilters, ANY_LABEL, selectedOf, withFilter } from "./filter-value";

// Mobile filters (ALY-70.7, AC-09, BR-07). Prototype PM-Tasks.dc.html: a `Filters` pill (h36, p background,
// b border, t2 13px) with an accent count, opening the bottom sheet `filters_` (mono 18 bold) with an accent
// `Reset`, one group per filter (mono 11 muted label, wrapping option chips h36: on = as + a border) and the
// accent results button (h50, radius 14). Exact sizes (ALY-70.9 tokens): pill and chips h-ay-control (36)
// over Button sm / Pill md (a coarse pointer keeps the Button's 52 touch height). Normalized: title 18 ->
// text-ay-xl, results button 50 -> Button lg (52), radius 14 -> 12.
// Bounded sheet (ALY-176, BR-01..BR-05): the ui Sheet caps the height (max-h-ay-sheet) and scrolls, the header
// (title, Reset, close X) and the results footer are pinned, chips truncate with their full label as title,
// and a long group gets the shared bounded-options search and "Show all N" (patterns/shared/bounded-options).

const choice = cva("h-ay-control", {
  variants: {
    on: { true: "border-ay-a bg-ay-as text-ay-t", false: "text-ay-t2" },
  },
});

interface FilterSheetProps {
  /** The Filters button (FilterBar moves focus there after the last active filter is removed). */
  triggerRef: Ref<HTMLButtonElement>;
  filters: readonly FilterDefinition[];
  value: FilterBarValue;
  onChange: (next: FilterBarValue) => void;
  resultsLabel?: string;
}

export function FilterSheet({ triggerRef, filters, value, onChange, resultsLabel }: FilterSheetProps) {
  const [open, setOpen] = useState(false);
  const count = activeFilters(filters, value).length;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button
          ref={triggerRef}
          variant="secondary"
          size="sm"
          aria-label={count > 0 ? `Filters, ${count} active` : "Filters"}
          className="h-ay-control gap-ay-6 rounded-ay-pill border-ay-b bg-ay-p text-ay-md font-normal text-ay-t2"
        >
          Filters
          {count > 0 ? <Badge count={count} /> : null}
        </Button>
      </SheetTrigger>
      <SheetContent aria-describedby={undefined}>
        <SheetHeader sticky className="flex-row items-center">
          <SheetTitle className="flex-1 text-ay-xl">
            filters
            <span aria-hidden="true" className="text-ay-a">
              _
            </span>
          </SheetTitle>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange({ ...value, filters: {} })}
            className="font-normal text-ay-base text-ay-a hover:text-ay-a"
          >
            Reset
          </Button>
          <SheetCloseButton />
        </SheetHeader>
        {filters.map((definition) => (
          <FilterGroup
            key={definition.id}
            definition={definition}
            selected={selectedOf(value, definition.id)}
            onSelect={(selected) => onChange(withFilter(value, definition.id, selected))}
          />
        ))}
        {resultsLabel ? (
          <SheetFooter sticky>
            <SheetClose asChild>
              <Button size="lg" className="w-full">
                {resultsLabel}
              </Button>
            </SheetClose>
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

interface FilterGroupProps {
  definition: FilterDefinition;
  selected: string | undefined;
  onSelect: (value: string | undefined) => void;
}

function FilterGroup({ definition, selected, onSelect }: FilterGroupProps) {
  const labelId = useId();
  const items = useMemo(
    () => (definition.hideAny ? [...definition.options] : [{ value: undefined, label: ANY_LABEL }, ...definition.options]),
    [definition.hideAny, definition.options],
  );
  const bounded = useBoundedOptions(items, selected);
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-ay-8">
      <span id={labelId} className="font-mono text-ay-xs text-ay-m">
        {definition.label}
      </span>
      {bounded.searchable ? <OptionsSearch label={definition.label} bounded={bounded} /> : null}
      <div className="flex flex-wrap gap-ay-8">
        {bounded.shown.map((item, index) => {
          const on = item.value === selected;
          return (
            <button
              key={`${index}:${item.value ?? ""}`}
              type="button"
              aria-pressed={on}
              onClick={() => onSelect(item.value)}
              className={cn("inline-flex min-w-ay-0 max-w-full rounded-ay-pill", FOCUS_RING)}
            >
              <Pill truncate className={choice({ on })}>
                {item.label}
              </Pill>
            </button>
          );
        })}
      </div>
      <OptionsFooter bounded={bounded} />
    </div>
  );
}
