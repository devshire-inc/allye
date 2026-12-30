import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";

import type { TodoItem } from "@/services/todo.service";

import { CommandPalette } from "../../../shell/CommandPalette/CommandPalette";
import { paletteStore } from "../../../shell/palette-store";
import type { UseTodoViewResult } from "../data/use-todo-queries";
import { TODOS_PREF_KEYS } from "../use-todos-prefs";
import { TodosScreen, type TodosSlots } from "../TodosScreen";

// Todos keyboard shortcuts (ALY-150.4, AC-06, AC-07, AC-08, BR-03, D-04): the real screen, rows, row menu, actions
// provider, help and the REAL palette handler; only the data hooks and the mutations' network are replaced.

const TODAY = "2026-10-18";

const hooks = vi.hoisted(() => ({
  mobile: false,
  view: vi.fn(),
  auth: {} as Record<string, unknown>,
  complete: vi.fn(),
  reopen: vi.fn(),
  reschedule: vi.fn(),
  priority: vi.fn(),
  move: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => hooks.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => hooks.auth }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ data: [] }) }));
vi.mock("@/hooks/use-specs", () => ({ useSpecs: () => ({ data: [] }) }));
vi.mock("@/services/kb.service", () => ({ kbService: { getPage: vi.fn(), search: () => Promise.resolve([]) } }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("../data/use-todo-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/use-todo-queries")>();
  return {
    ...actual,
    useTodoUserId: () => "u1",
    useTodoCounts: () => ({ counts: undefined, refetch: vi.fn().mockResolvedValue(undefined) }),
    useTodoView: hooks.view,
    useTodosByStatus: () => ({ items: [], isLoading: false, isError: false, isFetching: false, hasMore: false, loadMore: vi.fn(), retry: vi.fn() }),
  };
});
vi.mock("../data/use-todo-mutations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/use-todo-mutations")>();
  const hook = (fn: () => unknown) => () => ({ mutate: fn, mutateAsync: fn, isPending: false });
  return {
    ...actual,
    useCompleteTodo: hook(hooks.complete),
    useReopenTodo: hook(hooks.reopen),
    useRescheduleTodo: hook(hooks.reschedule),
    useSetPriority: hook(hooks.priority),
    useMoveTodo: hook(hooks.move),
  };
});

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
    position: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...partial,
  } as TodoItem;
}

function result(items: TodoItem[]): UseTodoViewResult {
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
  };
}

function Probe() {
  return <span data-testid="search">{useLocation().search}</span>;
}

/** A rail slot with every kind of editable element, inside the shortcut region. */
const editableSlots: TodosSlots = {
  rail: () => (
    <aside aria-label="Probe">
      <input aria-label="probe text" />
      <input aria-label="probe number" type="number" />
      <textarea aria-label="probe area" />
      <select aria-label="probe select">
        <option>one</option>
      </select>
      <div aria-label="probe editable" contentEditable suppressContentEditableWarning tabIndex={0} />
    </aside>
  ),
};

function renderScreen(url = "/todos", slots?: TodosSlots) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <CommandPalette />
        <TodosScreen slots={slots} />
        <Probe />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const utils = render(tree());
  return { ...utils, refresh: () => act(() => utils.rerender(tree())) };
}

const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-todo-row][data-todo-id="${id}"]`)!;
const focusRow = (id: string) => act(() => rowOf(id).focus());
const search = () => screen.getByTestId("search").textContent;
const mutations = () => [hooks.complete, hooks.reopen, hooks.reschedule, hooks.priority, hooks.move];
const noMutation = () => mutations().forEach((fn) => expect(fn).not.toHaveBeenCalled());
const helpDialog = () => screen.queryByRole("dialog", { name: "Keyboard shortcuts" });

beforeEach(() => {
  window.localStorage.clear();
  hooks.mobile = false;
  hooks.auth = { ...roleAuth("admin"), user: { id: "u1" }, tenant: { id: "t1" } };
  paletteStore.reset();
  for (const fn of mutations()) fn.mockReset().mockResolvedValue({});
  hooks.view.mockReset().mockImplementation((view: string) =>
    result(view === "logbook" ? [todo("z", { status: "completed", closed_at: "2026-10-17T10:00:00Z" })] : [todo("a"), todo("b"), todo("c")]),
  );
});

afterEach(() => cleanup());

describe("Todos shortcuts: actions in the allowed context", () => {
  it("moves the selection with j, k and the arrow keys, keeping one row tabbable", async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rowOf("a").tabIndex).toBe(0));
    expect([rowOf("b").tabIndex, rowOf("c").tabIndex]).toEqual([-1, -1]);
    focusRow("a");
    await user.keyboard("j");
    expect(rowOf("b")).toHaveFocus();
    await waitFor(() => expect([rowOf("a").tabIndex, rowOf("b").tabIndex]).toEqual([-1, 0]));
    await user.keyboard("{ArrowDown}");
    expect(rowOf("c")).toHaveFocus();
    await user.keyboard("k");
    expect(rowOf("b")).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(rowOf("a")).toHaveFocus();
    noMutation();
  });

  it("opens the detail with Enter on the selected row", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("b");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(search()).toContain("todo=b"));
  });

  it("completes with x, and reopens a closed todo with x", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    await user.keyboard("x");
    expect(hooks.complete).toHaveBeenCalledTimes(1);
    expect(hooks.complete).toHaveBeenCalledWith("a");
    cleanup();
    renderScreen("/todos?view=logbook");
    focusRow("z");
    await user.keyboard("x");
    expect(hooks.reopen).toHaveBeenCalledWith("z");
  });

  it("sets the priority with 1 to 4 (urgent to low)", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    await user.keyboard("1234");
    expect(hooks.priority.mock.calls.map(([arg]) => arg)).toEqual([
      { id: "a", priority: "urgent" },
      { id: "a", priority: "high" },
      { id: "a", priority: "medium" },
      { id: "a", priority: "low" },
    ]);
  });

  it("schedules for today with t and sends to Someday with s", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("b");
    await user.keyboard("t");
    await user.keyboard("s");
    expect(hooks.reschedule.mock.calls.map(([arg]) => arg)).toEqual([
      { id: "b", scheduledFor: TODAY },
      { id: "b", scheduledFor: null },
    ]);
  });

  it("opens the row actions menu (the dates) with m", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    await user.keyboard("m");
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(within(menu).getByRole("menuitem", { name: "Schedule: Tomorrow" })).toBeInTheDocument());
  });

  it("focuses the quick-add with n and the search with /, without typing the key", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    await user.keyboard("n");
    expect(screen.getByRole("textbox", { name: "Quick add todo" })).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Quick add todo" })).toHaveValue("");
    focusRow("a");
    await user.keyboard("/");
    expect(screen.getByRole("textbox", { name: "Search todos" })).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Search todos" })).toHaveValue("");
  });

  it("closes the panel with Escape", async () => {
    const user = userEvent.setup();
    renderScreen("/todos?todo=a");
    expect(search()).toContain("todo=a");
    focusRow("a");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(search()).not.toContain("todo="));
  });

  it("moves the selected row once with Ctrl or Cmd + arrow, with the visible neighbours", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("b");
    await user.keyboard("{Control>}{ArrowUp}{/Control}");
    expect(hooks.move).toHaveBeenCalledTimes(1);
    expect(hooks.move).toHaveBeenCalledWith({ id: "b", beforeId: "a" });
    expect(rowOf("b")).toHaveFocus();
    hooks.move.mockClear();
    await user.keyboard("{Meta>}{ArrowDown}{/Meta}");
    expect(hooks.move).toHaveBeenCalledTimes(1);
    expect(hooks.move).toHaveBeenCalledWith({ id: "b", afterId: "c" });
  });

  it("does nothing at the edge of the list and when reorder is off, but still owns the key on a row", async () => {
    renderScreen();
    focusRow("a");
    expect(fireEvent.keyDown(rowOf("a"), { key: "ArrowUp", ctrlKey: true })).toBe(false);
    expect(hooks.move).not.toHaveBeenCalled();
    cleanup();
    window.localStorage.setItem(TODOS_PREF_KEYS.sort, "priority");
    renderScreen();
    focusRow("b");
    fireEvent.keyDown(rowOf("b"), { key: "ArrowUp", ctrlKey: true });
    expect(hooks.move).not.toHaveBeenCalled();
  });

  it("does not own Mod+arrow when no row has focus", () => {
    renderScreen();
    const rail = screen.getByRole("complementary", { name: "Focus" });
    const button = within(rail).getAllByRole("button")[0]!;
    act(() => button.focus());
    expect(fireEvent.keyDown(button, { key: "ArrowUp", ctrlKey: true })).toBe(true);
  });
});

describe("Todos shortcuts: focus on the drag handle and focus recovery", () => {
  const handleOf = (id: string) => screen.getAllByRole("button", { name: `Reorder Todo ${id}` })[0]!;

  it("acts on the row beside the focused drag handle, and leaves Enter and Space to the handle", async () => {
    const user = userEvent.setup();
    renderScreen();
    act(() => handleOf("b").focus());
    await user.keyboard("j");
    expect(rowOf("c")).toHaveFocus();
    act(() => handleOf("b").focus());
    await user.keyboard("x");
    expect(hooks.complete).toHaveBeenCalledWith("b");
    await user.keyboard("3");
    expect(hooks.priority).toHaveBeenCalledWith({ id: "b", priority: "medium" });
    await user.keyboard("{Control>}{ArrowUp}{/Control}");
    expect(hooks.move).toHaveBeenCalledTimes(1);
    expect(hooks.move).toHaveBeenCalledWith({ id: "b", beforeId: "a" });
    // Enter on the handle is dnd-kit's pick-up key: it must not open the detail. Arrows stay with the drag.
    fireEvent.keyDown(handleOf("b"), { key: "Enter" });
    fireEvent.keyDown(handleOf("b"), { key: "ArrowDown" });
    expect(search()).not.toContain("todo=");
    expect(hooks.complete).toHaveBeenCalledTimes(1);
  });

  it("keeps the shortcuts alive when the focused row leaves the view: the focus goes to its neighbour", async () => {
    const user = userEvent.setup();
    let items = [todo("a"), todo("b"), todo("c")];
    hooks.view.mockImplementation(() => result(items));
    const { refresh } = renderScreen();
    hooks.reschedule.mockImplementation(async () => {
      items = items.filter((item) => item.id !== "b");
      refresh();
    });
    focusRow("b");
    await user.keyboard("s");
    await waitFor(() => expect(document.querySelector('[data-todo-id="b"]')).toBeNull());
    await waitFor(() => expect(rowOf("c")).toHaveFocus());
    await user.keyboard("k");
    expect(rowOf("a")).toHaveFocus();
  });

  it("does not take the focus back after the user moved it elsewhere", async () => {
    const user = userEvent.setup();
    let items = [todo("a"), todo("b")];
    hooks.view.mockImplementation(() => result(items));
    const { refresh } = renderScreen();
    focusRow("b");
    act(() => screen.getByRole("button", { name: "Refresh" }).focus());
    items = [todo("a")];
    refresh();
    await user.keyboard("j");
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveFocus();
  });
});

describe("Todos shortcuts: layouts and portals", () => {
  it("accepts / with Shift and a letter typed with Caps Lock (no Shift)", () => {
    renderScreen();
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "/", shiftKey: true });
    expect(screen.getByRole("textbox", { name: "Search todos" })).toHaveFocus();
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "X" });
    expect(hooks.complete).toHaveBeenCalledWith("a");
  });

  it("ignores a key pressed on a menu item and inside the help dialog", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    await user.keyboard("m");
    const item = await screen.findByRole("menuitem", { name: "Schedule: Tomorrow" });
    expect(fireEvent.keyDown(item, { key: "x" })).toBe(true);
    expect(fireEvent.keyDown(item, { key: "t" })).toBe(true);
    noMutation();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "?", shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    const close = within(dialog).getAllByRole("button", { name: "Close" })[0]!;
    for (const key of ["x", "1", "t", "j"]) fireEvent.keyDown(close, { key });
    fireEvent.keyDown(dialog, { key: "?", shiftKey: true });
    noMutation();
  });
});

describe("Todos shortcuts: the help card", () => {
  it("opens with ? (Shift) and lists the full map", async () => {
    renderScreen();
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "?", shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    const list = within(dialog).getByRole("list", { name: "Shortcuts" });
    for (const what of ["focus the quick-add", "focus the search", "complete or reopen", "schedule for today", "send to Someday (no date)", "move the todo up or down", "show these shortcuts", "close the panel"]) {
      expect(within(list).getByText(what)).toBeInTheDocument();
    }
  });

  it("opens from the Keys card and the card lists the full map", async () => {
    const user = userEvent.setup();
    renderScreen();
    const keys = screen.getByRole("region", { name: "Keys" });
    expect(within(keys).getAllByRole("listitem").length).toBeGreaterThanOrEqual(12);
    expect(within(keys).getByText("focus the quick-add")).toBeInTheDocument();
    await user.click(within(keys).getByRole("button", { name: "Show keyboard shortcuts" }));
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
  });

  it("is reachable from the menu of the touch layout", async () => {
    hooks.mobile = true;
    renderScreen();
    expect(screen.queryByRole("region", { name: "Keys" })).not.toBeInTheDocument();
    // fireEvent: the bottom sheet's drag library reads layout that jsdom does not have on a real pointer sequence.
    fireEvent.click(screen.getByRole("button", { name: /Filters/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Keyboard shortcuts" }));
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts", hidden: true })).toBeInTheDocument();
  });
});

describe("Todos shortcuts: ignored", () => {
  it.each([
    ["an input", "probe text"],
    ["a number input", "probe number"],
    ["a textarea", "probe area"],
    ["a select", "probe select"],
    ["a contenteditable element", "probe editable"],
  ])("ignores every key while focus is in %s", async (_name, label) => {
    renderScreen("/todos", editableSlots);
    const field = screen.getByLabelText(label);
    act(() => field.focus());
    for (const init of [
      { key: "x" },
      { key: "j" },
      { key: "n" },
      { key: "1" },
      { key: "t" },
      { key: "s" },
      { key: "m" },
      { key: "/" },
      { key: "?", shiftKey: true },
      { key: "ArrowUp", ctrlKey: true },
      { key: "Escape" },
    ]) {
      expect(fireEvent.keyDown(field, init), `${label} ${init.key}`).toBe(true);
    }
    expect(field).toHaveFocus();
    expect(helpDialog()).toBeNull();
    noMutation();
  });

  it("ignores keys while a menu is open", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    await user.keyboard("m");
    await screen.findByRole("menu");
    fireEvent.keyDown(rowOf("a"), { key: "x" });
    await user.keyboard("x");
    expect(hooks.complete).not.toHaveBeenCalled();
  });

  it("ignores keys while a dialog is open", async () => {
    renderScreen();
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "?", shiftKey: true });
    await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    fireEvent.keyDown(rowOf("a"), { key: "x" });
    fireEvent.keyDown(rowOf("a"), { key: "1" });
    noMutation();
  });

  it("ignores IME composition", () => {
    renderScreen();
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "x", isComposing: true });
    fireEvent.keyDown(rowOf("a"), { key: "x", keyCode: 229 });
    fireEvent.keyDown(rowOf("a"), { key: "?", shiftKey: true, isComposing: true });
    expect(hooks.complete).not.toHaveBeenCalled();
    expect(helpDialog()).toBeNull();
  });

  it("ignores ? without Shift", () => {
    renderScreen();
    focusRow("a");
    fireEvent.keyDown(rowOf("a"), { key: "?" });
    expect(helpDialog()).toBeNull();
  });

  it("ignores letters with Alt, Shift or Cmd/Ctrl and any other combination", () => {
    renderScreen();
    focusRow("a");
    for (const init of [
      { key: "x", altKey: true },
      { key: "x", ctrlKey: true },
      { key: "x", metaKey: true },
      { key: "X", shiftKey: true },
      { key: "1", altKey: true },
      { key: "t", ctrlKey: true },
      { key: "n", metaKey: true },
      { key: "ArrowUp", altKey: true, ctrlKey: true },
      { key: "ArrowUp", ctrlKey: true, shiftKey: true },
      { key: "ArrowDown", altKey: true },
      { key: "ArrowDown", ctrlKey: true, metaKey: true },
      { key: "?", shiftKey: true, ctrlKey: true },
    ]) {
      fireEvent.keyDown(rowOf("a"), init);
    }
    noMutation();
    expect(helpDialog()).toBeNull();
    expect(rowOf("a")).toHaveFocus();
  });

  it("ignores key repeat for the actions", () => {
    renderScreen();
    focusRow("b");
    for (const key of ["x", "1", "t", "s"]) fireEvent.keyDown(rowOf("b"), { key, repeat: true });
    fireEvent.keyDown(rowOf("b"), { key: "ArrowUp", ctrlKey: true, repeat: true });
    noMutation();
  });

  it("leaves Escape to a drag in progress: the panel stays open", async () => {
    renderScreen("/todos?todo=a");
    const handle = screen.getAllByRole("button", { name: "Reorder Todo a" })[0]!;
    act(() => handle.focus());
    fireEvent.keyDown(handle, { code: "Space", key: " " });
    await waitFor(() => expect(document.querySelector('li[data-state="dragging"]')).not.toBeNull());
    fireEvent.keyDown(handle, { code: "Escape", key: "Escape" });
    await waitFor(() => expect(document.querySelector('li[data-state="dragging"]')).toBeNull());
    expect(search()).toContain("todo=a");
  });

  it("does nothing for a keydown outside the region (body, header, hero)", async () => {
    const user = userEvent.setup();
    renderScreen("/todos?todo=a");
    focusRow("a");
    for (const init of [{ key: "x" }, { key: "1" }, { key: "t" }, { key: "j" }, { key: "Escape" }, { key: "?", shiftKey: true }, { key: "n" }]) {
      fireEvent.keyDown(document.body, init);
    }
    const refresh = screen.getByRole("button", { name: "Refresh" });
    act(() => refresh.focus());
    await user.keyboard("xjn?{Escape}");
    expect(refresh).toHaveFocus();
    expect(helpDialog()).toBeNull();
    expect(search()).toContain("todo=a");
    noMutation();
  });
});

describe("Todos shortcuts and the global palette (AC-07, D-04)", () => {
  it("opens the real palette with Ctrl+K and Cmd+K on a focused row, never prevented by the Todos handler", async () => {
    const user = userEvent.setup();
    renderScreen();
    focusRow("a");
    const seen: boolean[] = [];
    const spy = (event: KeyboardEvent) => seen.push(event.defaultPrevented);
    // document listeners run after the React root handler and before the palette's window listener.
    document.addEventListener("keydown", spy);
    await user.keyboard("{Control>}k{/Control}");
    expect(paletteStore.getState().open).toBe(true);
    paletteStore.reset();
    await user.keyboard("{Meta>}k{/Meta}");
    expect(paletteStore.getState().open).toBe(true);
    document.removeEventListener("keydown", spy);
    expect(seen).toHaveLength(4); // Control, k, Meta, k
    expect(seen.every((prevented) => !prevented)).toBe(true);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    noMutation();
  });

  it("does not bind the KB hotkeys (Cmd/Ctrl+/ and Alt+N)", () => {
    renderScreen();
    focusRow("a");
    const before = document.activeElement;
    for (const init of [{ key: "/", ctrlKey: true }, { key: "/", metaKey: true }, { key: "n", altKey: true }, { key: "N", altKey: true, code: "KeyN" }]) {
      expect(fireEvent.keyDown(rowOf("a"), init)).toBe(true);
    }
    expect(document.activeElement).toBe(before);
    expect(helpDialog()).toBeNull();
    noMutation();
  });
});
