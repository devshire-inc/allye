import type { TMemory } from "@/types/memory.types";

import type { MemoriesSort } from "./memories-url";

// Date grouping of the memories list (ALY-127.4; AC-06, AC-27, BR-03, D-21, D-22). Pure: rows are grouped on
// the client only for the two date sorts, by the LOCAL calendar date of `updatedAt` / `createdAt`. Importance
// is one list without headings. The flat model is what the virtualized List renders: heading rows are rows
// of their own (same fixed height as items), so aria-setsize / aria-posinset stay consistent.

export type MemoryGroupId = "today" | "yesterday" | "week" | "earlier";

export const MEMORY_GROUP_LABELS: Record<MemoryGroupId, string> = {
  today: "TODAY",
  yesterday: "YESTERDAY",
  week: "THIS WEEK",
  earlier: "EARLIER",
};

const GROUP_ORDER: readonly MemoryGroupId[] = ["today", "yesterday", "week", "earlier"];

/**
 * THIS WEEK: the last 7 local days (today is day 0) minus today and yesterday, so days 2..6 back; day 7 back
 * and older is EARLIER. Deviation from v1: "last 7 days" is read as a window that includes today.
 */
const WEEK_LAST_DAY = 6;

export type MemoryFlatRow =
  | { kind: "heading"; key: string; group: MemoryGroupId; label: string; count: number }
  | { kind: "item"; key: string; memory: TMemory }
  | { kind: "sentinel"; key: string };

/** Whole local calendar days between `date` and `now` (DST-safe: compares local Y/M/D, not 24h spans). */
export function localDayDiff(date: Date, now: Date): number {
  const a = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const b = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((a - b) / 86_400_000);
}

export function groupOf(iso: string, now: Date): MemoryGroupId {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "earlier";
  const diff = localDayDiff(date, now);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  if (diff <= WEEK_LAST_DAY) return "week";
  return "earlier";
}

export function isGroupedSort(sort: MemoriesSort): boolean {
  return sort !== "importance";
}

export interface MemoryGroup {
  id: MemoryGroupId;
  label: string;
  memories: TMemory[];
}

/** Non-empty groups in TODAY, YESTERDAY, THIS WEEK, EARLIER order; server order is kept inside a group. */
export function groupMemories(memories: readonly TMemory[], sort: MemoriesSort, now: Date): MemoryGroup[] {
  if (!isGroupedSort(sort)) return memories.length ? [{ id: "today", label: "", memories: [...memories] }] : [];
  const field = sort === "created" ? "createdAt" : "updatedAt";
  const buckets = new Map<MemoryGroupId, TMemory[]>();
  for (const memory of memories) {
    const id = groupOf(memory[field], now);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(memory);
    else buckets.set(id, [memory]);
  }
  return GROUP_ORDER.filter((id) => buckets.has(id)).map((id) => ({
    id,
    label: MEMORY_GROUP_LABELS[id],
    memories: buckets.get(id) ?? [],
  }));
}

/** Heading rows + item rows (no headings for importance). The caller appends the sentinel. */
export function flattenMemories(memories: readonly TMemory[], sort: MemoriesSort, now: Date): MemoryFlatRow[] {
  const rows: MemoryFlatRow[] = [];
  const grouped = isGroupedSort(sort);
  for (const group of groupMemories(memories, sort, now)) {
    if (grouped) {
      rows.push({ kind: "heading", key: `heading:${group.id}`, group: group.id, label: group.label, count: group.memories.length });
    }
    for (const memory of group.memories) rows.push({ kind: "item", key: `item:${memory.id}`, memory });
  }
  return rows;
}
