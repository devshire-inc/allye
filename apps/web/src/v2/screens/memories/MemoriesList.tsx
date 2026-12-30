import { useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { FilterBar, type FilterBarValue, type FilterDefinition } from "@v2/patterns";
import { Button, EmptyState, ErrorState, List, Pill, RowMenu, Skeleton, Tabs, TabsList, TabsTrigger } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";
import { formatRelativeAge } from "@/lib/memory-graph-v2/format-relative-age";
import { MEMORY_CATEGORIES, getCategoryFromTags } from "@/lib/memory-category";
import type { TMemory, TMemoryImportance } from "@/types/memory.types";

import { CATEGORY_TONE, categoryLabel } from "./category";
import type { MemoryRef } from "./contracts";

// v2 memory list (ALY-75.2). The graph's List view (ALY-127.9: the Browse tab is gone).
// v1 Browse (components/memories/browse/MemoryList.tsx) searches the loaded memories by title and tag;
// the importance and category filters and the sort are client-side over the same loaded list (the API list
// already returns everything the v1 screen showed). Rows are List rows with a RowMenu (edit, delete).

const IMPORTANCE_OPTIONS: ReadonlyArray<{ value: TMemoryImportance; label: string }> = [
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

const FILTERS: readonly FilterDefinition[] = [
  { id: "category", label: "Category", options: MEMORY_CATEGORIES.map((c) => ({ value: c, label: categoryLabel(c) })) },
  { id: "importance", label: "Importance", options: IMPORTANCE_OPTIONS },
];

// Prototype Memories.dc.html sort chips: Relevance (API order) / Recent (updatedAt) / Most accessed.
type SortKey = "relevance" | "recent" | "accessed";
const SORTS: ReadonlyArray<{ value: SortKey; label: string }> = [
  { value: "relevance", label: "Relevance" },
  { value: "recent", label: "Recent" },
  { value: "accessed", label: "Most accessed" },
];
const isSort = (value: string): value is SortKey => SORTS.some((sort) => sort.value === value);

// Importance bar: four levels on token fractions (prototype bar: 48 x 4, fill = importance %).
const IMPORTANCE_FILL: Record<TMemoryImportance, string> = {
  low: "w-1/4",
  medium: "w-1/2",
  high: "w-3/4",
  critical: "w-full",
};
const IMPORTANCE_LABEL: Record<TMemoryImportance, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
const MAX_TAGS = 2;

const SKELETON_ROWS = 6;
const EMPTY_ICON = 32 as const;
const ACTION_ICON = 12 as const;

const UNTITLED = "Untitled memory";
const titleOf = (memory: TMemory) => memory.title || UNTITLED;

interface MemoryFilters {
  query: string;
  category: string;
  importance: string;
  sort: SortKey;
}
const EMPTY_FILTERS: MemoryFilters = { query: "", category: "", importance: "", sort: "relevance" };

function age(value: string): string {
  return Number.isNaN(new Date(value).getTime()) ? "" : formatRelativeAge(value);
}

function ImportanceBar({ importance }: { importance: TMemoryImportance }) {
  return (
    <span
      role="img"
      aria-label={`Importance: ${IMPORTANCE_LABEL[importance]}`}
      className="flex h-ay-4 w-ay-52 shrink-0 rounded-ay-pill bg-ay-b"
    >
      <span className={cn("h-ay-4 rounded-ay-pill bg-ay-a", IMPORTANCE_FILL[importance])} />
    </span>
  );
}

function applyFilters(memories: readonly TMemory[], filters: MemoryFilters): TMemory[] {
  const q = filters.query.trim().toLowerCase();
  const rows = memories.filter((m) => {
    if (q && !((m.title || "").toLowerCase().includes(q) || m.tags.some((t) => t.toLowerCase().includes(q)))) return false;
    if (filters.category && getCategoryFromTags(m.tags) !== filters.category) return false;
    if (filters.importance && m.importance !== filters.importance) return false;
    return true;
  });
  if (filters.sort === "recent") rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (filters.sort === "accessed") rows.sort((a, b) => b.accessCount - a.accessCount);
  return rows;
}

export interface MemoriesListProps {
  memories: readonly TMemory[];
  isLoading: boolean;
  /** The load failure (any thrown value; mapped by ErrorState with toUserError). */
  error?: unknown;
  mobile: boolean;
  /** Highlights the row of the memory open in the detail. */
  selectedId?: string | null;
  onRetry: () => void;
  onOpen: (id: string) => void;
  onDelete: (memory: MemoryRef) => void;
  onCreate: () => void;
}

export function MemoriesList({ memories, isLoading, error, mobile, selectedId, onRetry, onOpen, onDelete, onCreate }: MemoriesListProps) {
  const [filters, setFilters] = useState<MemoryFilters>(EMPTY_FILTERS);
  const failed = error !== undefined && error !== null;
  const rows = useMemo(() => applyFilters(memories, filters), [memories, filters]);
  const isFiltered = filters.query.trim().length > 0 || filters.category !== "" || filters.importance !== "";

  const barValue: FilterBarValue = {
    search: filters.query,
    filters: {
      ...(filters.category ? { category: filters.category } : {}),
      ...(filters.importance ? { importance: filters.importance } : {}),
    },
  };
  const onBar = (next: FilterBarValue) =>
    setFilters((current) => ({
      ...current,
      query: next.search,
      category: next.filters.category ?? "",
      importance: next.filters.importance ?? "",
    }));

  let body;
  if (isLoading) {
    body = (
      <div role="status" aria-label="Loading memories" className="flex flex-col gap-ay-8">
        <span className="sr-only">Loading memories</span>
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <Skeleton key={i} shape="block" />
        ))}
      </div>
    );
  } else if (failed) {
    body = <ErrorState error={error} onRetry={onRetry} />;
  } else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name={isFiltered ? "search" : "memories"} size={EMPTY_ICON} />}
        title={isFiltered ? "No matches" : "No memories yet"}
        description={
          isFiltered
            ? "Clear the filters to see every memory."
            : "Memories are your team's knowledge base: decisions, context and learnings that survive between sessions."
        }
        action={
          isFiltered ? (
            <Button variant="secondary" size="sm" onClick={() => setFilters(EMPTY_FILTERS)}>
              Clear filters
            </Button>
          ) : (
            <Button size="sm" leadingIcon={<PixelIcon name="plus" size={ACTION_ICON} />} onClick={onCreate}>
              Create your first memory
            </Button>
          )
        }
      />
    );
  } else {
    const renderMemory = (memory: TMemory) => {
      const name = titleOf(memory);
      const category = getCategoryFromTags(memory.tags);
      const selected = memory.id === selectedId;
      const tags = memory.tags.slice(category ? 1 : 0, (category ? 1 : 0) + MAX_TAGS);
      const chip = (
        <Pill size="sm">{category ? categoryLabel(category) : "Memory"}</Pill>
      );
      const dot = (
        <span aria-hidden="true" className={cn("size-ay-8 shrink-0 rounded-ay-pill", PILL_TONE_BG[category ? CATEGORY_TONE[category] : "neutral"])} />
      );
      const open = () => onOpen(memory.id);
      const items = [
        { id: "edit", label: "Edit", icon: <PixelIcon name="edit" size={ACTION_ICON} />, onSelect: open },
        {
          id: "delete",
          label: "Delete",
          danger: true,
          icon: <PixelIcon name="trash" size={ACTION_ICON} />,
          onSelect: () => onDelete({ id: memory.id, title: name }),
        },
      ];
      return mobile ? (
        // M-Memories.dc.html list card: title on top, chip, age and importance bar on a second line.
        <RowMenu className="w-full items-center" label={`Actions for ${name}`} items={items}>
          <button
            type="button"
            aria-current={selected ? "true" : undefined}
            onClick={open}
            className={cn("flex w-full min-w-ay-0 flex-col gap-ay-6 rounded-ay-12 text-left", FOCUS_RING)}
          >
            <span className="break-words text-ay-base font-medium text-ay-t">{name}</span>
            <span className="flex items-center gap-ay-8 text-ay-xs text-ay-m">
              {chip}
              <span>·</span>
              <span>{age(memory.updatedAt)}</span>
              <span className="flex-1" />
              <ImportanceBar importance={memory.importance} />
            </span>
          </button>
        </RowMenu>
      ) : (
        <RowMenu className="w-full items-center" label={`Actions for ${name}`} items={items}>
          <button
            type="button"
            aria-current={selected ? "true" : undefined}
            onClick={open}
            className={cn("flex w-full min-w-ay-0 items-center gap-ay-10 rounded-ay-8 px-ay-12 py-ay-8 text-left", FOCUS_RING, selected && "bg-ay-as")}
          >
            {dot}
            <span className="min-w-ay-0 flex-1 truncate text-ay-md font-medium text-ay-t">{name}</span>
            {tags.map((tag) => (
              <Pill key={tag} size="sm">{`#${tag}`}</Pill>
            ))}
            {chip}
            <ImportanceBar importance={memory.importance} />
            <span className="w-ay-40 shrink-0 font-mono text-ay-xs text-ay-m">×{memory.accessCount}</span>
            <span className="w-ay-40 shrink-0 text-right font-mono text-ay-xs text-ay-m">{age(memory.updatedAt)}</span>
          </button>
        </RowMenu>
      );
    };

    body = mobile ? (
      <ul aria-label="Memories" className="m-ay-0 flex min-h-0 flex-1 list-none flex-col gap-ay-8 overflow-y-auto p-ay-0 pb-ay-dock-clear">
        {rows.map((memory) => (
          <li key={memory.id} data-variant="card" className="rounded-ay-12 border border-ay-b bg-ay-p px-ay-14 py-ay-12">
            {renderMemory(memory)}
          </li>
        ))}
      </ul>
    ) : (
      <List
        rows={rows}
        rowHeight={52}
        getRowKey={(memory) => memory.id}
        className="min-h-0 flex-1 rounded-ay-12 border border-ay-b bg-ay-p"
        renderRow={renderMemory}
      />
    );
  }

  return (
    <section aria-label="Memories list" className={cn("flex min-h-0 flex-1 flex-col", mobile ? "gap-ay-12 px-ay-16 pt-ay-12" : "gap-ay-12 px-ay-40 pt-ay-16 pb-ay-24")}>
      <div className={cn("flex gap-ay-10", mobile ? "flex-col" : "flex-wrap items-start")}>
        <FilterBar
          filters={FILTERS}
          value={barValue}
          onChange={onBar}
          searchLabel="Search memories"
          searchPlaceholder="search in memories..."
          resultsLabel={`Show ${rows.length} ${rows.length === 1 ? "memory" : "memories"}`}
        />
      </div>
      <div className="flex items-center gap-ay-8">
        <span className="font-mono text-ay-xs text-ay-m">sort</span>
        <Tabs value={filters.sort} onValueChange={(sort) => isSort(sort) && setFilters((current) => ({ ...current, sort }))}>
          <TabsList variant="pill" aria-label="Sort">
            {SORTS.map((sort) => (
              <TabsTrigger key={sort.value} value={sort.value}>
                {sort.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <span className="flex-1" />
        {isLoading || failed ? null : (
          <span aria-label={`${rows.length} ${rows.length === 1 ? "memory" : "memories"}`} className="font-mono text-ay-sm text-ay-m">
            {rows.length}
          </span>
        )}
      </div>
      {body}
    </section>
  );
}
