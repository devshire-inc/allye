import { useEffect, useMemo } from "react";
import { hashKey, useQueryClient, type QueryKey } from "@tanstack/react-query";

import { compareKeys } from "@/lib/projects/board";
import { flattenPages, isInfiniteData } from "@/lib/projects/infinite";
import { TASK_STATUSES } from "@/lib/projects/constants";
import { parseSortParam, sortList } from "@/lib/projects/sort";
import { queryKeys } from "@/lib/query-keys";
import type { Task } from "@/types/projects.types";

// Previous / next task with J / K (v2-owned copy of v1 use-task-navigation, which v2 cannot import). The
// siblings are the cached task list the user came from (active lists first), in the order that list shows
// them; opened by URL it falls back to the spec's task list.

export interface TaskSiblingsFallback {
  /** Query key of `tasks`, excluded from the "list the user came from" lookup. */
  queryKey: QueryKey;
  tasks: Task[] | undefined;
}

/** The tasks of a cached list: a plain array, or the pages of a first-page-first list (ALY-179). */
function rowsOf(data: unknown): Task[] | undefined {
  if (Array.isArray(data)) return data as Task[];
  return isInfiniteData(data) ? flattenPages<Task>(data as never).items : undefined;
}

function useSiblingKeys(taskKey: string | undefined, fallback?: TaskSiblingsFallback): string[] {
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const fallbackHash = fallback ? hashKey(fallback.queryKey) : null;
  const contains = (q: { queryHash: string; state: { data: unknown } }) =>
    q.queryHash !== fallbackHash && !!rowsOf(q.state.data)?.some((t) => t.key === taskKey);
  const query =
    cache.findAll({ queryKey: queryKeys.tasks.lists(), type: "active" }).find(contains) ??
    cache
      .findAll({ queryKey: queryKeys.tasks.lists() })
      .filter(contains)
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
  const useFallback = !query && !!fallback?.tasks?.some((t) => t.key === taskKey);
  const data = useFallback ? fallback?.tasks : rowsOf(query?.state.data);
  const sort = useFallback ? null : parseSortParam(((query?.queryKey[2] ?? {}) as { sort?: string }).sort);
  return useMemo(
    () =>
      (sort
        ? sortList(data ?? [], sort, TASK_STATUSES)
        : (data ?? [])
            .slice()
            .sort((a, b) => compareKeys(a.spec.key, b.spec.key) || a.position - b.position || compareKeys(a.key, b.key))
      ).map((t) => t.key),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, sort?.field, sort?.desc],
  );
}

const TYPING_TARGET =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"]';
/** Something open that owns the keyboard: an inline field or unsaved Notes (a focused editor is already a typing target), a menu, a listbox, a popover or a confirmation. */
const KEYBOARD_OWNER =
  '[data-inline-editing], [data-task-notes-dirty], [role="menu"], [role="listbox"], [role="alertdialog"], [data-radix-popper-content-wrapper] [role="dialog"]';

/** True when a key must not trigger J / K: a modifier, a handled or composing event, a text field or an open owner. */
export function isTaskShortcutBlocked(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing) return true;
  for (const el of [event.target, document.activeElement]) {
    if (!(el instanceof Element)) continue;
    if ((el as HTMLElement).isContentEditable || el.closest(TYPING_TARGET)) return true;
  }
  return !!document.querySelector(KEYBOARD_OWNER);
}

export interface TaskSiblings {
  onPrev?: () => void;
  onNext?: () => void;
  /** 1-based position and total of the list, when the task is in it with at least one sibling. */
  position?: { index: number; total: number };
}

export function useTaskSiblings(
  taskKey: string | undefined,
  goTo: (key: string) => void,
  fallback?: TaskSiblingsFallback,
): TaskSiblings {
  const siblings = useSiblingKeys(taskKey, fallback);
  const index = taskKey ? siblings.indexOf(taskKey) : -1;
  const prevKey = index > 0 ? siblings[index - 1] : undefined;
  const nextKey = index >= 0 && index < siblings.length - 1 ? siblings[index + 1] : undefined;

  useEffect(() => {
    if (!taskKey || index < 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (isTaskShortcutBlocked(event)) return;
      if (event.key === "j" && nextKey) goTo(nextKey);
      if (event.key === "k" && prevKey) goTo(prevKey);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [taskKey, index, nextKey, prevKey, goTo]);

  if (index < 0 || siblings.length < 2) return {};
  return {
    onPrev: prevKey ? () => goTo(prevKey) : undefined,
    onNext: nextKey ? () => goTo(nextKey) : undefined,
    position: { index: index + 1, total: siblings.length },
  };
}
