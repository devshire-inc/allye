import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installBoardGeometry } from "@v2/patterns/board/__tests__/board-geometry";
import { installLayout, installWindowFocus } from "@v2/patterns/board/__tests__/media";

import type { TodoItem } from "@/services/todo.service";

import type { TodoStatusValue, UseTodoViewResult } from "../data/use-todo-queries";
import { NO_FILTERS, type TodosViewContext } from "../todos-types";
import { TodoBoard } from "../views/TodoBoard";

// Status Board (ALY-149.12, AC-08, BR-04). The Board pattern owns the drag, the column switcher and the "Move to"
// menu (its own tests prove them); here the data hooks are mocked and the calls into them are asserted. jsdom has
// no layout, so the desktop/mobile switch is the pattern's md media query answered by installLayout: it proves the
// branch (class/DOM), not real widths.

class ClosedMoveError extends Error {
  readonly code = "TODO_CLOSED";
}

const hooks = vi.hoisted(() => ({
  status: vi.fn(),
  setStatus: vi.fn(),
  setStatusFire: vi.fn(),
  move: vi.fn(),
  notifyError: vi.fn(),
  mobile: { value: false },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => hooks.mobile.value }));

vi.mock("../data/use-todo-queries", () => ({ useTodosByStatus: hooks.status }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: -180 }) }));
vi.mock("../data/use-todo-mutations", () => ({
  useSetTodoStatus: () => ({ mutateAsync: hooks.setStatus, mutate: hooks.setStatusFire }),
  useMoveTodo: () => ({ mutateAsync: hooks.move }),
}));
vi.mock("@v2/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/ui")>()),
  notifyError: hooks.notifyError,
}));

function todo(id: string, status: TodoItem["status"], partial: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    user_id: "u1",
    title: `Todo ${id}`,
    content: "",
    status,
    priority: "medium",
    tags: [],
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    scheduled_for: null,
    closed_at: status === "completed" || status === "cancelled" ? "2026-10-18T15:00:00Z" : null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...partial,
  };
}

function result(items: TodoItem[] = [], partial: Partial<UseTodoViewResult> = {}): UseTodoViewResult {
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

type ByStatus = Partial<Record<TodoStatusValue, UseTodoViewResult>>;

function serve(by: ByStatus) {
  hooks.status.mockImplementation((status: TodoStatusValue) => by[status] ?? result());
}

function makeCtx(partial: Partial<TodosViewContext> = {}): TodosViewContext {
  return {
    view: "today",
    setView: vi.fn(),
    layout: "board",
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

const FOUR: ByStatus = {
  pending: result([todo("p1", "pending"), todo("p2", "pending")]),
  in_progress: result([todo("i1", "in_progress")]),
  completed: result([todo("d1", "completed"), todo("d2", "completed")]),
  cancelled: result([todo("c1", "cancelled")]),
};

let restores: Array<() => void> = [];
beforeEach(() => {
  hooks.mobile.value = false;
  [hooks.status, hooks.setStatus, hooks.setStatusFire, hooks.move, hooks.notifyError].forEach((fn) => fn.mockReset());
  hooks.setStatus.mockResolvedValue(undefined);
  hooks.move.mockResolvedValue(undefined);
});
afterEach(() => {
  restores.forEach((r) => r());
  restores = [];
});

function layout(kind: "desktop" | "mobile") {
  restores.push(installLayout(kind), installWindowFocus());
  if (kind === "desktop") restores.push(installBoardGeometry());
}

function renderBoard(by: ByStatus = FOUR, ctx = makeCtx()) {
  serve(by);
  return { ctx, ...render(<TodoBoard ctx={ctx} />) };
}

const column = (name: string) => screen.getByRole("group", { name });
const idsOf = (scope: HTMLElement) =>
  within(scope).queryAllByRole("listitem").map((li) => li.querySelector("[data-todo-id]")?.getAttribute("data-todo-id"));
const titles = (name: string) => idsOf(column(name));
const card = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-part="card"][data-state]')!;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function keyDrag(title: string, ...codes: string[]) {
  const el = card(title);
  el.focus();
  for (const code of ["Space", ...codes]) {
    act(() => {
      fireEvent.keyDown(el, { code, key: code === "Space" ? " " : code });
    });
    await flush();
  }
}

async function moveTo(user: ReturnType<typeof userEvent.setup>, title: string, target: string) {
  await user.click(screen.getByRole("button", { name: `Move ${title}` }));
  await user.click(await screen.findByRole("menuitem", { name: `Move to ${target}` }));
}

describe("TodoBoard", () => {
  it("shows Backlog, In progress, Done and Cancelled with the cards in server order", () => {
    layout("desktop");
    renderBoard({
      ...FOUR,
      pending: result([todo("p2", "pending", { title: "Second by position" }), todo("p1", "pending", { title: "Alpha first by title" })]),
    });
    expect(screen.getAllByRole("group")).toHaveLength(4);
    expect(titles("Backlog")).toEqual(["p2", "p1"]);
    expect(titles("In progress")).toEqual(["i1"]);
    expect(titles("Done")).toEqual(["d1", "d2"]);
    expect(titles("Cancelled")).toEqual(["c1"]);
  });

  it("feeds each column from useTodosByStatus with the screen's status filters", () => {
    layout("desktop");
    const statusFilters = { priority: "high" as const, search: "report" };
    renderBoard(FOUR, makeCtx({ statusFilters }));
    expect(hooks.status).toHaveBeenCalledWith("pending", statusFilters);
    expect(hooks.status).toHaveBeenCalledWith("in_progress", statusFilters);
    expect(hooks.status).toHaveBeenCalledWith("completed", statusFilters);
    expect(hooks.status).toHaveBeenCalledWith("cancelled", statusFilters);
  });

  it("opens the detail when a card is clicked", async () => {
    layout("desktop");
    const { ctx } = renderBoard();
    await userEvent.click(screen.getByText("Todo p1"));
    expect(ctx.setOpenTodoId).toHaveBeenCalledWith("p1");
  });

  it("moves a card between columns by keyboard drag with a status change only", async () => {
    layout("desktop");
    renderBoard();
    await keyDrag("Todo p1", "ArrowRight", "Space");
    expect(hooks.setStatus).toHaveBeenCalledTimes(1);
    expect(hooks.setStatus).toHaveBeenCalledWith({ id: "p1", status: "in_progress" });
    expect(hooks.move).not.toHaveBeenCalled();
  });

  it("reorders inside an open column with the neighbours of the drop", async () => {
    layout("desktop");
    renderBoard();
    await keyDrag("Todo p1", "ArrowDown", "Space");
    expect(hooks.move).toHaveBeenCalledWith({ id: "p1", afterId: "p2" });
    expect(hooks.setStatus).not.toHaveBeenCalled();
  });

  it("reorders to the top of a column with beforeId", async () => {
    layout("desktop");
    renderBoard();
    await keyDrag("Todo p2", "ArrowUp", "Space");
    expect(hooks.move).toHaveBeenCalledWith({ id: "p2", beforeId: "p1" });
  });

  it("does not call the move endpoint for a card that is alone in its column", async () => {
    layout("desktop");
    renderBoard();
    await keyDrag("Todo i1", "ArrowDown", "Space");
    await keyDrag("Todo i1", "ArrowUp", "Space");
    expect(hooks.move).not.toHaveBeenCalled();
    expect(hooks.setStatus).not.toHaveBeenCalled();
  });

  it("follows the shell breakpoint: useIsMobile forces the column switcher even where the md query matches", () => {
    layout("desktop");
    hooks.mobile.value = true;
    renderBoard();
    expect(screen.getByRole("tablist", { name: "Board columns" })).toBeInTheDocument();
    expect(screen.queryAllByRole("group")).toHaveLength(0);
  });

  it("keeps the four drag columns when the shell is not mobile and md matches", () => {
    layout("desktop");
    hooks.mobile.value = false;
    renderBoard();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getAllByRole("group")).toHaveLength(4);
  });

  it("reports the contract message when a closed todo is reordered, and returns the card", async () => {
    layout("desktop");
    const error = new ClosedMoveError("Reopen the todo before moving it.");
    hooks.move.mockRejectedValue(error);
    renderBoard();
    await keyDrag("Todo d1", "ArrowDown", "Space");
    await waitFor(() => expect(hooks.notifyError).toHaveBeenCalled());
    expect(hooks.notifyError.mock.calls[0][0]).toBe(error);
    expect((hooks.notifyError.mock.calls[0][0] as Error).message).toBe("Reopen the todo before moving it.");
    expect(hooks.move).toHaveBeenCalledWith({ id: "d1", afterId: "d2" });
    await waitFor(() => expect(titles("Done")).toEqual(["d1", "d2"]));
  });

  it("rolls the card back and shows the server message when a status move fails", async () => {
    layout("desktop");
    const error = Object.assign(new Error("Status could not change"), { response: { data: { message: "Status could not change" } } });
    hooks.setStatus.mockRejectedValue(error);
    renderBoard();
    await keyDrag("Todo p1", "ArrowRight", "Space");
    await waitFor(() => expect(hooks.notifyError).toHaveBeenCalledWith(error, { operation: "todos.board.move" }));
    await waitFor(() => expect(titles("Backlog")).toEqual(["p1", "p2"]));
    expect(titles("In progress")).toEqual(["i1"]);
  });

  it("completes, cancels and reopens through the keyboard-and-touch Move to menu", async () => {
    layout("mobile");
    const user = userEvent.setup();
    renderBoard();
    await moveTo(user, "Todo p1", "Done");
    expect(hooks.setStatus).toHaveBeenLastCalledWith({ id: "p1", status: "completed" });
    await moveTo(user, "Todo p2", "Cancelled");
    expect(hooks.setStatus).toHaveBeenLastCalledWith({ id: "p2", status: "cancelled" });
    await user.click(screen.getByRole("tab", { name: /Done/ }));
    await moveTo(user, "Todo d1", "Backlog");
    expect(hooks.setStatus).toHaveBeenLastCalledWith({ id: "d1", status: "pending" });
    await moveTo(user, "Todo d2", "In progress");
    expect(hooks.setStatus).toHaveBeenLastCalledWith({ id: "d2", status: "in_progress" });
    expect(hooks.move).not.toHaveBeenCalled();
  });

  it("shows one column at a time with a column switcher below md and all four on desktop", async () => {
    layout("mobile");
    const user = userEvent.setup();
    const { unmount } = renderBoard();
    const tabs = screen.getByRole("tablist", { name: "Board columns" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.getAttribute("aria-label") ?? t.textContent)).toEqual(["Backlog, 2", "In progress, 1", "Done, 2", "Cancelled, 1"]);
    expect(idsOf(screen.getByRole("tabpanel"))).toEqual(["p1", "p2"]);
    await user.click(screen.getByRole("tab", { name: /Cancelled/ }));
    expect(idsOf(screen.getByRole("tabpanel"))).toEqual(["c1"]);
    unmount();
    restores.forEach((r) => r());
    restores = [];
    layout("desktop");
    renderBoard();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getAllByRole("group")).toHaveLength(4);
  });

  it("loads more Done and Cancelled while there are more pages and stops when there are none", async () => {
    layout("desktop");
    const loadDone = vi.fn();
    const loadCancelled = vi.fn();
    const { rerender, ctx } = renderBoard({
      ...FOUR,
      completed: result(FOUR.completed!.items, { hasMore: true, loadMore: loadDone }),
      cancelled: result(FOUR.cancelled!.items, { hasMore: true, loadMore: loadCancelled }),
    });
    await userEvent.click(screen.getByRole("button", { name: "Load more Done" }));
    expect(loadDone).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Load more Cancelled" }));
    expect(loadCancelled).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Load more Backlog" })).toBeNull();
    serve({ ...FOUR, completed: result(FOUR.completed!.items, { hasMore: true, isLoadingMore: true, loadMore: loadDone }) });
    rerender(<TodoBoard ctx={ctx} />);
    expect(screen.getByRole("button", { name: "Loading Done…" })).toBeDisabled();
    serve(FOUR);
    rerender(<TodoBoard ctx={ctx} />);
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  });

  it("renders markup in a title as text and shows the spec pill only when the spec is ok", () => {
    layout("desktop");
    renderBoard({
      ...FOUR,
      pending: result([
        todo("x1", "pending", { title: "<img src=x onerror=alert(1)> <b>bold</b>", spec: { state: "ok", key: "ALY-7", title: "Spec seven" } as TodoItem["spec"] }),
        todo("x2", "pending", { title: "Hidden spec", spec: { state: "unavailable" } as TodoItem["spec"] }),
      ]),
    });
    expect(screen.getByText("<img src=x onerror=alert(1)> <b>bold</b>")).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText("⌁ ALY-7")).toBeInTheDocument();
    expect(screen.queryByText(/Spec seven/)).toBeNull();
    expect(screen.getAllByText(/⌁/)).toHaveLength(1);
  });

  it("shows a check, priority, due chip, checklist ticks and tags on a card", () => {
    layout("desktop");
    renderBoard({
      ...FOUR,
      pending: result([todo("r1", "pending", { priority: "urgent", scheduled_for: "2026-10-18", checklist_total: 3, checklist_done: 1, tags: ["home"] })]),
    });
    const body = within(card("Todo r1"));
    expect(body.getByRole("checkbox", { name: 'Mark "Todo r1" as done' })).toBeInTheDocument();
    expect(body.getByText("#home")).toBeInTheDocument();
    expect(body.getByText(/1\/3|1 of 3/)).toBeInTheDocument();
  });

  it("toggles a card through its check with the status hook", async () => {
    layout("desktop");
    renderBoard();
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Todo p1" as done' }));
    expect(hooks.setStatusFire).toHaveBeenCalledWith({ id: "p1", status: "completed" }, expect.objectContaining({ onError: expect.any(Function) }));
    await userEvent.click(screen.getByRole("checkbox", { name: 'Mark "Todo d1" as not done' }));
    expect(hooks.setStatusFire).toHaveBeenLastCalledWith({ id: "d1", status: "pending" }, expect.anything());
  });

  it("keeps the loaded cards and shows the error with Retry when one column refetch fails", async () => {
    layout("desktop");
    const retry = vi.fn();
    renderBoard({ ...FOUR, in_progress: result([], { isError: true, error: new Error("Column failed"), retry }) });
    expect(screen.getByRole("alert")).toHaveTextContent(/Column failed|went wrong|try again/i);
    expect(titles("Backlog")).toEqual(["p1", "p2"]);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalled();
  });

  it("shows the loading, empty and filtered-empty states through the boundary", async () => {
    layout("desktop");
    const { unmount } = renderBoard({
      pending: result([], { isLoading: true }),
      in_progress: result(),
      completed: result(),
      cancelled: result(),
    });
    expect(screen.getByRole("status", { name: "Loading board" })).toBeInTheDocument();
    unmount();
    const empty = renderBoard({});
    expect(screen.getByText("Nothing on the board.")).toBeInTheDocument();
    empty.unmount();
    const ctx = makeCtx({ filtersActive: true });
    renderBoard({}, ctx);
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(ctx.clearFilters).toHaveBeenCalled();
  });
});
