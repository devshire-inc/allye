import { cleanUserText } from "@v2/ui/errors/to-user-error";

import { ownString } from "../shared/own";

import type { FilterBarValue, FilterDefinition } from "./FilterBar";

// Pure helpers over the controlled FilterBar value (ALY-70.7). Internal: not exported by the barrel.
// Keys are read as own keys only. Text the definitions do not know (a key without a definition, a
// value missing from the options: raw caller or URL data) is cleaned like any caller string (cleanUserText:
// invisible and bidi controls removed, control runs and line breaks to one space; ALY-70.12) and
// capped. The value itself, and the key `onChange` removes, stay the caller's.

/** Label of the "no filter" choice (the prototype's `Any`). */
export const ANY_LABEL = "Any";

/** Longest shown text for a value or key the definitions do not know (raw caller/URL data). */
export const UNKNOWN_LABEL_MAX = 60;

/** Raw caller text as shown: cleaned, then capped at UNKNOWN_LABEL_MAX. */
const shown = (raw: string) => {
  const text = cleanUserText(raw) ?? "";
  return text.length > UNKNOWN_LABEL_MAX ? `${text.slice(0, UNKNOWN_LABEL_MAX - 1)}…` : text;
};

/** The selected option value of filter `id`; undefined = Any. */
export function selectedOf(value: FilterBarValue, id: string): string | undefined {
  return ownString(value.filters, id);
}

/** Display label of a filter's selected value; values missing from the options show cleaned and capped. */
export function optionLabel(definition: FilterDefinition, selected: string | undefined): string {
  if (selected === undefined) return ANY_LABEL;
  return definition.options.find((option) => option.value === selected)?.label ?? shown(selected);
}

/** `value` with filter `id` set to `selected`, or removed when `selected` is undefined (own keys only). */
export function withFilter(value: FilterBarValue, id: string, selected: string | undefined): FilterBarValue {
  const kept = Object.entries(value.filters).filter(([key]) => key !== id);
  return { ...value, filters: Object.fromEntries(selected === undefined ? kept : [...kept, [id, selected]]) };
}

export interface ActiveFilter {
  id: string;
  /** Pill text: `label: value`. */
  text: string;
}

/** Set filters in definition order, then keys without a definition (shown cleaned and capped). */
export function activeFilters(filters: readonly FilterDefinition[], value: FilterBarValue): ActiveFilter[] {
  const known = new Set(filters.map((definition) => definition.id));
  const defined = filters.flatMap((definition) => {
    const selected = selectedOf(value, definition.id);
    return selected === undefined ? [] : [{ id: definition.id, text: `${definition.label}: ${optionLabel(definition, selected)}` }];
  });
  const unknown = Object.keys(value.filters)
    .filter((key) => !known.has(key))
    .flatMap((key) => {
      const selected = selectedOf(value, key);
      return selected === undefined ? [] : [{ id: key, text: shown(`${key}: ${selected}`) }];
    });
  return [...defined, ...unknown];
}
