import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { TodosScreen } from "../TodosScreen";
import { TODOS_PREF_KEYS } from "../use-todos-prefs";

const hooks = vi.hoisted(() => ({
  counts: vi.fn(),
  refetchCounts: vi.fn(),
  view: vi.fn(),
  status: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("../data/use-todo-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/use-todo-queries")>();
  return {
    ...actual,
    useTodoUserId: () => "u1",
    useTodoCounts: (options?: { live?: boolean }) => {
      hooks.counts(options);
      return { counts: undefined, refetch: hooks.refetchCounts };
    },
    useTodoView: hooks.view,
    useTodosByStatus: hooks.status,
  };
});

function result(): UseTodoViewResult {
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
  };
}

const originalMatchMedia = window.matchMedia;
/** jsdom has no layout: answer the md breakpoint query explicitly (desktop = md and up). */
function setViewport(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function renderScreen(url = "/todos") {
  return renderWithProviders(<TodosScreen />, { routerProps: { initialEntries: [url] } });
}

const searchBox = () => screen.getByRole("textbox", { name: "Search todos" });
const typeSearch = (value: string) => fireEvent.change(searchBox(), { target: { value } });
const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

beforeEach(() => {
  setViewport(true);
  window.localStorage.clear();
  hooks.counts.mockReset();
  hooks.refetchCounts.mockReset().mockResolvedValue(undefined);
  hooks.view.mockReset().mockReturnValue(result());
  hooks.status.mockReset().mockReturnValue(result());
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  vi.useRealTimers();
});

describe("Todos search", () => {
  it("sends the search to the view only after 250 ms without typing", () => {
    vi.useFakeTimers();
    renderScreen();
    hooks.view.mockClear();
    typeSearch("zzz");
    advance(249);
    expect(hooks.view).not.toHaveBeenCalledWith("today", { q: "zzz" });
    advance(1);
    expect(hooks.view).toHaveBeenLastCalledWith("today", { q: "zzz" });
  });

  it("coalesces rapid typing into one request-driving change", () => {
    vi.useFakeTimers();
    renderScreen();
    typeSearch("a");
    advance(200);
    typeSearch("ab");
    advance(200);
    typeSearch("abc");
    advance(249);
    expect(hooks.view).not.toHaveBeenCalledWith("today", expect.objectContaining({ q: expect.any(String) }));
    advance(1);
    expect(hooks.view).toHaveBeenLastCalledWith("today", { q: "abc" });
    const queries = hooks.view.mock.calls.map((c) => (c[1] as { q?: string }).q).filter((q) => q !== undefined);
    expect(new Set(queries)).toEqual(new Set(["abc"]));
  });

  it("clears the search through Clear filters in the empty state", async () => {
    vi.useFakeTimers();
    renderScreen();
    typeSearch("zzz");
    advance(250);
    vi.useRealTimers();
    await userEvent.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(searchBox()).toHaveValue("");
    expect(hooks.view).toHaveBeenLastCalledWith("today", {});
  });
});

describe("Todos clear during debounce", () => {
  it("drops a pending search when Clear filters is pressed inside the 250 ms window", () => {
    vi.useFakeTimers();
    renderScreen();
    fireEvent.click(within(screen.getByRole("group", { name: "Priority" })).getByRole("button", { name: "High" }));
    typeSearch("a");
    advance(100);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    advance(300);
    expect(hooks.view).toHaveBeenLastCalledWith("today", {});
    expect(searchBox()).toHaveValue("");
  });
});

describe("Todos filters to the view", () => {
  it("maps priority, category, search and sort to the view and status filters", async () => {
    window.localStorage.setItem(TODOS_PREF_KEYS.sort, "date");
    renderScreen();
    const priority = screen.getByRole("group", { name: "Priority" });
    await userEvent.click(within(priority).getByRole("button", { name: "High" }));
    expect(hooks.view).toHaveBeenLastCalledWith("today", { priority: "high", sort: "date" });
    await userEvent.click(screen.getByRole("button", { name: "Category: Any" }));
    await userEvent.click(await screen.findByRole("option", { name: "Study" }));
    expect(hooks.view).toHaveBeenLastCalledWith("today", { priority: "high", category: "study", sort: "date" });
    fireEvent.change(searchBox(), { target: { value: "zzz" } });
    await waitFor(() =>
      expect(hooks.view).toHaveBeenLastCalledWith("today", { q: "zzz", priority: "high", category: "study", sort: "date" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(hooks.status).toHaveBeenCalledWith("pending", { search: "zzz", priority: "high", category: "study" });
  });

  it("offers the 8 categories", async () => {
    renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "Category: Any" }));
    const list = await screen.findByRole("listbox", { name: "Category" });
    const names = within(list).getAllByRole("option").map((o) => o.textContent);
    expect(names).toEqual(["Any", "Work", "Personal", "Study", "Health", "Finance", "Shopping", "Travel", "Other"]);
  });

  it("toggles the priority chip off and All clears it", async () => {
    renderScreen();
    const priority = screen.getByRole("group", { name: "Priority" });
    expect(within(priority).getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(priority).getByRole("button", { name: "Urgent" }));
    expect(within(priority).getByRole("button", { name: "Urgent" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(priority).getByRole("button", { name: "Low" }));
    expect(hooks.view).toHaveBeenLastCalledWith("today", { priority: "low" });
    await userEvent.click(within(priority).getByRole("button", { name: "All" }));
    expect(hooks.view).toHaveBeenLastCalledWith("today", {});
  });
});

describe("Todos filters on phones", () => {
  it("keeps search and category behind the FilterBar Filters button below md", () => {
    setViewport(false);
    renderScreen();
    expect(screen.getByRole("button", { name: /^Filters/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Category: Any" })).not.toBeInTheDocument();
    expect(searchBox()).toBeInTheDocument();
  });
});

describe("Todos sort and density", () => {
  it("defaults to manual order and labels the other sorts as not manual", async () => {
    renderScreen();
    const sort = screen.getByRole("combobox", { name: "Sort" });
    expect(sort).toHaveValue("manual");
    expect(within(sort).getByRole("option", { name: "Manual order" })).toBeInTheDocument();
    for (const name of ["Priority (not manual)", "Date (not manual)", "Created (not manual)", "Title (not manual)"]) {
      expect(within(sort).getByRole("option", { name })).toBeInTheDocument();
    }
    expect(hooks.view).toHaveBeenLastCalledWith("today", {});
    await userEvent.selectOptions(sort, "title");
    expect(hooks.view).toHaveBeenLastCalledWith("today", { sort: "title" });
    expect(window.localStorage.getItem(TODOS_PREF_KEYS.sort)).toBe("title");
  });

  it("has no sort control in the Board layout, which ignores non-manual sorts", async () => {
    renderScreen();
    expect(screen.getByRole("combobox", { name: "Sort" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(screen.queryByRole("combobox", { name: "Sort" })).not.toBeInTheDocument();
  });

  it("has no sort control in the Logbook", () => {
    renderScreen("/todos?view=logbook");
    expect(screen.queryByRole("combobox", { name: "Sort" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Density" })).toBeInTheDocument();
  });

  it("persists the density and restores it", async () => {
    const first = renderScreen();
    const density = () => screen.getByRole("group", { name: "Density" });
    expect(within(density()).getByRole("button", { name: "Normal" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(density()).getByRole("button", { name: "Compact" }));
    expect(window.localStorage.getItem(TODOS_PREF_KEYS.density)).toBe("compact");
    first.unmount();
    renderScreen();
    expect(within(density()).getByRole("button", { name: "Compact" })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("Todos live preference", () => {
  it("passes the live preference to useTodoCounts", async () => {
    renderScreen();
    expect(hooks.counts).toHaveBeenLastCalledWith({ live: true });
    await userEvent.click(screen.getByRole("button", { name: "live · 1m" }));
    expect(hooks.counts).toHaveBeenLastCalledWith({ live: false });
  });
});
