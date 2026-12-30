import { useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  IconButton,
  MonoTitle,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@v2/ui";

import { BUCKET_LABEL, TODO_BUCKETS } from "./model/constants";
import { TodosFilters } from "./TodosFilters";
import type { TodosViewContext, TodoViewId } from "./todos-types";
import { TODOS_LAYOUTS, type TodosLayout } from "./use-todos-prefs";

// Mobile chrome of the Todos screen (ALY-149.14, AC-18, AC-01). TodosScreen chooses it with the SHELL's
// useIsMobile (< 1024, where the shell shows its tab bar); the desktop chrome is untouched. Prototype
// M-Todos.dc.html: crumb + `todos_` title, a scrolling row of view pills, the sticky quick-add hero, a floating
// "+" that opens the composer. Filters live in a bottom Sheet (live apply).

const ICON_ACTION = 16;
const LAYOUT_LABEL: Record<TodosLayout, string> = { list: "List", board: "Board" };

export interface TodosMobileHeaderProps {
  live: boolean;
  onLiveChange: (live: boolean) => void;
  refreshing: boolean;
  onRefresh: () => void;
  layout: TodosLayout;
  onLayoutChange: (layout: TodosLayout) => void;
}

/** Large title with the live toggle and refresh beside it, then the List/Board switch (the Board switches columns itself). */
export function TodosMobileHeader({ live, onLiveChange, refreshing, onRefresh, layout, onLayoutChange }: TodosMobileHeaderProps) {
  return (
    <header className="flex flex-col gap-ay-12">
      <div className="flex items-end gap-ay-8">
        <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
          <span className="font-mono text-ay-md text-ay-a">$ me / todos</span>
          <MonoTitle size="5xl" cursor>
            todos
          </MonoTitle>
        </div>
        <Button variant="secondary" size="sm" aria-pressed={live} onClick={() => onLiveChange(!live)} className="font-mono">
          <span aria-hidden="true" className={`size-ay-8 rounded-ay-pill ${live ? "bg-ay-g" : "bg-ay-m"}`} />
          {live ? "live · 1m" : "paused"}
        </Button>
        <IconButton
          variant="secondary"
          size="sm"
          label="Refresh"
          aria-busy={refreshing}
          disabled={refreshing}
          onClick={onRefresh}
          icon={<PixelIcon name="refresh" size={ICON_ACTION} className={refreshing ? "motion-safe:animate-spin" : ""} />}
        />
      </div>
      <div role="group" aria-label="Layout" className="flex gap-ay-4 self-start rounded-ay-12 border border-ay-b bg-ay-p p-ay-4">
        {TODOS_LAYOUTS.map((value) => (
          <Button
            key={value}
            variant={layout === value ? "primary" : "ghost"}
            size="sm"
            aria-pressed={layout === value}
            onClick={() => onLayoutChange(value)}
          >
            {LAYOUT_LABEL[value]}
          </Button>
        ))}
      </div>
    </header>
  );
}

export interface TodosMobilePillsProps {
  ctx: TodosViewContext;
  board: boolean;
  tabCounts: Record<TodoViewId, number | undefined>;
  onPick: (view: TodoViewId) => void;
}

/** View pills (accessible tablist) that scroll sideways when they do not fit; the page itself never scrolls sideways. */
export function TodosMobilePills({ ctx, board, tabCounts, onPick }: TodosMobilePillsProps) {
  return (
    <Tabs value={board ? "" : ctx.view} onValueChange={(next) => onPick(next as TodoViewId)} className="min-w-ay-0 flex-1">
      <TabsList variant="pill" aria-label="Todo views" className="flex max-w-full overflow-x-auto">
        {TODO_BUCKETS.map((bucket) => (
          <TabsTrigger key={bucket} value={bucket} className="shrink-0 coarse:h-ay-52">
            {BUCKET_LABEL[bucket]}
            {tabCounts[bucket] !== undefined ? <span className="font-mono text-ay-xs">{tabCounts[bucket]}</span> : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/** Filters button and its bottom Sheet: the whole TodosFilters control re-hosted; changes apply live (250 ms search debounce kept). */
export function TodosMobileFilters({ ctx }: { ctx: TodosViewContext }) {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <Button variant={ctx.filtersActive ? "primary" : "secondary"} size="sm" className="shrink-0" onClick={() => setOpen(true)}>
        <PixelIcon name="filter" size={ICON_ACTION} />
        Filters
      </Button>
      <SheetContent aria-describedby="todos-filters-help" className="max-h-ay-dvh-safe overflow-y-auto md:max-h-dvh">
        <SheetHeader>
          <SheetTitle>Filters</SheetTitle>
        </SheetHeader>
        <SheetDescription id="todos-filters-help">Changes apply as you make them.</SheetDescription>
        <TodosFilters ctx={ctx} />
        <SheetFooter>
          {ctx.filtersActive ? (
            <Button variant="ghost" onClick={ctx.clearFilters}>
              Clear filters
            </Button>
          ) : null}
          <SheetClose asChild>
            <Button>Done</Button>
          </SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/** Floating "+ New todo" (prototype M-Todos): opens the composer, above the shell tab bar. */
export function TodosMobileAdd({ onClick }: { onClick: () => void }) {
  return (
    <Button size="lg" onClick={onClick} className="fixed bottom-ay-dock-clear right-ay-inset-right z-10 shadow-ay-sm">
      <PixelIcon name="plus" size={ICON_ACTION} />
      New todo
    </Button>
  );
}
