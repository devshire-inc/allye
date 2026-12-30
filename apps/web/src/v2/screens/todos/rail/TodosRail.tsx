import type { ReactNode } from "react";

import { DueChip, PriorityMark } from "@v2/patterns";
import { Button, notifyError } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { useIsMobile } from "@/hooks/use-mobile";
import type { TodoItem } from "@/services/todo.service";

import { useLocalToday } from "../data/use-local-today";
import { useCompleteTodo } from "../data/use-todo-mutations";
import { useTodoView } from "../data/use-todo-queries";
import { scheduledDay } from "../model/classify";
import { isPriority } from "../model/constants";
import { dayLabel } from "../model/labels";
import type { TodosViewContext } from "../todos-types";
import { SHORTCUTS, useOpenShortcutsHelp } from "../use-todo-shortcuts";

// Desktop right rail (ALY-149.13, AC-01, BR-04): UP NEXT, TODAY progress and KEYS. Not rendered at all below the
// shell breakpoint (useIsMobile), so its queries never run on phones. The detail panel is a fixed drawer over the
// content (as the prototype), so an open detail simply covers the rail; nothing here resizes. Data comes from what
// the screen already has: the counts (ctx.counts, the screen's single counts query) and the Today view query,
// called with the screen's view filters, so it shares its key with TodayView (no second fetch, no polling). The rail never mounts the counts query.

const UP_NEXT_LIMIT = 3;
const PROGRESS_CELLS = 12;

const CARD = "flex flex-col gap-ay-12 rounded-ay-16 border p-ay-16";
const CAPTION = "font-mono text-ay-xs tracking-wider";

function isOpen(todo: TodoItem): boolean {
  return todo.status === "pending" || todo.status === "in_progress";
}

function UpNextCard({ ctx }: { ctx: TodosViewContext }) {
  const result = useTodoView("today", ctx.viewFilters);
  const { today } = useLocalToday();
  const complete = useCompleteTodo();
  const next = result.items.filter(isOpen).slice(0, UP_NEXT_LIMIT);
  const [first, ...rest] = next;

  let body: ReactNode;
  if (first) {
    const day = scheduledDay(first);
    const priority = isPriority(first.priority) ? first.priority : "medium";
    body = (
      <>
        <span className="text-ay-lg font-semibold text-ay-t [overflow-wrap:anywhere]">{first.title}</span>
        <span className="flex flex-wrap items-center gap-ay-6">
          <PriorityMark priority={priority} showLabel />
          {day ? <DueChip label={dayLabel(day, today)} overdue={day < today} today={day === today} /> : null}
        </span>
        <span className="flex gap-ay-8">
          <Button
            size="sm"
            className="flex-1 font-mono"
            aria-label={`Mark "${first.title}" as done`}
            onClick={() =>
              complete.mutate(first.id, { onError: (error) => notifyError(error, { operation: "todos.complete" }) })
            }
          >
            done ✓
          </Button>
          <Button size="sm" variant="secondary" aria-label={`Open ${first.title}`} onClick={() => ctx.setOpenTodoId(first.id)}>
            open
          </Button>
        </span>
        {rest.length > 0 ? (
          <ul aria-label="Then" className="flex flex-col gap-ay-4 border-t border-ay-b pt-ay-8">
            {rest.map((todo) => (
              <li key={todo.id}>
                <button
                  type="button"
                  aria-label={`Open ${todo.title}`}
                  onClick={() => ctx.setOpenTodoId(todo.id)}
                  className="w-full truncate rounded-ay-8 px-ay-4 py-ay-4 text-left text-ay-sm text-ay-t2 hover:bg-ay-r hover:text-ay-t"
                >
                  {todo.title}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </>
    );
  } else if (result.isLoading) {
    body = <span className="text-ay-sm text-ay-m">Loading…</span>;
  } else if (result.isError) {
    body = <span className="text-ay-sm text-ay-m">Up next is unavailable right now.</span>;
  } else {
    body = <span className="text-ay-sm text-ay-m">Nothing queued for today.</span>;
  }

  return (
    <section aria-label="Up next" className={cn(CARD, "border-ay-b2 bg-ay-as")}>
      <span className={cn(CAPTION, "text-ay-a")}>▸ UP NEXT</span>
      {body}
    </section>
  );
}

function TodayProgressCard({ ctx }: { ctx: TodosViewContext }) {
  const today = ctx.counts?.today;
  const closed = today?.closed_today ?? null;
  const known = today !== undefined && closed !== null;
  const total = known ? today.total + closed : 0;
  const cleared = known && today.total === 0 && closed > 0;
  const filled = total > 0 ? Math.round((closed! / total) * PROGRESS_CELLS) : 0;

  let hint = "Progress unavailable";
  if (known) {
    if (cleared) hint = "Day cleared. Nice.";
    else if (total === 0) hint = "Nothing planned today.";
    else hint = `${today.total} left${today.overdue > 0 ? ` · ${today.overdue} overdue carried over` : ""}`;
  }

  return (
    <section aria-label="Today progress" className={cn(CARD, "border-ay-b bg-ay-p")}>
      <span className={cn(CAPTION, "flex justify-between text-ay-m")}>
        <span>TODAY</span>
        <span className="text-ay-t">{known ? `${closed}/${total}` : "–"}</span>
      </span>
      {known ? (
        <div
          role="progressbar"
          aria-label="Todos done today"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={closed}
          aria-valuetext={`${closed} of ${total} done`}
          className="grid grid-cols-12 gap-ay-2"
        >
          {Array.from({ length: PROGRESS_CELLS }, (_, i) => (
            <span key={i} data-filled={i < filled ? "true" : "false"} className={cn("h-ay-12 rounded-ay-4", i < filled ? "bg-ay-g" : "bg-ay-b")} />
          ))}
        </div>
      ) : null}
      <span className="text-ay-sm text-ay-m">{hint}</span>
    </section>
  );
}

function KeysCard() {
  const openHelp = useOpenShortcutsHelp();
  return (
    <section aria-label="Keys" className={cn(CARD, "gap-ay-8 border-ay-b bg-ay-p")}>
      <span className={cn(CAPTION, "flex items-center justify-between text-ay-m")}>
        <span>KEYS</span>
        {openHelp ? (
          <Button size="sm" variant="ghost" aria-label="Show keyboard shortcuts" onClick={openHelp}>
            all <kbd className="font-mono text-ay-xs">?</kbd>
          </Button>
        ) : null}
      </span>
      <ul className="flex flex-col gap-ay-8">
        {SHORTCUTS.map((entry) => (
          <li key={entry.what} className="flex justify-between gap-ay-8 text-ay-sm text-ay-t2">
            <span>{entry.what}</span>
            <kbd className="rounded-ay-4 border border-ay-b2 px-ay-6 font-mono text-ay-xs text-ay-m">{entry.keys}</kbd>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Desktop-only: renders nothing below the shell breakpoint, so no query is mounted there. */
export function TodosRail({ ctx }: { ctx: TodosViewContext }) {
  const mobile = useIsMobile();
  if (mobile) return null;
  return (
    <aside aria-label="Focus" className="hidden w-ay-spec-card shrink-0 flex-col gap-ay-14 lg:flex">
      <UpNextCard ctx={ctx} />
      <TodayProgressCard ctx={ctx} />
      <KeysCard />
    </aside>
  );
}
