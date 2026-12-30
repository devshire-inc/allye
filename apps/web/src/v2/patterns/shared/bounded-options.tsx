import { useMemo, useState } from "react";

import { Button, Input } from "@v2/ui";

// Bounded option lists (ALY-176, BR-04, BR-05, NFR-02): a pill group with many options (a project with
// hundreds of epics) must not set the height of its Sheet or Dialog. Past SEARCH_FROM options the group
// gets a filter-as-you-type search (local, no request) and renders COLLAPSED_CAP pills behind "Show all N";
// the selected option always stays among the rendered pills, and search or expansion never touch the value.
// Shared by the Filters sheet (FilterSheet) and the Composer's pill rows (ChoiceGroup).

/** Options above which a group offers its search. */
export const SEARCH_FROM = 12;
/** Pills a long group renders before "Show all". */
export const COLLAPSED_CAP = 8;

interface OptionLike {
  value: string | undefined;
  label: string;
}

export interface BoundedOptions<T extends OptionLike> {
  searchable: boolean;
  query: string;
  setQuery: (query: string) => void;
  /** Options rendered as pills. */
  shown: readonly T[];
  /** Options matching the search (all of them without one). */
  matches: readonly T[];
  capped: boolean;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  /** "Show all" / "Show fewer" has something to toggle. */
  canToggle: boolean;
}

export function useBoundedOptions<T extends OptionLike>(options: readonly T[], selected: string | undefined): BoundedOptions<T> {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const searchable = options.length > SEARCH_FROM;
  const needle = searchable ? query.trim().toLowerCase() : "";
  const matches = useMemo(
    () => (needle ? options.filter((option) => option.label.toLowerCase().includes(needle)) : options),
    [options, needle],
  );
  const capped = searchable && !expanded && matches.length > COLLAPSED_CAP;
  const shown = useMemo(() => {
    const base = capped ? matches.slice(0, COLLAPSED_CAP) : matches;
    if (base.some((option) => option.value === selected)) return base;
    // The selection stays visible while capped or when the search excludes it.
    const picked = options.find((option) => option.value === selected);
    if (!picked) return base;
    return capped && matches.includes(picked) ? [...base.slice(0, COLLAPSED_CAP - 1), picked] : [...base, picked];
  }, [capped, matches, options, selected]);
  return {
    searchable,
    query,
    setQuery,
    shown,
    matches,
    capped,
    expanded,
    setExpanded,
    canToggle: searchable && matches.length > COLLAPSED_CAP,
  };
}

/** Search input over the options of one group; `label` names it ("epic" -> "Search epic"). */
export function OptionsSearch({ label, bounded }: { label: string; bounded: BoundedOptions<OptionLike> }) {
  return (
    <Input
      size="md"
      aria-label={`Search ${label}`}
      placeholder={`Search ${label}`}
      autoComplete="off"
      data-options-search=""
      // Enter filters nothing more and must not submit a surrounding form (the Composer).
      onKeyDown={(event) => {
        if (event.key === "Enter") event.preventDefault();
      }}
      value={bounded.query}
      onChange={(event) => bounded.setQuery(event.target.value)}
      wrapperClassName="min-w-ay-0"
    />
  );
}

/** The empty-search line with its clear action, and the "Show all N" / "Show fewer" toggle. */
export function OptionsFooter({ bounded }: { bounded: BoundedOptions<OptionLike> }) {
  return (
    <>
      {bounded.searchable && bounded.matches.length === 0 ? (
        <div className="flex items-center gap-ay-8 text-ay-md text-ay-m">
          <span>No matches</span>
          <Button variant="ghost" size="sm" onClick={() => bounded.setQuery("")} className="font-normal text-ay-a hover:text-ay-a">
            Clear search
          </Button>
        </div>
      ) : null}
      {bounded.canToggle ? (
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={!bounded.capped}
          onClick={() => bounded.setExpanded(!bounded.expanded)}
          className="self-start font-normal text-ay-base text-ay-a hover:text-ay-a"
        >
          {bounded.capped ? `Show all ${bounded.matches.length}` : "Show fewer"}
        </Button>
      ) : null}
    </>
  );
}
