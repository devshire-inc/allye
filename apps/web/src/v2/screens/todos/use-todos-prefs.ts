import { useCallback, useState } from "react";

/**
 * Todos preferences, persisted per browser (ALY-149.2, AC-01). Keys are a contract: `allye:todos:layout|live|density|sort`.
 * Every storage access is guarded (private mode, quota, disabled storage); an invalid or missing value falls back to the default.
 */
export const TODOS_LAYOUTS = ["list", "board"] as const;
export type TodosLayout = (typeof TODOS_LAYOUTS)[number];

export const TODOS_DENSITIES = ["compact", "normal", "comfortable"] as const;
export type TodosDensity = (typeof TODOS_DENSITIES)[number];

export const TODOS_SORTS = ["manual", "priority", "date", "created", "title"] as const;
export type TodosSort = (typeof TODOS_SORTS)[number];

export interface TodosPrefs {
  layout: TodosLayout;
  live: boolean;
  density: TodosDensity;
  sort: TodosSort;
}

export const TODOS_PREF_KEYS = {
  layout: "allye:todos:layout",
  live: "allye:todos:live",
  density: "allye:todos:density",
  sort: "allye:todos:sort",
} as const;

export const TODOS_PREF_DEFAULTS: TodosPrefs = { layout: "list", live: true, density: "normal", sort: "manual" };

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the preference lives for this session only.
  }
}

function oneOf<T extends string>(values: readonly T[], raw: string | null, fallback: T): T {
  return raw !== null && (values as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

export function readTodosPrefs(): TodosPrefs {
  const live = read(TODOS_PREF_KEYS.live);
  return {
    layout: oneOf(TODOS_LAYOUTS, read(TODOS_PREF_KEYS.layout), TODOS_PREF_DEFAULTS.layout),
    live: live === "true" ? true : live === "false" ? false : TODOS_PREF_DEFAULTS.live,
    density: oneOf(TODOS_DENSITIES, read(TODOS_PREF_KEYS.density), TODOS_PREF_DEFAULTS.density),
    sort: oneOf(TODOS_SORTS, read(TODOS_PREF_KEYS.sort), TODOS_PREF_DEFAULTS.sort),
  };
}

export interface UseTodosPrefs extends TodosPrefs {
  setLayout: (value: TodosLayout) => void;
  setLive: (value: boolean) => void;
  setDensity: (value: TodosDensity) => void;
  setSort: (value: TodosSort) => void;
}

export function useTodosPrefs(): UseTodosPrefs {
  const [prefs, setPrefs] = useState<TodosPrefs>(readTodosPrefs);
  const setLayout = useCallback((value: TodosLayout) => {
    write(TODOS_PREF_KEYS.layout, value);
    setPrefs((p) => ({ ...p, layout: value }));
  }, []);
  const setLive = useCallback((value: boolean) => {
    write(TODOS_PREF_KEYS.live, String(value));
    setPrefs((p) => ({ ...p, live: value }));
  }, []);
  const setDensity = useCallback((value: TodosDensity) => {
    write(TODOS_PREF_KEYS.density, value);
    setPrefs((p) => ({ ...p, density: value }));
  }, []);
  const setSort = useCallback((value: TodosSort) => {
    write(TODOS_PREF_KEYS.sort, value);
    setPrefs((p) => ({ ...p, sort: value }));
  }, []);
  return { ...prefs, setLayout, setLive, setDensity, setSort };
}
