import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import type { TodoItem } from "@/services/todo.service";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { NO_FILTERS, type TodosViewContext } from "../todos-types";
import { TodayView } from "../views/TodayView";

const TODAY = "2026-10-18";

const hooks = vi.hoisted(() => ({
  view: vi.fn(),
  complete: vi.fn(),
  reopen: vi.fn(),
  notifyError: vi.fn(),
}));

vi.mock("../data/use-todo-queries", () => ({ useTodoView: hooks.view }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("../data/use-todo-mutations", () => ({
  useCompleteTodo: () => ({ mutate: hooks.complete }),
  useReopenTodo: () => ({ mutate: hooks.reopen }),
  useMoveTodo: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@v2/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/ui")>()),
  notifyError: hooks.notifyError,
}));

function todo(id: string, partial: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    user_id: "u1",
    title: `Todo ${id}`,
    content: "",
    status: "pending",
    priority: "medium",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: TODAY,
    closed_at: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...partial,
  };
}

function result(items: TodoItem[], partial: Partial<UseTodoViewResult> = {}): UseTodoViewResult {
  return {
    items,
    isLoading: false,
    isError: false,
    error: null,
    retry: vi.fn(),
    loadMore: vi.fn(),
    hasMore: false,
    isLoadingMore: false,
    isFetching: false,
    ...partial,
  };
}

function makeCtx(partial: Partial<TodosViewContext> = {}): TodosViewContext {
  return {
    view: "today",
    setView: vi.fn(),
    layout: "list",
    density: "normal",
    sort: "manual",
    setSort: vi.fn(),
    filters: NO_FILTERS,
    setFilters: vi.fn(),
    filtersActive: false,
    clearFilters: vi.fn(),
    viewFilters: {},
    statusFilters: {},
    openTodoId: null,
    setOpenTodoId: vi.fn(),
    setDensity: vi.fn(),
    ...partial,
  };
}

const MIXED = [
  todo("a", { title: "Pay invoice", scheduled_for: "2026-10-15", priority: "high" }),
  todo("b", { title: "Ship the TUI", status: "in_progress", scheduled_for: "2026-10-10" }),
  todo("c", { title: "Review PRs", priority: "low" }),
];

function renderToday(items: TodoItem[], ctx = makeCtx(), partial: Partial<UseTodoViewResult> = {}) {
  hooks.view.mockReturnValue(result(items, partial));
  const utils = render(<TodayView ctx={ctx} />);
  return {
    ...utils,
    update: (next: TodoItem[], nextPartial: Partial<UseTodoViewResult> = {}) => {
      hooks.view.mockReturnValue(result(next, nextPartial));
      utils.rerender(<TodayView ctx={ctx} />);
    },
  };
}

let restores: (() => void)[] = [];
beforeEach(() => {
  hooks.view.mockReset();
  const settle = (_id: string, options: { onSettled?: () => void }) => options.onSettled?.();
  hooks.complete.mockReset().mockImplementation(settle);
  hooks.reopen.mockReset().mockImplementation(settle);
  hooks.notifyError.mockReset();
});
afterEach(() => {
  for (const restore of restores.reverse()) restore();
  restores = [];
});
// A scroll leaves the virtualizer's 150 ms debounce pending; let it fire before the environment is torn down.
afterAll(async () => {
  await drainVirtualizer();
});

describe("TodayView groups", () => {
  it("renders OVERDUE, NOW and LATER TODAY in the prototype order with counts", () => {
    renderToday([...MIXED, todo("d", { title: "Another late one", scheduled_for: "2026-10-01" })]);
    const headings = screen.getAllByRole("heading", { level: 3 });
    expect(headings.map((h) => h.textContent)).toEqual(["OVERDUE", "NOW · IN PROGRESS", "LATER TODAY"]);
    expect(headings[0].nextElementSibling).toHaveTextContent("2");
    expect(headings[1].nextElementSibling).toHaveTextContent("1");
    expect(headings[2].nextElementSibling).toHaveTextContent("1");
    const titles = screen.getAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"));
    expect(titles).toEqual(["Open Pay invoice", "Open Another late one", "Open Ship the TUI", "Open Review PRs"]);
  });

  it("omits a group that has no rows", () => {
    renderToday([todo("c", { title: "Review PRs" })]);
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["LATER TODAY"]);
  });

  it("shows Day cleared. Nice. when nothing open is left, and not the plain empty copy", () => {
    renderToday([todo("x", { status: "completed", closed_at: "2026-10-18T09:00:00Z" })]);
    expect(screen.getByText("Day cleared. Nice.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing planned.")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 3 })).not.toBeInTheDocument();
  });

  it("keeps the plain empty state for no items", () => {
    renderToday([]);
    expect(screen.getByText("Nothing planned.")).toBeInTheDocument();
    expect(screen.queryByText("Day cleared. Nice.")).not.toBeInTheDocument();
  });
});

describe("persistent cleared state", () => {
  const counts = (closedToday: number | null) =>
    ({ today: { total: 0, overdue: 0, now: 0, later: 0, closed_today: closedToday }, upcoming: 0, someday: 0, logbook: 0, version: "v" }) as const;

  it("keeps Day cleared. Nice. for an empty Today when todos were closed today", () => {
    renderToday([], makeCtx({ counts: counts(3) }));
    expect(screen.getByText("Day cleared. Nice.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing planned.")).not.toBeInTheDocument();
  });

  it("shows the plain empty state when nothing was closed today, the counts are missing or a filter is active", () => {
    const { unmount } = renderToday([], makeCtx({ counts: counts(0) }));
    expect(screen.getByText("Nothing planned.")).toBeInTheDocument();
    unmount();
    const second = renderToday([], makeCtx({ counts: counts(null) }));
    expect(screen.getByText("Nothing planned.")).toBeInTheDocument();
    second.unmount();
    const third = renderToday([], makeCtx());
    expect(screen.getByText("Nothing planned.")).toBeInTheDocument();
    third.unmount();
    renderToday([], makeCtx({ counts: counts(3), filtersActive: true }));
    expect(screen.getByText("No todos match")).toBeInTheDocument();
  });
});

describe("TodoRow in Today", () => {
  it("colors the due chip red when overdue and labels it from the model", () => {
    renderToday(MIXED);
    const overdue = screen.getByText("Oct 15");
    expect(overdue).toHaveClass("bg-ay-rs", "text-ay-red");
    expect(within(screen.getByRole("button", { name: "Open Review PRs" })).getByText("Today")).toHaveClass("bg-ay-as");
  });

  it("shows the priority mark, the in-progress outline and the priority outline of the check", () => {
    renderToday(MIXED);
    expect(within(screen.getByRole("button", { name: "Open Pay invoice" })).getByText("High")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: 'Mark "Ship the TUI" as done' })).toHaveAttribute("data-tone", "in-progress");
    expect(screen.getByRole("checkbox", { name: 'Mark "Pay invoice" as done' })).toHaveAttribute("data-tone", "high");
  });

  it("shows the spec key only when the spec is ok and nothing when it is unavailable", () => {
    renderToday([
      todo("s1", {
        title: "Linked",
        spec: { state: "ok", id: "sp1", key: "ALY-57", title: "Secret spec title", status: "approved", project_key: "ALY" },
      }),
      todo("s2", { title: "Hidden", spec: { state: "unavailable" } }),
    ]);
    expect(within(screen.getByRole("button", { name: "Open Linked" })).getByText("⌁ ALY-57")).toBeInTheDocument();
    expect(screen.queryByText(/Secret spec title/)).not.toBeInTheDocument();
    const hidden = screen.getByRole("button", { name: "Open Hidden" });
    expect(hidden).not.toHaveTextContent("⌁");
    expect(screen.queryByText(/unavailable/i)).not.toBeInTheDocument();
  });

  it("shows the checklist ticks with n/m and the tags as text", () => {
    renderToday([todo("k", { title: "Desktop app", checklist_total: 4, checklist_done: 1, tags: ["desktop", "<b>x</b>"] })]);
    const open = screen.getByRole("button", { name: "Open Desktop app" });
    expect(within(open).getByLabelText("Checklist: 1 of 4 done")).toHaveTextContent("1/4");
    expect(within(open).getByText("#desktop")).toBeInTheDocument();
    expect(within(open).getByText("#<b>x</b>")).toBeInTheDocument();
    expect(open.querySelector("b")).toBeNull();
  });

  it("opens the todo from a click and from the keyboard", async () => {
    const ctx = makeCtx();
    renderToday([todo("o", { title: "Open me" })], ctx);
    await userEvent.click(screen.getByRole("button", { name: "Open Open me" }));
    expect(ctx.setOpenTodoId).toHaveBeenCalledWith("o");
    (ctx.setOpenTodoId as ReturnType<typeof vi.fn>).mockClear();
    screen.getByRole("button", { name: "Open Open me" }).focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(ctx.setOpenTodoId).toHaveBeenCalledTimes(2);
    expect(ctx.setOpenTodoId).toHaveBeenLastCalledWith("o");
  });
});

describe("completing from the list", () => {
  it("keeps the completed row struck through until the next refetch of the view", async () => {
    const items = [todo("a", { title: "First" }), todo("b", { title: "Second" })];
    const view = renderToday(items);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "First" as done' }));
    expect(hooks.complete).toHaveBeenCalledWith("a", expect.any(Object));

    // The optimistic update already removed it from the cached view.
    view.update([items[1]], { isFetching: true });
    const row = document.querySelector("[data-todo-id='a']");
    expect(row).toHaveAttribute("data-done", "true");
    expect(screen.getByText("First")).toHaveClass("line-through");
    expect(screen.getByRole("checkbox", { name: 'Mark "First" as not done' })).toBeChecked();
    expect(screen.getAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Open First",
      "Open Second",
    ]);

    // The refetch finished: the server's answer wins.
    view.update([items[1]], { isFetching: false });
    expect(screen.queryByText("First")).not.toBeInTheDocument();
  });

  it("shows Day cleared. Nice. under the struck rows when the last open todo is completed", async () => {
    const only = todo("a", { title: "Only" });
    const view = renderToday([only]);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as done' }));
    view.update([], { isFetching: true });
    expect(screen.getByText("Only")).toHaveClass("line-through");
    expect(screen.getByText("Day cleared. Nice.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing planned.")).not.toBeInTheDocument();
  });

  it("reopens a completed row from the check", async () => {
    const view = renderToday([todo("a", { title: "Only" })]);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as done' }));
    view.update([], { isFetching: true });
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as not done' }));
    expect(hooks.reopen).toHaveBeenCalledWith("a", expect.any(Object));
  });

  it("keeps the struck row when a fetch already in flight is cancelled by the toggle", async () => {
    hooks.complete.mockImplementation(() => undefined);
    const items = [todo("a", { title: "First" }), todo("b", { title: "Second" })];
    const view = renderToday(items, makeCtx(), { isFetching: true });
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "First" as done' }));
    view.update([items[1]], { isFetching: false });
    expect(screen.getByText("First")).toHaveClass("line-through");
  });

  it("keeps the struck row while the request is pending, then clears it after the refetch that follows", async () => {
    let settle: (() => void) | undefined;
    hooks.complete.mockImplementation((_id: string, options: { onSettled: () => void }) => {
      settle = options.onSettled;
    });
    const items = [todo("a", { title: "First" }), todo("b", { title: "Second" })];
    const view = renderToday(items);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "First" as done' }));
    view.update([items[1]], { isFetching: true });
    view.update([items[1]], { isFetching: false });
    expect(screen.getByText("First")).toHaveClass("line-through");
    act(() => settle?.());
    view.update([items[1]], { isFetching: true });
    view.update([items[1]], { isFetching: false });
    expect(screen.queryByText("First")).not.toBeInTheDocument();
  });

  it("follows a rapid complete, reopen, complete on the same row", async () => {
    const view = renderToday([todo("a", { title: "Only" })]);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as done' }));
    view.update([], { isFetching: true });
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as not done' }));
    expect(screen.getByRole("checkbox", { name: 'Mark "Only" as done' })).not.toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as done' }));
    expect(screen.getByRole("checkbox", { name: 'Mark "Only" as not done' })).toBeChecked();
    expect(hooks.complete).toHaveBeenCalledTimes(2);
    expect(hooks.reopen).toHaveBeenCalledTimes(1);
  });

  it("restores the kept snapshot when reopening fails", async () => {
    const boom = new Error("nope");
    const view = renderToday([todo("a", { title: "Only" })]);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as done' }));
    view.update([], { isFetching: true });
    hooks.reopen.mockImplementation((_id: string, options: { onError: (e: Error) => void }) => options.onError(boom));
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Only" as not done' }));
    expect(hooks.notifyError).toHaveBeenCalledWith(boom, { operation: "todos.reopen" });
    expect(screen.getByRole("checkbox", { name: 'Mark "Only" as not done' })).toBeChecked();
  });

  it("restores the row and reports the server message when completing fails", async () => {
    const boom = new Error("server said no");
    hooks.complete.mockImplementation((_id: string, options: { onError: (e: Error) => void }) => options.onError(boom));
    const view = renderToday([todo("a", { title: "First" })]);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "First" as done' }));
    expect(hooks.notifyError).toHaveBeenCalledWith(boom, { operation: "todos.complete" });
    view.update([todo("a", { title: "First" })]);
    expect(screen.getByRole("checkbox", { name: 'Mark "First" as done' })).not.toBeChecked();
  });

  it("does not leave a kept row behind after a failed completion", async () => {
    hooks.complete.mockImplementation((_id: string, options: { onError: (e: Error) => void }) => options.onError(new Error("x")));
    const view = renderToday([todo("a", { title: "First" }), todo("b", { title: "Second" })]);
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "First" as done' }));
    await act(async () => view.update([todo("b", { title: "Second" })]));
    expect(screen.queryByText("First")).not.toBeInTheDocument();
  });
});

describe("virtualization", () => {
  it("virtualizes a list of more than 100 rows and renders every row below that", () => {
    restores.push(installViewport({ height: 400 }));
    const many = Array.from({ length: 150 }, (_, i) => todo(`m${i}`, { title: `Row ${i}` }));
    const { unmount } = renderToday(many);
    const rendered = document.querySelectorAll("[data-todo-id]").length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(40);
    // 150 todos plus the LATER TODAY header.
    expect(screen.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "151");
    expect(document.querySelector("[data-todo-id]")).toHaveClass("h-ay-52");
    unmount();

    const few = Array.from({ length: 20 }, (_, i) => todo(`f${i}`, { title: `Row ${i}` }));
    renderToday(few);
    expect(document.querySelectorAll("[data-todo-id]")).toHaveLength(20);
  });
});
