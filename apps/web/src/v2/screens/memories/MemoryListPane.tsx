import { useEffect, useMemo, useRef, type ReactNode } from "react";

import { Button, EmptyState, ErrorState, List, Select, Skeleton, toUserError } from "@v2/ui";
import type { SelectOption } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import type { ListPaneContext } from "./MemoriesReader";
import { activeFilterCount, MEMORIES_SORTS, type MemoriesSort } from "./memories-url";
import { flattenMemories, type MemoryFlatRow } from "./memory-groups";
import { MemoryFilterTokens } from "./MemoryFilters";
import { MemoryRow } from "./MemoryRow";

// The list column / mobile list page (ALY-127.4; AC-05, AC-06, AC-07, AC-18, AC-27, BR-03, BR-08, D-21, D-22).
// It is the `ListPane` slot of MemoriesReader: a component type receiving ListPaneContext. It owns its scroll
// container (the v2/ui `List`), renders date groups with heading rows of the SAME fixed height as items,
// pages by a final sentinel row that fetches the next page when it mounts, and shows its own loading,
// failure and "No matches" states. The empty library card belongs to MemoriesReader.

const ROW_HEIGHT = 52 as const;
/**
 * DATA rows (items + headings, never the sentinel) above which the list virtualizes: scroll-driven paging on
 * desktop, AC-27 on mobile (149 means 150 or more loaded rows virtualize). The sentinel is added on top.
 */
const VIRTUALIZE_ABOVE_DESKTOP = 40;
const VIRTUALIZE_ABOVE_MOBILE = 149;
const SKELETON_ROWS = 8;

const SORT_LABELS: Record<MemoriesSort, string> = {
  updated: "recently updated",
  created: "recently created",
  importance: "importance",
};
// Exactly the three options of D-22.
const SORT_OPTIONS: readonly SelectOption[] = MEMORIES_SORTS.map((value) => ({ value, label: SORT_LABELS[value] }));
const isSort = (value: string): value is MemoriesSort => MEMORIES_SORTS.some((sort) => sort === value);

type ListRow = MemoryFlatRow;

interface SentinelProps {
  failed: boolean;
  fetching: boolean;
  message?: string;
  onLoad: () => void;
  onRetry: () => void;
}

/** Fetches the next page when it MOUNTS (the List only mounts it near the end); the key carries the loaded count. */
function SentinelRow({ failed, fetching, message, onLoad, onRetry }: SentinelProps) {
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    if (!failed) load.current();
  }, [failed]);
  if (failed) {
    // While the retry is in flight the row says so and Retry is disabled (no double fetch).
    return (
      <div role="alert" aria-busy={fetching} className="flex w-full items-center gap-ay-8 text-ay-xs text-ay-m">
        <span className="min-w-ay-0 flex-1 truncate">{fetching ? "Loading…" : (message ?? "Could not load more memories")}</span>
        <Button size="sm" variant="secondary" disabled={fetching} onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div role="status" className="w-full text-center font-mono text-ay-xs text-ay-m">
      {fetching ? "Loading more…" : ""}
    </div>
  );
}

function HeadingRow({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex w-full items-center justify-between font-mono text-ay-xs font-bold text-ay-m">
      <span>{`// ${label}`}</span>
      <span>{count}</span>
    </div>
  );
}

export interface MemoryListPaneProps extends ListPaneContext {
  /** Replaces the default active-filter token strip (ALY-127.5), which the pane builds from the URL state. */
  tokens?: ReactNode;
}

export function MemoryListPane({ list, state, mobile, selectedId, onSelect, setState, clearFilters, tokens }: MemoryListPaneProps) {
  const memories = list.data?.rows;
  const filtered = Boolean(state.q) || activeFilterCount(state) > 0;
  const loaded = memories?.length ?? 0;
  const total = list.data?.total;
  const pageFailed = list.isFetchNextPageError;
  const showSentinel = Boolean(list.hasNextPage) || pageFailed;

  const rows = useMemo<ListRow[]>(() => {
    const flat = flattenMemories(memories ?? [], state.sort, new Date());
    if (showSentinel) flat.push({ kind: "sentinel", key: `sentinel:${loaded}` });
    return flat;
  }, [memories, state.sort, showSentinel, loaded]);

  const { fetchNextPage, refetch } = list;
  const pageError = pageFailed ? list.error : null;
  const pageMessage = useMemo(() => (pageError ? toUserError(pageError).title : undefined), [pageError]);
  const header = (
    <div className="flex shrink-0 items-center justify-between gap-ay-8 px-ay-16 pt-ay-12">
      <span className="font-mono text-ay-xs text-ay-m">
        {list.isSuccess ? (total !== undefined ? `${loaded} of ${total}` : `${loaded}`) : ""}
      </span>
      <Select
        size="sm"
        aria-label="Sort memories"
        value={state.sort}
        options={SORT_OPTIONS}
        onValueChange={(value) => {
          if (isSort(value)) setState({ sort: value });
        }}
      />
    </div>
  );

  let body: ReactNode;
  if (list.isPending) {
    body = (
      <div role="status" aria-label="Loading memories" className="flex flex-col gap-ay-8 px-ay-16 pt-ay-12">
        <span className="sr-only">Loading memories</span>
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <Skeleton key={i} shape="block" />
        ))}
      </div>
    );
  } else if (list.isError && !memories) {
    body = (
      <div className="px-ay-16 pt-ay-12">
        <ErrorState error={list.error} onRetry={() => void refetch()} />
      </div>
    );
  } else if (loaded === 0) {
    body = (
      <div className="flex flex-1 items-center justify-center p-ay-16">
        {filtered ? (
          <EmptyState
            title="No matches"
            description="Nothing matches your search or filters."
            action={
              <Button variant="secondary" size="sm" onClick={clearFilters}>
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState title="No memories yet" description="Memories Allye saves show up here." />
        )}
      </div>
    );
  } else {
    body = (
      <List<ListRow>
        // A new sort remounts the List: scroll back to the top (paging resets with the query key).
        key={state.sort}
        aria-label="Memories"
        rows={rows}
        rowHeight={ROW_HEIGHT}
        virtualizeAbove={(mobile ? VIRTUALIZE_ABOVE_MOBILE : VIRTUALIZE_ABOVE_DESKTOP) + (showSentinel ? 1 : 0)}
        getRowKey={(row) => row.key}
        className="min-h-ay-0 flex-1"
        renderRow={(row) => {
          if (row.kind === "heading") return <HeadingRow label={row.label} count={row.count} />;
          if (row.kind === "sentinel") {
            return (
              <SentinelRow
                failed={pageFailed}
                fetching={list.isFetchingNextPage}
                message={pageMessage}
                onLoad={() => {
                  if (list.hasNextPage && !list.isFetchingNextPage) void fetchNextPage();
                }}
                onRetry={() => void fetchNextPage()}
              />
            );
          }
          return <MemoryRow memory={row.memory} selected={row.memory.id === selectedId} onSelect={onSelect} />;
        }}
      />
    );
  }

  return (
    <div className={cn("flex min-h-ay-0 flex-1 flex-col", mobile && "pb-ay-dock-clear")}>
      {header}
      {tokens ?? <MemoryFilterTokens state={state} setState={setState} clearFilters={clearFilters} />}
      {body}
    </div>
  );
}
