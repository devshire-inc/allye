import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TodoViewCounts, TodoItem } from "@/services/todo.service";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { TodosRail } from "../rail/TodosRail";
import { NO_FILTERS, type TodosViewContext } from "../todos-types";
import { SHORTCUTS } from "../use-todo-shortcuts";

const hooks = vi.hoisted(() => ({
  view: vi.fn(),
  complete: vi.fn(),
  notifyError: vi.fn(),
  mobile: false,
  countsMounts: 0,
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => hooks.mobile }));
vi.mock("../data/use-todo-queries", () => ({
  useTodoView: hooks.view,
  useTodoCounts: () => {
    hooks.countsMounts += 1;
    return {};
  },
}));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("../data/use-todo-mutations", () => ({ useCompleteTodo: () => ({ mutate: hooks.complete }) }));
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
    scheduled_for: "2026-10-18",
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

function counts(today: Partial<TodoViewCounts["today"]> = {}): TodoViewCounts {
  return {
    today: { total: 3, overdue: 1, now: 0, later: 2, closed_today: 1, ...today },
    upcoming: 0,
    someday: 0,
    logbook: 0,
    version: "v1",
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

beforeEach(() => {
  hooks.view.mockReset();
  hooks.view.mockReturnValue(result([todo("a", { title: "First", priority: "high" }), todo("b", { title: "Second" })]));
  hooks.complete.mockReset();
  hooks.notifyError.mockReset();
  hooks.mobile = false;
  hooks.countsMounts = 0;
});

describe("TodosRail", () => {
  it("renders the three cards on desktop, hidden below the large breakpoint by class", () => {
    render(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    const rail = screen.getByRole("complementary", { name: "Focus" });
    expect(rail).toHaveClass("hidden", "lg:flex");
    expect(within(rail).getByRole("region", { name: "Up next" })).toBeInTheDocument();
    expect(within(rail).getByRole("region", { name: "Today progress" })).toBeInTheDocument();
    expect(within(rail).getByRole("region", { name: "Keys" })).toBeInTheDocument();
  });

  it("renders nothing and runs no query on the mobile shell", () => {
    hooks.mobile = true;
    const { container } = render(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    expect(container).toBeEmptyDOMElement();
    expect(hooks.view).not.toHaveBeenCalled();
  });

  it("reads the Today view with the screen filters and never mounts the counts query", () => {
    render(<TodosRail ctx={makeCtx({ counts: counts(), viewFilters: { q: "x" } })} />);
    expect(hooks.view).toHaveBeenCalledWith("today", { q: "x" });
    expect(hooks.countsMounts).toBe(0);
  });

  it("shows exact progress values from the counts", () => {
    render(<TodosRail ctx={makeCtx({ counts: counts({ total: 3, closed_today: 1, overdue: 2 }) })} />);
    const bar = screen.getByRole("progressbar", { name: "Todos done today" });
    expect(bar).toHaveAttribute("aria-valuenow", "1");
    expect(bar).toHaveAttribute("aria-valuemax", "4");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar.querySelectorAll('[data-filled="true"]')).toHaveLength(3);
    expect(screen.getByText("1/4")).toBeInTheDocument();
    expect(screen.getByText("3 left · 2 overdue carried over")).toBeInTheDocument();
  });

  it("shows the cleared state when nothing is left and todos were closed today", () => {
    render(<TodosRail ctx={makeCtx({ counts: counts({ total: 0, closed_today: 5, overdue: 0 }) })} />);
    expect(screen.getByText("Day cleared. Nice.")).toBeInTheDocument();
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "5");
    expect(bar).toHaveAttribute("aria-valuemax", "5");
    expect(bar.querySelectorAll('[data-filled="true"]')).toHaveLength(12);
  });

  it("shows a neutral placeholder and no invented numbers when counts are unavailable", () => {
    const { rerender } = render(<TodosRail ctx={makeCtx()} />);
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByText("Progress unavailable")).toBeInTheDocument();
    rerender(<TodosRail ctx={makeCtx({ counts: counts({ closed_today: null }) })} />);
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByText("Progress unavailable")).toBeInTheDocument();
  });

  it("opens the detail from the up next card and from the following items", async () => {
    const ctx = makeCtx({ counts: counts() });
    render(<TodosRail ctx={ctx} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open First" }));
    expect(ctx.setOpenTodoId).toHaveBeenLastCalledWith("a");
    await user.click(screen.getByRole("button", { name: "Open Second" }));
    expect(ctx.setOpenTodoId).toHaveBeenLastCalledWith("b");
  });

  it("completes the first up next todo and reports a failure", async () => {
    render(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    await userEvent.setup().click(screen.getByRole("button", { name: 'Mark "First" as done' }));
    expect(hooks.complete).toHaveBeenCalledWith("a", expect.objectContaining({ onError: expect.any(Function) }));
    const error = new Error("nope");
    hooks.complete.mock.calls[0][1].onError(error);
    expect(hooks.notifyError).toHaveBeenCalledWith(error, { operation: "todos.complete" });
  });

  it("shows markup in titles as text and skips closed todos", () => {
    hooks.view.mockReturnValue(
      result([todo("c", { title: "Done one", status: "completed" }), todo("x", { title: "<img src=x onerror=alert(1)>" })]),
    );
    render(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.queryByText("Done one")).not.toBeInTheDocument();
  });

  it("shows the empty, loading and error copy of the up next card", () => {
    hooks.view.mockReturnValue(result([]));
    const { rerender } = render(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    expect(screen.getByText("Nothing queued for today.")).toBeInTheDocument();
    hooks.view.mockReturnValue(result([], { isLoading: true }));
    rerender(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    hooks.view.mockReturnValue(result([], { isError: true }));
    rerender(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    expect(screen.getByText("Up next is unavailable right now.")).toBeInTheDocument();
  });

  it("lists the full shortcut map in the keys card", () => {
    render(<TodosRail ctx={makeCtx({ counts: counts() })} />);
    const keys = screen.getByRole("region", { name: "Keys" });
    expect(within(keys).getAllByRole("listitem")).toHaveLength(SHORTCUTS.length);
    expect(within(keys).getByText("Esc")).toBeInTheDocument();
    expect(within(keys).getByText("N")).toBeInTheDocument();
    expect(within(keys).getByText("1 – 4")).toBeInTheDocument();
    // Outside a TodosScreen there is no help to open: no button.
    expect(within(keys).queryByRole("button")).not.toBeInTheDocument();
  });
});
