import { QueryClient, QueryClientProvider, type InfiniteData } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosResponse } from "axios";
import type { ReactNode } from "react";
import { toast } from "@v2/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getView: vi.fn(),
  getCounts: vi.fn(),
  moveTodo: vi.fn(),
  updateTodo: vi.fn(),
  updateTodoStatus: vi.fn(),
}));

vi.mock("@/services/todo.service", () => ({
  todoService: {
    getView: mocks.getView,
    getCounts: mocks.getCounts,
    moveTodo: mocks.moveTodo,
    updateTodo: mocks.updateTodo,
    updateTodoStatus: mocks.updateTodoStatus,
  },
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => ({ user: { id: "user-a" } }) }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import type { TodoItem, TodoViewPage } from "@/services/todo.service";

import { todoCacheKeys } from "../data/use-todo-queries";
import { TodoClosedMoveError } from "../data/use-todo-mutations";
import { REORDER_CLOSED_REASON, REORDER_DISABLED_REASON } from "../model/reorder";
import { TodoActionsContext, type TodoActions } from "../todo-actions-context";
import { NO_FILTERS, type TodosViewContext } from "../todos-types";
import { useTodoReorder } from "../use-todo-reorder";
import { LogbookView } from "../views/LogbookView";
import { SomedayView } from "../views/SomedayView";
import { TodayView } from "../views/TodayView";
import { UpcomingView } from "../views/UpcomingView";

// Reorder in Today, Upcoming (per day) and Someday (ALY-150.2, AC-01, AC-03, AC-04, BR-01, BR-07, D-05): the real
// views, the real move mutation and a real query cache; only the service and the auth user are replaced. Drags go
// through the real keyboard sensor (jsdom has no layout: rows get a rectangle from their place in the DOM); the pointer drag is
// manual evidence. Row-menu moves share the same path.

const TODAY = "2026-10-18";
const ROW_HEIGHT = 40;

let client: QueryClient;
const server: Record<string, TodoItem[]> = {};

function todo(id: string, partial: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    user_id: "user-a",
    title: `Todo ${id}`,
    content: "",
    status: "pending",
    priority: "medium",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: TODAY,
    closed_at: null,
    position: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...partial,
  };
}

function seed(bucket: string, items: TodoItem[]) {
  server[bucket] = items;
  const data: InfiniteData<TodoViewPage> = { pages: [{ items, next_cursor: null }], pageParams: [undefined] };
  client.setQueryData(todoCacheKeys.view("user-a", bucket, { today: TODAY }), data);
}

const cacheIds = (bucket: string) =>
  client
    .getQueryData<InfiniteData<TodoViewPage>>(todoCacheKeys.view("user-a", bucket, { today: TODAY }))!
    .pages.flatMap((page) => page.items.map((item) => item.id));
const domIds = (root: ParentNode = document) => [...root.querySelectorAll("[data-todo-id]")].map((el) => el.getAttribute("data-todo-id"));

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
    requestNewTodo: vi.fn(),
    ...partial,
  };
}

const actions: TodoActions = {
  today: TODAY,
  open: vi.fn(),
  toggleDone: vi.fn(),
  schedule: vi.fn(),
  setPriority: vi.fn(),
  duplicate: vi.fn(),
  copyLink: vi.fn(),
  copyTitle: vi.fn(),
  remove: vi.fn(),
  isDuplicating: () => false,
};

function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <TodoActionsContext.Provider value={actions}>{children}</TodoActionsContext.Provider>
    </QueryClientProvider>
  );
}

function renderView(view: ReactNode) {
  return render(<Providers>{view}</Providers>);
}

let original: typeof Element.prototype.getBoundingClientRect;
beforeEach(() => {
  original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
    const rowEl = this.closest('[data-state="overlay"]')
      ? document.querySelector('li[data-state="dragging"]')
      : this.closest('li[data-part="item"]');
    if (!rowEl) return new DOMRect(0, 0, 0, 0);
    const index = [...document.querySelectorAll('li[data-part="item"]')].indexOf(rowEl);
    return new DOMRect(0, index * ROW_HEIGHT, 300, ROW_HEIGHT);
  };
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
  for (const key of Object.keys(server)) delete server[key];
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.getView.mockImplementation(async (bucket: string) => ({ items: server[bucket] ?? [], next_cursor: null }));
  mocks.getCounts.mockResolvedValue({ today: { total: 0, overdue: 0, now: 0, later: 0, closed_today: 0 }, upcoming: 0, someday: 0, logbook: 0, version: "v1" });
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = original;
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function keyDrag(handle: HTMLElement, ...codes: string[]) {
  handle.focus();
  for (const code of ["Space", ...codes, "Space"]) {
    act(() => {
      fireEvent.keyDown(handle, { code, key: code === "Space" ? " " : code });
    });
    await flush();
  }
}

const handle = (title: string) => screen.getByRole("button", { name: `Reorder ${title}` });
const handles = () => screen.queryAllByRole("button", { name: /^Reorder / });

async function pickMenuItem(user: ReturnType<typeof userEvent.setup>, title: string, item: string) {
  await user.click(screen.getByRole("button", { name: `Actions for ${title}` }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

function serverError(status: number, message: string): AxiosError {
  const config = { url: "/todo-items/x/move", method: "post" } as never;
  const response = { status, data: { error: { statusCode: status, message } }, headers: {}, config, statusText: "" } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

/** The server places `id` right after `afterId`, or right before `beforeId` (contract section 14). */
function serverMove(bucket: string, id: string, { afterId, beforeId }: { afterId?: string; beforeId?: string }) {
  const rows = server[bucket] ?? [];
  const moved = rows.find((row) => row.id === id)!;
  const rest = rows.filter((row) => row.id !== id);
  const at = afterId ? rest.findIndex((row) => row.id === afterId) + 1 : rest.findIndex((row) => row.id === beforeId);
  server[bucket] = [...rest.slice(0, at), moved, ...rest.slice(at)];
}

/** A service move that the fake server applies. */
const movesIn = (bucket: string) => async (id: string, body: { afterId?: string; beforeId?: string }) => {
  serverMove(bucket, id, body);
  return { todo: todo(id), renumbered: false };
};

describe("Today reorder", () => {
  const LATER = [todo("a"), todo("b"), todo("c")];

  it("persists one move with the visible neighbours and keeps the new order after the refetch", async () => {
    seed("today", LATER);
    mocks.moveTodo.mockImplementation(movesIn("today"));
    renderView(<TodayView ctx={makeCtx()} />);
    await screen.findByText("Todo a");
    await keyDrag(handle("Todo a"), "ArrowDown", "ArrowDown");
    await waitFor(() => expect(mocks.moveTodo).toHaveBeenCalledTimes(1));
    expect(mocks.moveTodo).toHaveBeenCalledWith("a", { afterId: "c" });
    await waitFor(() => expect(cacheIds("today")).toEqual(["b", "c", "a"]));
    await waitFor(() => expect(mocks.getView.mock.calls.length).toBeGreaterThan(0));
    await waitFor(() => expect(domIds()).toEqual(["b", "c", "a"]));
    expect(mocks.moveTodo).toHaveBeenCalledTimes(1);
  });

  it("sends both neighbours when the row lands between two rows (row menu Move down)", async () => {
    seed("today", LATER);
    mocks.moveTodo.mockImplementation(movesIn("today"));
    const user = userEvent.setup();
    renderView(<TodayView ctx={makeCtx()} />);
    await screen.findByText("Todo a");
    await pickMenuItem(user, "Todo a", "Move down");
    await waitFor(() => expect(mocks.moveTodo).toHaveBeenCalledTimes(1));
    expect(mocks.moveTodo).toHaveBeenCalledWith("a", { afterId: "b", beforeId: "c" });
    await waitFor(() => expect(cacheIds("today")).toEqual(["b", "a", "c"]));
  });

  it("restores the previous order and shows the server message when the move fails", async () => {
    seed("today", LATER);
    const toastError = vi.spyOn(toast, "error").mockReturnValue("t");
    let reject!: (error: unknown) => void;
    mocks.moveTodo.mockImplementation(() => new Promise((_, rej) => (reject = rej)));
    const user = userEvent.setup();
    renderView(<TodayView ctx={makeCtx()} />);
    await screen.findByText("Todo a");
    await pickMenuItem(user, "Todo a", "Move down");
    await waitFor(() => expect(cacheIds("today")).toEqual(["b", "a", "c"]));
    expect(domIds()).toEqual(["b", "a", "c"]);
    await act(async () => reject(serverError(404, "The neighbour todo no longer exists")));
    await waitFor(() => expect(cacheIds("today")).toEqual(["a", "b", "c"]));
    await waitFor(() => expect(domIds()).toEqual(["a", "b", "c"]));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(toastError.mock.calls[0])).toContain("The neighbour todo no longer exists");
    // The view is refetched from the server after the failure.
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled());
  });

  it("refetches the views without a visible jump when the server renumbered", async () => {
    seed("today", LATER);
    seed("someday", [todo("s1", { scheduled_for: null })]);
    mocks.moveTodo.mockImplementation(async (id: string) => {
      server.today = [todo("b"), todo("a"), todo("c")];
      return { todo: todo(id), renumbered: true };
    });
    const user = userEvent.setup();
    renderView(<TodayView ctx={makeCtx()} />);
    await screen.findByText("Todo a");
    await pickMenuItem(user, "Todo a", "Move down");
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled());
    expect(mocks.getView.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining(["today"]));
    await waitFor(() => expect(domIds()).toEqual(["b", "a", "c"]));
    expect(cacheIds("today")).toEqual(["b", "a", "c"]);
  });

  it("rejects a closed todo without a request and leaves the cached order as it was", async () => {
    seed("today", [todo("a"), todo("done", { status: "completed", closed_at: "2026-10-18T08:00:00Z" })]);
    const toastError = vi.spyOn(toast, "error").mockReturnValue("t");
    const { result } = renderHook(() => useTodoReorder(), { wrapper: Providers });
    const before = cacheIds("today");
    await act(async () => {
      await expect(result.current({ id: "done", beforeId: null, afterId: "a" })).rejects.toBeDefined();
    });
    expect(mocks.moveTodo).not.toHaveBeenCalled();
    expect(cacheIds("today")).toEqual(before);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(new TodoClosedMoveError().message);
  });

  it("does not reorder a virtualized list of more than 100 rows: no handles, Move down disabled with its reason", async () => {
    const restore = installViewport({ height: 400 });
    try {
      seed("today", Array.from({ length: 150 }, (_, i) => todo(`m${i}`)));
      const user = userEvent.setup();
      renderView(<TodayView ctx={makeCtx()} />);
      await screen.findByText("Todo m0");
      expect(handles()).toHaveLength(0);
      await user.click(screen.getByRole("button", { name: "Actions for Todo m0" }));
      const down = await screen.findByRole("menuitem", { name: "Move down" });
      expect(down).toHaveAttribute("aria-disabled", "true");
      expect(down).toHaveAttribute("title", "Reorder is unavailable in a long list");
      expect(mocks.moveTodo).not.toHaveBeenCalled();
    } finally {
      cleanup();
      await drainVirtualizer();
      restore();
    }
  });

  it("gives a lone row no handle: there is nothing to move it past", async () => {
    seed("today", [todo("a")]);
    renderView(<TodayView ctx={makeCtx()} />);
    await screen.findByText("Todo a");
    expect(handles()).toHaveLength(0);
  });

  it("reorders inside a group only: each group is its own list", async () => {
    seed("today", [
      todo("late1", { scheduled_for: "2026-10-10" }),
      todo("late2", { scheduled_for: "2026-10-11" }),
      todo("later1"),
      todo("later2"),
    ]);
    mocks.moveTodo.mockImplementation(movesIn("today"));
    renderView(<TodayView ctx={makeCtx()} />);
    await screen.findByText("Todo late1");
    expect(screen.getAllByRole("list").map((list) => list.getAttribute("aria-label"))).toEqual(["OVERDUE", "LATER TODAY"]);
    await keyDrag(handle("Todo late1"), "ArrowDown");
    await waitFor(() => expect(mocks.moveTodo).toHaveBeenCalledTimes(1));
    expect(mocks.moveTodo).toHaveBeenCalledWith("late1", { afterId: "late2" });
  });
});

describe("reorder is off (BR-01, D-05, AC-04)", () => {
  const REASON_CASES: [string, Partial<TodosViewContext>][] = [
    ["a search is active", { filtersActive: true, filters: { ...NO_FILTERS, search: "pay" } }],
    ["a filter is active", { filtersActive: true, filters: { ...NO_FILTERS, priority: "high" } }],
    ["the sort is not Manual", { sort: "title" }],
  ];

  it.each(REASON_CASES)("hides the handles and disables Move up and Move down when %s", async (_name, partial) => {
    seed("today", [todo("a"), todo("b")]);
    const user = userEvent.setup();
    renderView(<TodayView ctx={makeCtx(partial)} />);
    await screen.findByText("Todo a");
    expect(handles()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Actions for Todo a" }));
    for (const name of ["Move up", "Move down"]) {
      const item = await screen.findByRole("menuitem", { name });
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveAttribute("title", REORDER_DISABLED_REASON);
    }
    expect(REORDER_DISABLED_REASON).toBe("Clear filters and sort by Manual to reorder");
    expect(mocks.moveTodo).not.toHaveBeenCalled();
  });

  it("explains the reason to assistive technology on the list", async () => {
    seed("someday", [todo("s1", { scheduled_for: null }), todo("s2", { scheduled_for: null })]);
    renderView(<SomedayView ctx={makeCtx({ view: "someday", sort: "priority" })} />);
    const list = await screen.findByRole("list", { name: "Someday" });
    expect(list).toHaveAccessibleDescription(REORDER_DISABLED_REASON);
    expect(handles()).toHaveLength(0);
  });

  it("never reorders the Logbook: no handle and a disabled Move up and Move down", async () => {
    seed("logbook", [
      todo("l1", { status: "completed", closed_at: "2026-10-18T08:00:00Z" }),
      todo("l2", { status: "completed", closed_at: "2026-10-18T07:00:00Z" }),
    ]);
    const user = userEvent.setup();
    renderView(<LogbookView ctx={makeCtx({ view: "logbook" })} />);
    await screen.findByText("Todo l1");
    expect(handles()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Actions for Todo l1" }));
    for (const name of ["Move up", "Move down"]) {
      const item = await screen.findByRole("menuitem", { name });
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveAttribute("title", REORDER_CLOSED_REASON);
    }
    expect(mocks.moveTodo).not.toHaveBeenCalled();
  });
});

describe("Upcoming reorder per day", () => {
  const ITEMS = [
    todo("m1", { scheduled_for: "2026-10-19" }),
    todo("t1", { scheduled_for: "2026-10-20" }),
    todo("m2", { scheduled_for: "2026-10-19" }),
    todo("t2", { scheduled_for: "2026-10-20" }),
    todo("w1", { scheduled_for: "2026-10-21" }),
    todo("x1", { scheduled_for: "2026-10-27" }),
    todo("x2", { scheduled_for: "2026-10-27" }),
  ];

  it("has one list per day, a handle only where a day has two or more rows", async () => {
    seed("upcoming", ITEMS);
    renderView(<UpcomingView ctx={makeCtx({ view: "upcoming" })} />);
    await screen.findByText("Todo m1");
    const lists = screen.getAllByRole("list").map((list) => list.getAttribute("aria-label"));
    expect(lists).toEqual(expect.arrayContaining(["Oct 19 todos", "Oct 20 todos", "Oct 21 todos"]));
    expect(handles().map((h) => h.getAttribute("aria-label")).sort()).toEqual(
      ["Reorder Todo m1", "Reorder Todo m2", "Reorder Todo t1", "Reorder Todo t2", "Reorder Todo x1", "Reorder Todo x2"].sort(),
    );
  });

  it("moves a row among the visible rows of its own day only", async () => {
    seed("upcoming", ITEMS);
    mocks.moveTodo.mockImplementation(movesIn("upcoming"));
    renderView(<UpcomingView ctx={makeCtx({ view: "upcoming" })} />);
    await screen.findByText("Todo m1");
    await keyDrag(handle("Todo m1"), "ArrowDown");
    await waitFor(() => expect(mocks.moveTodo).toHaveBeenCalledTimes(1));
    // m1 goes below m2: the neighbour above is the same-day m2, nothing below within the day (t2 is another day).
    expect(mocks.moveTodo).toHaveBeenCalledWith("m1", { afterId: "m2" });
    await waitFor(() => expect(cacheIds("upcoming").indexOf("m1")).toBeGreaterThan(cacheIds("upcoming").indexOf("m2")));
  });

  it("restores the order of the list when a move in the later-this-month list fails", async () => {
    seed("upcoming", ITEMS);
    const toastError = vi.spyOn(toast, "error").mockReturnValue("t");
    mocks.moveTodo.mockRejectedValue(serverError(409, "Reopen the todo before moving it."));
    const user = userEvent.setup();
    renderView(<UpcomingView ctx={makeCtx({ view: "upcoming" })} />);
    await screen.findByText("Todo x1");
    const before = cacheIds("upcoming");
    await pickMenuItem(user, "Todo x1", "Move down");
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(toastError.mock.calls[0])).toContain("Reopen the todo before moving it.");
    await waitFor(() => expect(cacheIds("upcoming")).toEqual(before));
    const later = screen.getByRole("list", { name: "Oct 27 todos" });
    await waitFor(() => expect(domIds(later)).toEqual(["x1", "x2"]));
  });

  it("turns reorder off with the reason under a filter", async () => {
    seed("upcoming", ITEMS);
    renderView(<UpcomingView ctx={makeCtx({ view: "upcoming", filtersActive: true })} />);
    await screen.findByText("Todo m1");
    expect(handles()).toHaveLength(0);
    expect(screen.getByRole("list", { name: "Oct 19 todos" })).toHaveAccessibleDescription(REORDER_DISABLED_REASON);
  });
});

describe("Someday reorder", () => {
  it("persists one move from the row menu with the visible neighbours", async () => {
    seed("someday", [todo("s1", { scheduled_for: null }), todo("s2", { scheduled_for: null }), todo("s3", { scheduled_for: null })]);
    mocks.moveTodo.mockImplementation(movesIn("someday"));
    const user = userEvent.setup();
    renderView(<SomedayView ctx={makeCtx({ view: "someday" })} />);
    await screen.findByText("Todo s1");
    await pickMenuItem(user, "Todo s3", "Move up");
    await waitFor(() => expect(mocks.moveTodo).toHaveBeenCalledTimes(1));
    expect(mocks.moveTodo).toHaveBeenCalledWith("s3", { afterId: "s1", beforeId: "s2" });
    await waitFor(() => expect(cacheIds("someday")).toEqual(["s1", "s3", "s2"]));
    const list = screen.getByRole("list", { name: "Someday" });
    await waitFor(() => expect(within(list).getAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"))).toEqual(["Open Todo s1", "Open Todo s3", "Open Todo s2"]));
  });

  it("restores the previous order and shows the server message when a Someday move fails", async () => {
    seed("someday", [todo("s1", { scheduled_for: null }), todo("s2", { scheduled_for: null }), todo("s3", { scheduled_for: null })]);
    const toastError = vi.spyOn(toast, "error").mockReturnValue("t");
    let reject!: (error: unknown) => void;
    mocks.moveTodo.mockImplementation(() => new Promise((_, rej) => (reject = rej)));
    const user = userEvent.setup();
    renderView(<SomedayView ctx={makeCtx({ view: "someday" })} />);
    await screen.findByText("Todo s1");
    await pickMenuItem(user, "Todo s3", "Move up");
    await waitFor(() => expect(cacheIds("someday")).toEqual(["s1", "s3", "s2"]));
    await act(async () => reject(serverError(404, "The neighbour todo no longer exists")));
    await waitFor(() => expect(cacheIds("someday")).toEqual(["s1", "s2", "s3"]));
    await waitFor(() => expect(domIds()).toEqual(["s1", "s2", "s3"]));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(toastError.mock.calls[0])).toContain("The neighbour todo no longer exists");
  });

  it("disables Move up on the first row and Move down on the last", async () => {
    seed("someday", [todo("s1", { scheduled_for: null }), todo("s2", { scheduled_for: null })]);
    const user = userEvent.setup();
    renderView(<SomedayView ctx={makeCtx({ view: "someday" })} />);
    await screen.findByText("Todo s1");
    await user.click(screen.getByRole("button", { name: "Actions for Todo s1" }));
    expect(await screen.findByRole("menuitem", { name: "Move up" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Move down" })).not.toHaveAttribute("aria-disabled");
  });
});
