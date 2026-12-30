import { cva } from "class-variance-authority";
import { forwardRef, useRef, type HTMLAttributes } from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Input } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { ActiveFilters } from "./ActiveFilters";
import { selectedOf, withFilter } from "./filter-value";
import { FilterMenu } from "./FilterMenu";
import { FilterSheet } from "./FilterSheet";

// FilterBar (ALY-70.7, AC-09, BR-07, D-05, D-07): presentational filters for list screens. Controlled: the
// caller owns `value` and receives every change through `onChange`; no URL sync (D-05). At md and up the
// search sits next to one dropdown chip per filter (FilterMenu); below md next to a `Filters` button that
// opens a Sheet (FilterSheet). Active filters show as removable Pills with "Clear all" in both layouts.
// Search (prototype P-Tasks.dc.html toolbar label: 230 x 36, radius 10, 0 12 padding, gap 10, p background,
// b border, mono 12, accent `>` prompt; mobile M-Memories.dc.html: h46, radius 14, b2 border, mono 13).
// Exact sizes (ALY-70.9 tokens): desktop Input sm at w-ay-search x h-ay-control (230 x 36; a coarse pointer
// keeps the Input's 52 touch height), mobile Input md at h-ay-control-mobile (46, also under a coarse
// pointer: 46 >= 44). Normalized: radius 10 -> 8 (Input sm), radius 14 -> 12 (Input md), 13px ->
// text-ay-md. A text input (as in the prototype), not type=search, which adds a native clear button; the
// root is the search landmark.

export interface FilterOption {
  value: string;
  label: string;
}

export interface FilterDefinition {
  /** Key of this filter in `value.filters`. */
  id: string;
  /** Chip prefix and group name ("spec", "priority"). */
  label: string;
  options: readonly FilterOption[];
  /** Leaves the "Any" choice out of this facet's menu or sheet group (default: offered). Pills and Clear all still remove the filter. */
  hideAny?: boolean;
}

export interface FilterBarValue {
  search: string;
  /**
   * Selected option value by filter id (own keys only); a missing id means "Any". A key without a
   * definition still counts as active and shows as a removable Pill of its key and value (cleaned like
   * any caller text and capped at 60 characters; the key `onChange` removes stays the caller's).
   */
  filters: Readonly<Record<string, string>>;
}

export interface FilterBarProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "onChange" | "children" | "role" | "dangerouslySetInnerHTML"> {
  filters: readonly FilterDefinition[];
  value: FilterBarValue;
  onChange: (next: FilterBarValue) => void;
  /** Accessible name of the search input. */
  searchLabel: string;
  searchPlaceholder?: string;
  /** Mobile filters Sheet: label of the button that closes it (e.g. "Show 12 tasks"); omitted = no button. */
  resultsLabel?: string;
}

const search = cva("bg-ay-p font-mono gap-ay-10", {
  variants: {
    layout: {
      desktop: "h-ay-control w-ay-search border-ay-b px-ay-12",
      mobile: "h-ay-control-mobile coarse:h-ay-control-mobile min-w-ay-0 flex-1 text-ay-md",
    },
  },
});

const bar = cva("flex items-center gap-ay-8", {
  variants: {
    layout: { desktop: "flex-wrap", mobile: "" },
  },
});

export const FilterBar = forwardRef<HTMLDivElement, FilterBarProps>(function FilterBar(
  {
    filters,
    value,
    onChange,
    searchLabel,
    searchPlaceholder,
    resultsLabel,
    className,
    "aria-label": ariaLabel = "Filters",
    ...rest
  },
  ref,
) {
  const layout = useMediaQuery(MD_MEDIA_QUERY) ? "desktop" : "mobile";
  const searchRef = useRef<HTMLInputElement>(null);
  const filtersButtonRef = useRef<HTMLButtonElement>(null);
  return (
    <div ref={ref} {...rest} role="search" aria-label={ariaLabel} className={cn("flex flex-col gap-ay-8", className)}>
      <div className={bar({ layout })}>
        <Input
          ref={searchRef}
          enterKeyHint="search"
          size={layout === "desktop" ? "sm" : "md"}
          aria-label={searchLabel}
          placeholder={searchPlaceholder}
          value={value.search}
          onChange={(event) => onChange({ ...value, search: event.target.value })}
          leading={
            <span aria-hidden="true" className="font-mono text-ay-a">
              &gt;
            </span>
          }
          wrapperClassName={search({ layout })}
        />
        {layout === "desktop" ? (
          filters.map((definition) => (
            <FilterMenu
              key={definition.id}
              definition={definition}
              selected={selectedOf(value, definition.id)}
              onSelect={(selected) => onChange(withFilter(value, definition.id, selected))}
            />
          ))
        ) : (
          <FilterSheet triggerRef={filtersButtonRef} filters={filters} value={value} onChange={onChange} resultsLabel={resultsLabel} />
        )}
      </div>
      <ActiveFilters
        filters={filters}
        value={value}
        onChange={onChange}
        fallbackFocusRef={layout === "desktop" ? searchRef : filtersButtonRef}
      />
    </div>
  );
});
