import fs from "node:fs";
import path from "node:path";
import { AxiosError, type AxiosResponse } from "axios";
import { renderHook, act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TodoItem } from "@/services/todo.service";
import { renderWithProviders } from "@/test/render";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { TODOS_PREF_KEYS, useTodosPrefs } from "../use-todos-prefs";
import { TodosScreen, type TodosSlots } from "../TodosScreen";

const hooks = vi.hoisted(() => ({
  mounts: { counts: 0 },
  refetchCounts: vi.fn(),
  counts: undefined as unknown,
  view: vi.fn(),
  status: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("../data/use-todo-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/use-todo-queries")>();
  return {
    ...actual,
    useTodoUserId: () => "u1",
    useTodoCounts: () => {
      useEffect(() => {
        hooks.mounts.counts += 1;
        return () => {
          hooks.mounts.counts -= 1;
        };
      }, []);
      return { counts: hooks.counts, refetch: hooks.refetchCounts };
    },
    useTodoView: hooks.view,
    useTodosByStatus: hooks.status,
  };
});

function todo(id: string, title: string): TodoItem {
  return { id, title } as TodoItem;
}

function result(partial: Partial<UseTodoViewResult> = {}): UseTodoViewResult {
  return {
    items: [],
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

function serverError(message: string): AxiosError {
  const config = { url: "/api/todo-items", method: "get" } as never;
  const response = {
    status: 422,
    data: { requestId: "req-1", error: { statusCode: 422, message: { code: "TODOS_TEST_CODE", message } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

function Probe() {
  const { search } = useLocation();
  return <span data-testid="search">{search}</span>;
}

/** Test slot: a control that sets a search filter, plus a way to read it back. */
const filterSlots: TodosSlots = {
  filters: (ctx) => (
    <div>
      <button type="button" onClick={() => ctx.setFilters({ ...ctx.filters, search: "zzz" })}>
        set filter
      </button>
      <span data-testid="filters-active">{String(ctx.filtersActive)}</span>
    </div>
  ),
};

function renderScreen(url = "/todos", slots?: TodosSlots) {
  return renderWithProviders(
    <>
      <TodosScreen slots={slots} />
      <Probe />
    </>,
    { routerProps: { initialEntries: [url] } },
  );
}

const search = () => screen.getByTestId("search").textContent;

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
  hooks.mounts.counts = 0;
  hooks.counts = undefined;
  hooks.refetchCounts.mockReset().mockResolvedValue(undefined);
  hooks.view.mockReset().mockReturnValue(result());
  hooks.status.mockReset().mockReturnValue(result());
});

describe("Todos screen shell", () => {
  it("shows the header, the title and the layout, live and refresh controls", () => {
    renderScreen();
    expect(screen.getByText("$ me / todos")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "todos" })).toHaveTextContent("todos_");
    expect(screen.getByRole("button", { name: "live · 1m" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    const layout = screen.getByRole("group", { name: "Layout" });
    expect(within(layout).getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    expect(within(layout).getByRole("button", { name: "Board" })).toHaveAttribute("aria-pressed", "false");
  });

  it("has no share or assign control and sends no user or team argument", () => {
    renderScreen();
    expect(screen.queryByText(/share|assign/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /share|assign/i })).not.toBeInTheDocument();
    expect(hooks.view).toHaveBeenCalledWith("today", {});
  });
});

describe("Todos URL state", () => {
  it("opens Today when ?view is missing or invalid", () => {
    const first = renderScreen("/todos");
    expect(screen.getByRole("tab", { name: /^Today/ })).toHaveAttribute("aria-selected", "true");
    first.unmount();
    renderScreen("/todos?view=nonsense");
    expect(screen.getByRole("tab", { name: /^Today/ })).toHaveAttribute("aria-selected", "true");
    expect(hooks.view).toHaveBeenLastCalledWith("today", {});
  });

  it("opens the view named by ?view and writes it when a tab is chosen, keeping ?todo", async () => {
    renderScreen("/todos?view=logbook&todo=abc");
    expect(screen.getByRole("tab", { name: /^Logbook/ })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: /^Upcoming/ }));
    expect(screen.getByRole("tab", { name: /^Upcoming/ })).toHaveAttribute("aria-selected", "true");
    expect(new URLSearchParams(search() ?? "").get("view")).toBe("upcoming");
    expect(new URLSearchParams(search() ?? "").get("todo")).toBe("abc");
  });

  it("shows the counts of the four views on the tabs", () => {
    hooks.counts = {
      today: { total: 7, overdue: 1, now: 2, later: 4, closed_today: 0 },
      upcoming: 3,
      someday: 5,
      logbook: 11,
      version: "v1",
    };
    renderScreen();
    expect(screen.getByRole("tab", { name: "Today 7" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Upcoming 3" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Someday 5" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Logbook 11" })).toBeInTheDocument();
  });

  it("mounts useTodoCounts once, only in the screen", async () => {
    renderScreen();
    expect(hooks.mounts.counts).toBe(1);
    await userEvent.click(screen.getByRole("tab", { name: /^Someday/ }));
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(hooks.mounts.counts).toBe(1);
    const dir = path.resolve(import.meta.dirname, "..");
    const files = fs
      .readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__") && !f.startsWith("data/"));
    const mounters = files.filter((f) => /\buseTodoCounts\b/.test(fs.readFileSync(path.join(dir, f), "utf8")));
    expect(mounters).toEqual(["TodosScreen.tsx"]);
  });

  it("refreshes the counts and the views when Refresh is pressed", async () => {
    renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(hooks.refetchCounts).toHaveBeenCalledTimes(1);
  });
});

describe("Todos preferences", () => {
  it("uses safe defaults when nothing is stored", () => {
    renderScreen();
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "live · 1m" })).toBeInTheDocument();
    expect(hooks.view).toHaveBeenCalledWith("today", {});
  });

  it("persists layout and live under the allye:todos keys", async () => {
    renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    await userEvent.click(screen.getByRole("button", { name: "live · 1m" }));
    expect(window.localStorage.getItem("allye:todos:layout")).toBe("board");
    expect(window.localStorage.getItem("allye:todos:live")).toBe("false");
    expect(screen.getByRole("button", { name: "paused" })).toHaveAttribute("aria-pressed", "false");
  });

  it("restores stored preferences and passes the sort to the views but not to the Logbook", () => {
    window.localStorage.setItem(TODOS_PREF_KEYS.live, "false");
    window.localStorage.setItem(TODOS_PREF_KEYS.sort, "priority");
    const first = renderScreen("/todos");
    expect(screen.getByRole("button", { name: "paused" })).toBeInTheDocument();
    expect(hooks.view).toHaveBeenLastCalledWith("today", { sort: "priority" });
    first.unmount();
    // The rail always reads Today and renders after the view; it is left out so the last call is the Logbook's.
    renderScreen("/todos?view=logbook", { rail: () => null });
    expect(hooks.view).toHaveBeenLastCalledWith("logbook", {});
  });

  it("falls back to the defaults for invalid stored values", () => {
    window.localStorage.setItem(TODOS_PREF_KEYS.layout, "grid");
    window.localStorage.setItem(TODOS_PREF_KEYS.live, "maybe");
    window.localStorage.setItem(TODOS_PREF_KEYS.sort, "random");
    window.localStorage.setItem(TODOS_PREF_KEYS.density, "huge");
    renderScreen();
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "live · 1m" })).toBeInTheDocument();
    expect(hooks.view).toHaveBeenLastCalledWith("today", {});
  });

  it("keeps working when the storage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    renderScreen();
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(screen.getByRole("button", { name: "Board" })).toHaveAttribute("aria-pressed", "true");
  });

  it("persists density and sort per browser and restores them", () => {
    const first = renderHook(() => useTodosPrefs());
    act(() => {
      first.result.current.setDensity("comfortable");
      first.result.current.setSort("title");
    });
    expect(window.localStorage.getItem("allye:todos:density")).toBe("comfortable");
    expect(window.localStorage.getItem("allye:todos:sort")).toBe("title");
    first.unmount();
    const second = renderHook(() => useTodosPrefs());
    expect(second.result.current.density).toBe("comfortable");
    expect(second.result.current.sort).toBe("title");
  });

  it("returns to the list layout when a view tab is chosen on the Board", async () => {
    window.localStorage.setItem(TODOS_PREF_KEYS.layout, "board");
    renderScreen();
    expect(screen.getByRole("button", { name: "Board" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("tab", { name: /^Someday/ }));
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem("allye:todos:layout")).toBe("list");
  });
});

const EMPTY_COPY = {
  today: ["Nothing planned.", "Add a todo above."],
  upcoming: ["Nothing scheduled."],
  someday: ["Parked ideas live here."],
  logbook: ["Closed todos will appear here."],
  board: ["Nothing on the board.", "Add a todo above."],
} as const;

type MatrixView = keyof typeof EMPTY_COPY;

/** The four states of one view (the 16-case matrix is the four list views plus the Board, four states each). */
async function runMatrix(view: MatrixView) {
  const board = view === "board";
  const mock = board ? hooks.status : hooks.view;
  const url = board ? "/todos" : `/todos?view=${view}`;
  if (board) window.localStorage.setItem(TODOS_PREF_KEYS.layout, "board");

  // loading
  mock.mockReturnValue(result({ isLoading: true }));
  let ui = renderScreen(url, filterSlots);
  expect(screen.getByRole("status", { name: board ? "Loading board" : `Loading ${view}` })).toHaveAttribute("data-state", "loading");
  ui.unmount();

  // empty
  mock.mockReturnValue(result());
  ui = renderScreen(url, filterSlots);
  for (const text of EMPTY_COPY[view]) expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();
  ui.unmount();

  // error with the server message and Retry
  const retry = vi.fn();
  mock.mockReturnValue(result({ isError: true, error: serverError("Todos exploded"), retry }));
  ui = renderScreen(url, filterSlots);
  expect(screen.getByRole("alert")).toHaveTextContent("Todos exploded");
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalled();
  ui.unmount();

  // filtered-empty offers Clear filters, which clears them
  mock.mockReturnValue(result());
  ui = renderScreen(url, filterSlots);
  await userEvent.click(screen.getByRole("button", { name: "set filter" }));
  expect(screen.getByTestId("filters-active")).toHaveTextContent("true");
  await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByTestId("filters-active")).toHaveTextContent("false");
  expect(screen.getByText(EMPTY_COPY[view][0])).toBeInTheDocument();
  ui.unmount();
}

describe("Todos state matrix", () => {
  it("Today renders loading, empty, error and filtered-empty states", async () => {
    await runMatrix("today");
  });

  it("Upcoming renders loading, empty, error and filtered-empty states", async () => {
    await runMatrix("upcoming");
  });

  it("Someday renders loading, empty, error and filtered-empty states", async () => {
    await runMatrix("someday");
  });

  it("Logbook renders loading, empty, error and filtered-empty states", async () => {
    await runMatrix("logbook");
  });

  it("Board renders loading, empty, error and filtered-empty states", async () => {
    await runMatrix("board");
  });

  it("keeps the stale data visible when a refetch fails after data was loaded", async () => {
    const retry = vi.fn();
    hooks.view.mockReturnValue(
      result({ items: [{ ...todo("a", "Write the report"), status: "in_progress", priority: "medium", tags: [] }], isError: true, error: serverError("Refresh failed"), retry }),
    );
    // The rail would list the same todo again; it has its own tests.
    renderScreen("/todos", { rail: () => null });
    expect(screen.getByText("Write the report")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalled();
  });

  it("keeps the stale Board data visible when one column refetch fails", () => {
    window.localStorage.setItem(TODOS_PREF_KEYS.layout, "board");
    hooks.status
      .mockReturnValueOnce(result({ items: [todo("a", "Card one")] }))
      .mockReturnValueOnce(result({ isError: true, error: serverError("Column failed") }))
      .mockReturnValue(result());
    renderScreen();
    expect(screen.getByText("Card one")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Column failed");
  });
});
