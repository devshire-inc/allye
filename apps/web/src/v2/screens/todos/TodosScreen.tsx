import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";

import { DotGrid, Tabs, TabsList, TabsTrigger } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";

import {
  todoCacheKeys,
  useTodoCounts,
  useTodoUserId,
  type TodoStatusFilters,
  type TodoViewFilters,
} from "./data/use-todo-queries";
import { BUCKET_LABEL, TODO_BUCKETS } from "./model/constants";
import { TodoActionsProvider } from "./TodoActions";
import { ShortcutsHelp } from "./ShortcutsHelp";
import { renderTodoDetail, renderTodosRail } from "./todo-slots";
import { QuickAdd } from "./quick-add/QuickAdd";
import { TodoComposer } from "./quick-add/TodoComposer";
import { TodosFilters } from "./TodosFilters";
import { TodosHeader } from "./TodosHeader";
import { TodosMobileAdd, TodosMobileFilters, TodosMobileHeader, TodosMobilePills } from "./TodosMobile";
import { hasActiveFilters, NO_FILTERS, type QuickAddDraft, type QuickAddPrefill, type TodosFilterState, type TodosViewContext, type TodoViewId } from "./todos-types";
import { ShortcutsHelpContext, useTodoShortcuts } from "./use-todo-shortcuts";
import { useTodosPrefs } from "./use-todos-prefs";
import { LogbookView } from "./views/LogbookView";
import { TodoBoard } from "./views/TodoBoard";
import { SomedayView } from "./views/SomedayView";
import { TodayView } from "./views/TodayView";
import { UpcomingView } from "./views/UpcomingView";

const DEFAULT_VIEW: TodoViewId = "today";
const PARAM_VIEW = "view";
const PARAM_TODO = "todo";

function parseView(raw: string | null): TodoViewId {
  return (TODO_BUCKETS as readonly string[]).includes(raw ?? "") ? (raw as TodoViewId) : DEFAULT_VIEW;
}

/** A view component receives the screen context and renders one bucket. */
export type TodosViewComponent = (props: { ctx: TodosViewContext }) => ReactNode;

/**
 * Slot API (ALY-149.2). Later slices plug in here and never restructure the screen:
 * - `hero`    quick-add hero, rendered under the header; defaults to QuickAdd (ALY-149.7)
 * - `filters` priority chips, search, category, sort, density, rendered beside the view tabs (ALY-149.3)
 * - `rail`    desktop right rail, beside the content; defaults to TodosRail (ALY-149.13)
 * - `detail`  detail host (panel / sheet, `?todo=`), rendered last; defaults to TodoDetailHost (ALY-149.10)
 * - `views`   replaces the component of a view (ALY-149.4 to 149.6); `board` replaces the Board (ALY-149.12)
 * Every slot function receives the same `TodosViewContext`.
 */
export interface TodosSlots {
  hero?: (ctx: TodosViewContext) => ReactNode;
  filters?: (ctx: TodosViewContext) => ReactNode;
  rail?: (ctx: TodosViewContext) => ReactNode;
  detail?: (ctx: TodosViewContext) => ReactNode;
  views?: Partial<Record<TodoViewId, TodosViewComponent>>;
  board?: TodosViewComponent;
}

/** Default `hero` slot (ALY-149.7): a plain function returning an element, hooks live in QuickAdd. */
function renderQuickAdd(ctx: TodosViewContext): ReactNode {
  return <QuickAdd ctx={ctx} />;
}

/** Default `filters` slot (ALY-149.3): a plain function returning an element, hooks live in TodosFilters. */
function renderTodosFilters(ctx: TodosViewContext): ReactNode {
  return <TodosFilters ctx={ctx} />;
}

const DEFAULT_VIEWS: Record<TodoViewId, TodosViewComponent> = {
  today: TodayView,
  upcoming: UpcomingView,
  someday: SomedayView,
  logbook: LogbookView,
};

/**
 * The list/panel region (ALY-150.4, D-04): the only element the Todos keyboard shortcuts listen on. A child of
 * TodoActionsProvider (the shortcuts reuse its actions), so it is a component of its own.
 */
function TodosRegion({
  ctx,
  rootRef,
  onHelp,
  children,
}: {
  ctx: TodosViewContext;
  rootRef: RefObject<HTMLElement | null>;
  onHelp: () => void;
  children: ReactNode;
}) {
  const regionRef = useRef<HTMLDivElement>(null);
  const { onKeyDown } = useTodoShortcuts({ ctx, rootRef, regionRef, onHelp });
  return (
    <div ref={regionRef} data-todos-region="" onKeyDown={onKeyDown} className="flex items-start gap-ay-16">
      {children}
    </div>
  );
}

export interface TodosScreenProps {
  slots?: TodosSlots;
}

/**
 * Todos screen shell (ALY-149.2, AC-01, AC-17, BR-01, BR-02, D-01). The only mounter of `useTodoCounts`.
 * State: `?view=today|upcoming|someday|logbook` (default and invalid -> today), `?todo=<id>` (reserved for the
 * detail host, kept when switching views), preferences in localStorage (`allye:todos:*`). The owner's todos only:
 * the screen sends no user or team argument and has no share or assign control.
 */
export function TodosScreen({ slots }: TodosScreenProps = {}) {
  const mobile = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const openHelp = useCallback(() => setHelpOpen(true), []);
  const queryClient = useQueryClient();
  const userId = useTodoUserId();
  const prefs = useTodosPrefs();
  const [params, setParams] = useSearchParams();
  const [filters, setFilters] = useState<TodosFilterState>(NO_FILTERS);
  const [refreshing, setRefreshing] = useState(false);
  // Date requested by the Upcoming "+" (ISO + nonce); the quick-add hero (ALY-149.7) consumes it.
  const [quickAddPrefill, setQuickAddPrefill] = useState<QuickAddPrefill | null>(null);
  const requestNewTodo = useCallback(
    (date: string) => setQuickAddPrefill((prev) => ({ date, nonce: (prev?.nonce ?? 0) + 1 })),
    [],
  );
  const consumeQuickAddPrefill = useCallback(() => setQuickAddPrefill(null), []);
  // New todo composer (ALY-149.8): opened with a snapshot of the hero's draft; a created todo empties the hero.
  const quickAddDraft = useRef<QuickAddDraft>({ text: "", date: null });
  const [quickAddClearNonce, setQuickAddClearNonce] = useState(0);
  const [composerSeed, setComposerSeed] = useState<QuickAddDraft | null>(null);
  const openComposer = useCallback(() => setComposerSeed({ ...quickAddDraft.current }), []);
  const closeComposer = useCallback(() => setComposerSeed(null), []);
  const composerCreated = useCallback(() => {
    quickAddDraft.current = { text: "", date: null };
    setQuickAddClearNonce((n) => n + 1);
  }, []);

  // Live toggle (T2): off stops the 60 s polling and the wake refetch; the first fetch and Refresh still run.
  const counts = useTodoCounts({ live: prefs.live });
  const { refetch: refetchCounts } = counts;

  const view = parseView(params.get(PARAM_VIEW));
  const openTodoId = params.get(PARAM_TODO) || null;

  const setView = useCallback(
    (next: TodoViewId) => {
      // A pending "+" date does not survive a view change.
      setQuickAddPrefill(null);
      setParams((prev) => {
        const out = new URLSearchParams(prev);
        out.set(PARAM_VIEW, next);
        return out;
      });
    },
    [setParams],
  );
  const setOpenTodoId = useCallback(
    (id: string | null) =>
      setParams((prev) => {
        const out = new URLSearchParams(prev);
        if (id) out.set(PARAM_TODO, id);
        else out.delete(PARAM_TODO);
        return out;
      }),
    [setParams],
  );
  const clearFilters = useCallback(() => setFilters(NO_FILTERS), []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const tasks: Promise<unknown>[] = [refetchCounts()];
      if (userId !== null) {
        tasks.push(queryClient.invalidateQueries({ queryKey: todoCacheKeys.viewsPrefix(userId) }));
        tasks.push(queryClient.invalidateQueries({ queryKey: todoCacheKeys.statusPrefix(userId) }));
      }
      await Promise.allSettled(tasks);
    } finally {
      setRefreshing(false);
    }
  }, [queryClient, refetchCounts, userId]);

  const { sort } = prefs;
  const viewFilters = useMemo<TodoViewFilters>(
    () => ({
      ...(filters.search.trim() ? { q: filters.search.trim() } : {}),
      ...(filters.priority ? { priority: filters.priority } : {}),
      ...(filters.category ? { category: filters.category } : {}),
      // Manual is the API default; the Logbook is ordered by closed time only.
      ...(view !== "logbook" && sort !== "manual" ? { sort } : {}),
    }),
    [filters, sort, view],
  );
  const statusFilters = useMemo<TodoStatusFilters>(
    () => ({
      ...(filters.search.trim() ? { search: filters.search.trim() } : {}),
      ...(filters.priority ? { priority: filters.priority } : {}),
      ...(filters.category ? { category: filters.category } : {}),
    }),
    [filters],
  );

  const ctx: TodosViewContext = {
    view,
    setView,
    layout: prefs.layout,
    density: prefs.density,
    setDensity: prefs.setDensity,
    sort: prefs.sort,
    setSort: prefs.setSort,
    filters,
    setFilters,
    filtersActive: hasActiveFilters(filters),
    clearFilters,
    viewFilters,
    statusFilters,
    openTodoId,
    setOpenTodoId,
    counts: counts.counts,
    requestNewTodo,
    quickAddPrefill,
    consumeQuickAddPrefill,
    quickAddDraft,
    quickAddClearNonce,
    openComposer,
  };

  const board = prefs.layout === "board";
  const ViewComponent = slots?.views?.[view] ?? DEFAULT_VIEWS[view];
  const BoardComponent = slots?.board ?? TodoBoard;
  const tabCounts: Record<TodoViewId, number | undefined> = {
    today: counts.counts?.today.total,
    upcoming: counts.counts?.upcoming,
    someday: counts.counts?.someday,
    logbook: counts.counts?.logbook,
  };

  const pickView = (next: TodoViewId) => {
    prefs.setLayout("list");
    setView(next);
  };

  return (
    <ShortcutsHelpContext.Provider value={openHelp}>
    <TodoActionsProvider ctx={ctx}>
    <div ref={rootRef} className="relative isolate flex min-h-full flex-col gap-ay-16 min-w-ay-0 max-w-full overflow-x-clip px-ay-16 pb-ay-dock-clear pt-ay-24 lg:px-ay-40 lg:pt-ay-32">
      {mobile ? null : <DotGrid page className="-z-10" />}
      {mobile ? (
        <TodosMobileHeader
          live={prefs.live}
          onLiveChange={prefs.setLive}
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          layout={prefs.layout}
          onLayoutChange={prefs.setLayout}
        />
      ) : (
        <TodosHeader
          live={prefs.live}
          onLiveChange={prefs.setLive}
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          layout={prefs.layout}
          onLayoutChange={prefs.setLayout}
          onNewTodo={openComposer}
        />
      )}
      {(slots?.hero ?? renderQuickAdd)(ctx)}
      {mobile ? (
        <div className="flex items-center gap-ay-8">
          {/* In the Board layout no pill is active; choosing one returns to the list layout. */}
          <TodosMobilePills ctx={ctx} board={board} tabCounts={tabCounts} onPick={pickView} />
          <TodosMobileFilters ctx={ctx} />
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-ay-8">
          {/* In the Board layout no tab is active; choosing one returns to the list layout. */}
          <Tabs value={board ? "" : view} onValueChange={(next) => pickView(parseView(next))}>
            <TabsList variant="pill" aria-label="Todo views">
              {TODO_BUCKETS.map((bucket) => (
                <TabsTrigger key={bucket} value={bucket}>
                  {BUCKET_LABEL[bucket]}
                  {tabCounts[bucket] !== undefined ? (
                    <span className="font-mono text-ay-xs">{tabCounts[bucket]}</span>
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {(slots?.filters ?? renderTodosFilters)(ctx)}
        </div>
      )}
      <TodosRegion ctx={ctx} rootRef={rootRef} onHelp={openHelp}>
        <section className="min-w-ay-0 flex-1" aria-label={board ? "Board" : BUCKET_LABEL[view]}>
          {board ? <BoardComponent ctx={ctx} /> : <ViewComponent ctx={ctx} />}
        </section>
        {(slots?.rail ?? renderTodosRail)(ctx)}
      </TodosRegion>
      {(slots?.detail ?? renderTodoDetail)(ctx)}
      {mobile ? <TodosMobileAdd onClick={openComposer} /> : null}
      <ShortcutsHelp open={helpOpen} onOpenChange={setHelpOpen} />
      {composerSeed ? <TodoComposer seed={composerSeed} onClose={closeComposer} onCreated={composerCreated} /> : null}
    </div>
    </TodoActionsProvider>
    </ShortcutsHelpContext.Provider>
  );
}

export default TodosScreen;
