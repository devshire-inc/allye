import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, type ComponentType, type ReactNode, type RefCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { useCan } from "@v2/access";
import { Button, DotGrid, EmptyState, toUserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { useMediaQuery } from "@/hooks/use-media-query";
import { MEMORY_READER_MAX_OFFSET, useMemoriesReader } from "@/hooks/use-memories";
import { useMemoryStats } from "@/hooks/use-memory-stats";
import { queryKeys } from "@/lib/query-keys";
import type { TMemoryReaderParams } from "@/types/memory.types";

import { MemoriesTopBar } from "./MemoriesTopBar";
import { useDiscardGuard } from "./use-discard-guard";
import {
  activeFilterCount,
  MEMORIES_PATH,
  parseMemoriesSearch,
  parseUuid,
  serializeMemoriesState,
  toReaderParams,
  type MemoriesUrlState,
} from "./memories-url";

// Memories reader layout (ALY-127.3; AC-01..AC-03, AC-18, BR-01, BR-02, BR-07, D-15, D-23). Master-detail over
// the URL: >= md shows the top bar, a list column and the reader; below md the list OR the memory page.
//
// SLOT CONTRACT (later tasks plug in without touching this file's logic). Slots are COMPONENT TYPES rendered as
// elements (`<ListPane {...ctx} />`), never called as functions, so hooks inside a pane are safe across the
// desktop/mobile/create branches. Define them at module level (a new component type per render remounts).
// A slot returns elements only and owns no routing.
//  - `ListPane`   list column / mobile list page (MemoryListPane, 127.4). ctx.list is the shared infinite query
//                 (same key the pane would build, so no second request). SCROLL OWNER: the pane owns its scroll
//                 container on desktop and on mobile; the wrapper only gives it a flex column with min-h-0.
//  - `ReaderPane` the memory or the create form (MemoryReader, 127.6/127.7). Rendered with `memoryId` and/or
//                 `creating`. `inList === false` means the list is fully loaded, a search or filter is active
//                 and it excludes the memory (the reader column shows the hint). An unfiltered memory missing
//                 from the list is NOT hinted: the pane shows its own not-found. The reader column scrolls.
//  - `Filters`    the filters button/popover (MemoryFilters, 127.5); the top bar overlays the count badge.
// Selection is the URL: desktop replaces history, mobile pushes (with `state.fromList`) so Back returns to the
// list; Back never leaves the app because it only uses history when the reader itself pushed the entry.
// LENS (ALY-128.2; AC-01, AC-07, BR-01..BR-04, D-15, D-32, D-35, D-38): the reader owns it. On desktop with a
// memory selected, ctx.onLens toggles the panel (ctx.lensOpen, the button's pressed state). Opening pushes `lens=1`
// with `state.lensFrom` (the memory it opened on); a selection while it is open (node, NEIGHBOURS row, list row)
// replaces `memory` and keeps that flag. Closing (close control, Esc, the pressed button) goes back only when the
// lens was opened by that push AND the memory is still the one it opened on; after another memory was selected it
// replaces `lens` away and keeps that selection (BR-02 refines D-38: Back would revert it). Focus then returns to
// the pane's lens button (ctx.lensButtonRef) if it is mounted; a pending focus never waits for a later mount.
// Clearing the selection (delete, "not available" link) also drops `lens`, so the autoselect does not reopen it.
// Below md there is no lens and `lens=1` is ignored. MemoryLens is React.lazy (own chunk, NFR-01).
// FULL GRAPH (ALY-128.3; AC-09, BR-05, D-36): ctx.onOpenFullGraph (the pane's More menu) and the lens's
// "open full graph" push `/memories/graph?root=<memory>` through the draft guard; the graph links back.

export type MemoriesListQuery = ReturnType<typeof useMemoriesReader>;

export interface MemoriesPaneBase {
  state: MemoriesUrlState;
  /** Below md. */
  mobile: boolean;
  /** Patch the URL state; `replace` defaults to true (filters and search do not add history). */
  setState: (patch: Partial<MemoriesUrlState>, options?: { replace?: boolean }) => void;
}

export interface ListPaneContext extends MemoriesPaneBase {
  params: TMemoryReaderParams;
  list: MemoriesListQuery;
  selectedId?: string;
  /** Opens a memory: replaces history on desktop, pushes on mobile. */
  onSelect: (id: string) => void;
  /** Removes the search and every filter (keeps sort and selection). */
  clearFilters: () => void;
  /** Opens the create form (null when the user cannot create). */
  onNew: (() => void) | null;
}

export interface ReaderPaneContext extends MemoriesPaneBase {
  memoryId?: string;
  /** `?new=1` with memories.create. */
  creating: boolean;
  /** False when the list is fully loaded and does not hold the selected memory (filtered out). */
  inList: boolean;
  onSelect: (id: string) => void;
  /** The listed row after the selected memory (before it when last); undefined when none (ALY-127.7: after a delete). */
  neighbourId?: string;
  /** Leaves create mode, or on mobile returns to the list. */
  onClose: () => void;
  /** Opens or closes the lens; present only on desktop with a memory selected (BR-04). */
  onLens?: () => void;
  /** The lens panel is open (the lens button shows pressed). */
  lensOpen?: boolean;
  /** Ref of the pane's lens button: focus returns to it when the lens closes (AC-07). */
  lensButtonRef?: RefCallback<HTMLButtonElement>;
  /** Opens the full-library graph focused on the memory (the More menu's "Open full graph", BR-05). */
  onOpenFullGraph?: () => void;
  /** The pane reports whether its edit or create draft has text to lose (ALY-127.8 leave guard). */
  onDirtyChange?: (dirty: boolean) => void;
  /** Changes when the user discarded the draft through the guard: the pane drops its draft state. */
  discardEpoch?: number;
}

export interface FiltersSlotContext extends MemoriesPaneBase {
  count: number;
  clearFilters: () => void;
}

export interface MemoriesReaderProps {
  ListPane?: ComponentType<ListPaneContext>;
  ReaderPane?: ComponentType<ReaderPaneContext>;
  Filters?: ComponentType<FiltersSlotContext>;
}

const ICON = 12 as const;

// The lens panel and its graph adapter load on their own chunk, only when the lens opens (NFR-01, D-35).
const MemoryLens = lazy(() => import("./MemoryLens").then((module) => ({ default: module.MemoryLens })));

/** Marks a history entry the reader pushed (from the list, or to open the lens), so closing may use history. */
interface ReaderLocationState {
  fromList?: boolean;
  /** The memory the lens was opened on by a push (D-38). */
  lensFrom?: string;
}
const FROM_LIST: ReaderLocationState = { fromList: true };

/** The full-library graph, focused on `memory` through its `?root=` deep link (M25) when it is a memory id. */
function fullGraphHref(memory: string | undefined): string {
  const root = parseUuid(memory);
  return root ? `${MEMORIES_PATH}/graph?${new URLSearchParams({ root }).toString()}` : `${MEMORIES_PATH}/graph`;
}

export function MemoriesReader({ ListPane, ReaderPane, Filters }: MemoriesReaderProps) {
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const mobile = !desktop;
  const canCreate = useCan("memories.create");
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const stats = useMemoryStats();
  const queryClient = useQueryClient();
  // AC-17/D-30: TanStack Query 5 refetches on visibilitychange only; a window focus refetches the STALE reader
  // list too (respects its 30 s stale time; the detail query is never touched, so no extra access-count bump).
  useEffect(() => {
    const onFocus = () => {
      void queryClient.refetchQueries({
        queryKey: queryKeys.memories.readerAll(),
        type: "active",
        // The observer's own staleTime (30 s): `query.isStale()` is only recomputed by a timer, so ask by age.
        predicate: (query) => {
          const staleTime = query.observers[0]?.options.staleTime;
          return query.isStaleByTime(typeof staleTime === "number" ? staleTime : 0);
        },
      });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [queryClient]);
  // Draft guard (ALY-127.8): state above the URL-driven reader; every in-reader navigation asks through it.
  const { setDirty, guard, discardEpoch } = useDiscardGuard();

  const state = useMemo(() => parseMemoriesSearch(searchParams), [searchParams]);
  const params = useMemo(() => toReaderParams(state), [state]);
  const list = useMemoriesReader(params);
  const creating = state.creating && canCreate;
  const filterCount = activeFilterCount(state);

  const locationState = location.state as ReaderLocationState | null;
  const pushedFromList = locationState?.fromList === true;
  const lensFrom = typeof locationState?.lensFrom === "string" ? locationState.lensFrom : undefined;

  // Replace keeps the lens push flag while the lens stays open (D-38); a push records who pushed.
  const write = useCallback(
    (patch: Partial<MemoriesUrlState>, replace: boolean, pushState: ReaderLocationState = FROM_LIST) => {
      const keepLens = lensFrom !== undefined && patch.lens !== false;
      setSearchParams(
        (prev) => {
          const merged = { ...parseMemoriesSearch(prev), ...patch };
          // A user who cannot create never keeps `new=1` in the URL.
          return serializeMemoriesState({ ...merged, creating: canCreate && merged.creating }, prev);
        },
        replace ? { replace: true, state: keepLens ? { lensFrom } : undefined } : { state: pushState },
      );
    },
    [setSearchParams, canCreate, lensFrom],
  );
  const setState = useCallback<MemoriesPaneBase["setState"]>(
    (patch, options) => write(patch, options?.replace ?? true),
    [write],
  );
  const onSelect = useCallback(
    (id: string) => guard(() => write({ memory: id, creating: false }, desktop)),
    [guard, write, desktop],
  );
  const clearFilters = useCallback(
    () => setState({ q: undefined, sectors: [], tags: [], imp: undefined, scope: undefined }),
    [setState],
  );
  const onNew = useMemo(
    () => (canCreate ? () => guard(() => write({ creating: true }, false)) : null),
    [canCreate, guard, write],
  );

  const rows = list.data?.rows;
  // Desktop autoselect: the first listed memory replaces the history entry (never on mobile, never while creating).
  const firstId = rows?.[0]?.id;
  useEffect(() => {
    if (mobile || creating || state.memory || !list.isSuccess || !firstId) return;
    setState({ memory: firstId }, { replace: true });
  }, [mobile, creating, state.memory, list.isSuccess, firstId, setState]);

  const base: MemoriesPaneBase = { state, mobile, setState };
  const listCtx: ListPaneContext = {
    ...base, params, list, selectedId: state.memory, onSelect, clearFilters, onNew,
  };
  // The hint needs a fully loaded list, an active search or filter and a memory that is not in it.
  const loaded = list.data?.pages.reduce((n, page) => n + page.rows.length, 0) ?? 0;
  const total = list.data?.total;
  const complete =
    list.isSuccess &&
    !list.hasNextPage &&
    !list.isFetching &&
    loaded < MEMORY_READER_MAX_OFFSET &&
    (total === undefined || loaded >= total);
  const excluded =
    complete && Boolean(state.q || filterCount > 0) && !!state.memory && !(rows ?? []).some((r) => r.id === state.memory);
  const inList = !excluded;
  const closeNow = useCallback(() => {
    if (desktop) {
      // Replace: closing creates no history entry. With a memory open it clears the selection (the
      // reader's "not available" link back); the desktop autoselect then picks the first listed memory.
      if (creating) write({ creating: false }, true);
      // The lens goes with the selection: the autoselect must not reopen it on another memory.
      else if (state.memory) write({ memory: undefined, lens: false }, true);
      return;
    }
    if (pushedFromList) navigate(-1);
    else write(creating ? { creating: false } : { memory: undefined }, true);
  }, [desktop, creating, pushedFromList, navigate, write, state.memory]);
  const onClose = useCallback(() => guard(closeNow), [guard, closeNow]);
  const selectedAt = state.memory ? (rows ?? []).findIndex((r) => r.id === state.memory) : -1;
  const neighbourId = selectedAt >= 0 ? (rows?.[selectedAt + 1] ?? rows?.[selectedAt - 1])?.id : undefined;

  // Lens (ALY-128.2): desktop only, centred on the selected memory.
  const emptyLibrary = list.isSuccess && (rows?.length ?? 0) === 0 && !state.q && filterCount === 0 && !creating;
  const lensOpen = desktop && state.lens && state.memory !== undefined && !emptyLibrary;
  const lensButton = useRef<HTMLButtonElement | null>(null);
  /** Set by a close: once the lens is gone, focus returns to the lens button if it is mounted (AC-07). */
  const refocusLens = useRef(false);
  const lensButtonRef = useCallback<RefCallback<HTMLButtonElement>>((element) => {
    lensButton.current = element;
  }, []);
  useEffect(() => {
    if (lensOpen || !refocusLens.current) return;
    // Applied now or dropped: a button that mounts later never takes the focus.
    refocusLens.current = false;
    if (lensButton.current?.isConnected) lensButton.current.focus();
  }, [lensOpen]);
  const closeLens = useCallback(() => {
    refocusLens.current = true;
    // Back only undoes the push while the lens still shows the memory it opened on (BR-02, D-38).
    if (lensFrom !== undefined && lensFrom === state.memory) navigate(-1);
    else write({ lens: false }, true);
  }, [lensFrom, state.memory, navigate, write]);
  const toggleLens = useCallback(() => {
    if (lensOpen) {
      closeLens();
      return;
    }
    refocusLens.current = false;
    write({ lens: true }, false, { lensFrom: state.memory });
  }, [lensOpen, closeLens, write, state.memory]);
  // A push: Back returns to the reader (and its lens, when it was open).
  const openFullGraph = useCallback(
    () => guard(() => navigate(fullGraphHref(state.memory))),
    [guard, navigate, state.memory],
  );

  const readerCtx: ReaderPaneContext = {
    ...base,
    memoryId: state.memory,
    creating,
    inList,
    onSelect,
    neighbourId,
    onClose,
    onLens: desktop && state.memory ? toggleLens : undefined,
    lensOpen,
    lensButtonRef,
    onOpenFullGraph: state.memory ? openFullGraph : undefined,
    onDirtyChange: setDirty,
    discardEpoch,
  };

  const statsError = stats.isError
    ? { message: toUserError(stats.error).title, onRetry: () => void stats.refetch() }
    : undefined;
  const showMemoryPage = mobile && (creating || state.memory !== undefined);

  const topBar = (
    <MemoriesTopBar
      compact={mobile}
      total={list.data?.total}
      query={state.q}
      onQueryChange={(q) => setState({ q })}
      filterCount={filterCount}
      filters={Filters ? <Filters {...base} count={filterCount} clearFilters={clearFilters} /> : undefined}
      onNew={onNew ?? undefined}
      statsError={statsError}
    />
  );

  let body: ReactNode;
  if (emptyLibrary) {
    body = (
      <div className="relative flex min-h-ay-0 flex-1 items-center justify-center p-ay-24">
        <DotGrid className="-z-10" />
        <EmptyState
          title="No memories yet"
          description="Memories Allye saves from your sessions and notes show up here."
          action={
            onNew ? (
              <Button className="font-mono font-bold" onClick={onNew}>
                new memory
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  } else if (mobile) {
    body = showMemoryPage ? (
      <div className="flex min-h-ay-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center px-ay-14 pt-ay-16">
          <Button
            variant="ghost"
            aria-label="Back to memories"
            className="font-mono text-ay-sm"
            leadingIcon={<PixelIcon name="arrowleft" size={ICON} />}
            onClick={onClose}
          >
            memories
          </Button>
        </div>
        <div className="min-h-ay-0 flex-1 overflow-y-auto">{ReaderPane ? <ReaderPane {...readerCtx} /> : null}</div>
      </div>
    ) : (
      <div className="flex min-h-ay-0 flex-1 flex-col">{ListPane ? <ListPane {...listCtx} /> : null}</div>
    );
  } else {
    body = (
      <div className="flex min-h-ay-0 flex-1">
        <aside
          aria-label="Memories list"
          className="flex min-h-ay-0 w-ay-reader-list shrink-0 flex-col border-r border-ay-b bg-ay-p"
        >
          {ListPane ? <ListPane {...listCtx} /> : null}
        </aside>
        <section aria-label="Memory" className="relative flex min-h-ay-0 min-w-ay-0 flex-1 flex-col overflow-y-auto">
          {!creating && state.memory && !inList ? (
            <p role="status" className="m-ay-0 shrink-0 border-b border-ay-b px-ay-28 py-ay-8 font-mono text-ay-xs text-ay-m">
              This memory is not in this list. Your filters exclude it.
            </p>
          ) : null}
          {creating || state.memory ? (
            ReaderPane ? <ReaderPane {...readerCtx} /> : null
          ) : (
            <div className="flex flex-1 items-center justify-center p-ay-24">
              <EmptyState title="Select a memory" description="Pick one from the list to read it here." />
            </div>
          )}
        </section>
        {lensOpen && state.memory ? (
          <Suspense
            fallback={
              <div
                role="status"
                aria-label="Loading lens"
                className="w-ay-reader-lens shrink-0 border-l border-ay-b2 bg-ay-p"
              />
            }
          >
            <MemoryLens
              memoryId={state.memory}
              depth={state.depth}
              onSelect={onSelect}
              onClose={closeLens}
              onOpenFullGraph={openFullGraph}
            />
          </Suspense>
        ) : null}
      </div>
    );
  }

  return (
    <section
      aria-label="Memories"
      data-layout={mobile ? "mobile" : "desktop"}
      className={cn("relative isolate flex h-full min-h-ay-0 flex-col")}
    >
      {showMemoryPage ? null : topBar}
      {body}
    </section>
  );
}
