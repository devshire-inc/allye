import type { DocumentDockAction } from "./types";

// Dock actions of a one-panel-at-a-time sidebar card (ALY-164.1, BR-03).

export interface ToggleDockActionsInput<Id extends string> {
  ids: readonly Id[];
  labels: { readonly [K in NoInfer<Id>]: string };
  /** Trailing counts by id; an id without one shows none. */
  counts?: { readonly [K in NoInfer<Id>]?: string | number };
  /** The open panel, or null when the card is closed. */
  active: NoInfer<Id> | null;
  /** Called with the pressed id, or null when the pressed tab was the open one (it closes the card). */
  onChange: (next: NoInfer<Id> | null) => void;
}

/** Dock actions for a one-panel-at-a-time card: pressing the active tab closes the card (BR-03). */
export function toggleDockActions<Id extends string>({
  ids,
  labels,
  counts,
  active,
  onChange,
}: ToggleDockActionsInput<Id>): DocumentDockAction[] {
  return ids.map((id) => ({
    id,
    label: labels[id],
    count: counts?.[id],
    active: active === id,
    onSelect: () => onChange(active === id ? null : id),
  }));
}
