import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import type { TodoItem } from "@/services/todo.service";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { NO_FILTERS, type TodosViewContext } from "../todos-types";
import { LogbookView } from "../views/LogbookView";

const hooks = vi.hoisted(() => ({ view: vi.fn(), reopen: vi.fn(), notifyError: vi.fn() }));

vi.mock("../data/use-todo-queries", () => ({ useTodoView: hooks.view }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: -180 }) }));
vi.mock("../data/use-todo-mutations", () => ({ useReopenTodo: () => ({ mutate: hooks.reopen }) }));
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
    status: "completed",
    priority: "medium",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: null,
    closed_at: "2026-10-18T15:00:00Z",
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
    view: "logbook",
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

function renderLogbook(items: TodoItem[], partial: Partial<UseTodoViewResult> = {}, ctx = makeCtx()) {
  hooks.view.mockReturnValue(result(items, partial));
  return { ctx, ...render(<LogbookView ctx={ctx} />) };
}

const originalTz = process.env.TZ;
let restores: Array<() => void> = [];

beforeEach(() => {
  // Local day of closed_at is read in the runtime zone; pin a non-UTC zone (UTC-3).
  process.env.TZ = "America/Sao_Paulo";
  hooks.view.mockReset();
  hooks.reopen.mockReset();
  hooks.notifyError.mockReset();
});
afterEach(() => {
  restores.forEach((r) => r());
  restores = [];
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});
afterAll(async () => {
  await drainVirtualizer();
});

describe("LogbookView", () => {
  it("reads the logbook view with the screen filters", () => {
    renderLogbook([], {}, makeCtx({ viewFilters: { q: "pr" } }));
    expect(hooks.view).toHaveBeenCalledWith("logbook", { q: "pr" });
  });

  it("groups closed todos by local day with counts, newest day first", () => {
    renderLogbook([
      todo("a", { closed_at: "2026-10-18T15:00:00Z" }),
      // 01:30 UTC on Oct 18 is still Oct 17 in UTC-3: a UTC grouping would put it with "a".
      todo("b", { closed_at: "2026-10-18T01:30:00Z" }),
      todo("c", { closed_at: "2026-10-17T12:00:00Z" }),
      todo("d", { closed_at: "2026-10-15T12:00:00Z" }),
    ]);
    const headings = screen.getAllByRole("heading", { level: 3 });
    expect(headings.map((h) => h.textContent)).toEqual(["Oct 18", "Oct 17", "Oct 15"]);
    expect(headings.map((h) => h.nextElementSibling?.textContent)).toEqual(["1", "2", "1"]);
    expect(screen.getAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Open Todo a",
      "Open Todo b",
      "Open Todo c",
      "Open Todo d",
    ]);
  });

  it("marks completed with a check and cancelled with a cross, with no empty done box", () => {
    renderLogbook([todo("a", { status: "completed" }), todo("b", { status: "cancelled" })]);
    expect(screen.getByRole("img", { name: "Completed" })).toHaveAttribute("data-closed-mark", "completed");
    expect(screen.getByRole("img", { name: "Cancelled" })).toHaveAttribute("data-closed-mark", "cancelled");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Open Todo a" }).querySelector(".line-through")).not.toBeNull();
  });

  it("opens the detail from a row and renders titles as text", async () => {
    const { ctx } = renderLogbook([todo("a", { title: "<b>bold</b> done" })]);
    expect(screen.getByText("<b>bold</b> done")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open <b>bold</b> done" }));
    expect(ctx.setOpenTodoId).toHaveBeenCalledWith("a");
  });

  it("reopens a todo by id and reports the server message when it fails", async () => {
    renderLogbook([todo("a", { title: "Ship it" })]);
    await userEvent.click(screen.getByRole("button", { name: "Reopen Ship it" }));
    expect(hooks.reopen).toHaveBeenCalledTimes(1);
    expect(hooks.reopen.mock.calls[0][0]).toBe("a");
    const error = new Error("nope");
    hooks.reopen.mock.calls[0][1].onError(error);
    expect(hooks.notifyError).toHaveBeenCalledWith(error, { operation: "todos.reopen" });
  });

  it("loads more while there are more pages and stops when there are none", async () => {
    const loadMore = vi.fn();
    const { rerender, ctx } = renderLogbook([todo("a")], { hasMore: true, loadMore });
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(loadMore).toHaveBeenCalledTimes(1);

    const next = Array.from({ length: 51 }, (_, i) => todo(`n${i}`));
    hooks.view.mockReturnValue(result(next, { hasMore: false, loadMore }));
    rerender(<LogbookView ctx={ctx} />);
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(51);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("disables Load more while the next page is loading", () => {
    renderLogbook([todo("a")], { hasMore: true, isLoadingMore: true });
    expect(screen.getByRole("button", { name: "Loading…" })).toBeDisabled();
  });

  it("keeps the loaded pages when the next page fails and retries that page", async () => {
    const loadMore = vi.fn();
    const retry = vi.fn();
    renderLogbook([todo("a"), todo("b")], { hasMore: true, isError: true, error: new Error("page failed"), loadMore, retry });
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(2);
    await userEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: /retry/i }));
    expect(loadMore).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it("shows the Logbook empty copy", () => {
    renderLogbook([]);
    expect(screen.getByText("Closed todos will appear here.")).toBeInTheDocument();
  });

  it("virtualizes more than 100 entries", () => {
    restores.push(installViewport({ height: 400 }));
    const many = Array.from({ length: 150 }, (_, i) => todo(`m${i}`));
    renderLogbook(many);
    const rendered = document.querySelectorAll("[data-todo-id]").length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(40);
    expect(screen.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "151");
  });
});
