import fs from "node:fs";
import path from "node:path";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";

import { renderWithProviders } from "@/test/render";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { TodosScreen, type TodosSlots } from "../TodosScreen";
import { TODOS_PREF_KEYS } from "../use-todos-prefs";

const state = vi.hoisted(() => ({
  mobile: true,
  calls: 0,
  counts: undefined as unknown,
  view: vi.fn(),
  status: vi.fn(),
  refetch: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => {
    state.calls += 1;
    return state.mobile;
  },
}));
vi.mock("../data/use-todo-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/use-todo-queries")>();
  return {
    ...actual,
    useTodoUserId: () => "u1",
    useTodoCounts: () => ({ counts: state.counts, refetch: state.refetch }),
    useTodoView: state.view,
    useTodosByStatus: state.status,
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

function Probe() {
  const { search } = useLocation();
  return <span data-testid="search">{search}</span>;
}

const slots: TodosSlots = { detail: () => null, rail: () => <aside aria-label="Focus">rail</aside> };

function renderScreen(url = "/todos") {
  return renderWithProviders(
    <ConfirmProvider>
      <TodosScreen slots={slots} />
      <Probe />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [url] } },
  );
}

const here = path.dirname(new URL(import.meta.url).pathname);
const read = (file: string) => fs.readFileSync(path.join(here, "..", file), "utf8");

beforeEach(() => {
  window.localStorage.clear();
  state.mobile = true;
  state.calls = 0;
  state.counts = { today: { total: 3 }, upcoming: 5, someday: 2, logbook: 9 };
  state.refetch.mockReset().mockResolvedValue(undefined);
  state.view.mockReset().mockReturnValue(result());
  state.status.mockReset().mockReturnValue(result());
});

describe("Todos mobile layout", () => {
  it("chooses the mobile chrome with the shell hook and keeps the desktop chrome otherwise", () => {
    const { unmount } = renderScreen();
    expect(state.calls).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { level: 1, name: "todos" })).toHaveTextContent("todos_");
    expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Todo filters" })).not.toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "Todo views" })).toHaveClass("overflow-x-auto");
    unmount();
    state.mobile = false;
    renderScreen();
    expect(screen.getByRole("tablist", { name: "Todo views" })).not.toHaveClass("overflow-x-auto");
    expect(screen.getByRole("group", { name: "Todo filters" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New todo" })).not.toHaveClass("fixed");
  });

  it("shows the view pills with counts and updates ?view when one is chosen", async () => {
    renderScreen();
    const tabs = screen.getByRole("tablist", { name: "Todo views" });
    expect(tabs).toHaveClass("overflow-x-auto");
    expect(within(tabs).getByRole("tab", { name: "Today 3" })).toHaveAttribute("aria-selected", "true");
    expect(within(tabs).getByRole("tab", { name: "Upcoming 5" })).toBeInTheDocument();
    expect(within(tabs).getByRole("tab", { name: "Someday 2" })).toBeInTheDocument();
    expect(within(tabs).getByRole("tab", { name: "Logbook 9" })).toBeInTheDocument();
    await userEvent.click(within(tabs).getByRole("tab", { name: "Logbook 9" }));
    await waitFor(() => expect(screen.getByTestId("search")).toHaveTextContent("view=logbook"));
  });

  it("opens the Filters sheet, applies the search after the 250 ms debounce and closes with Done", async () => {
    renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "Filters" }));
    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Search todos" }), { target: { value: "zzz" } });
    expect(state.view).not.toHaveBeenCalledWith("today", expect.objectContaining({ q: "zzz" }));
    await waitFor(() => expect(state.view).toHaveBeenCalledWith("today", expect.objectContaining({ q: "zzz" })), { timeout: 2000 });
    expect(within(dialog).getByRole("group", { name: "Priority" })).toBeInTheDocument();
    expect(within(dialog).getByRole("group", { name: "Density" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Search todos" })).toHaveValue(""));
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    // vaul keeps the node until its exit animation ends (never in jsdom): the state proves the close.
    await waitFor(() => expect(dialog).toHaveAttribute("data-state", "closed"));
  });

  it("keeps the quick-add sticky under the header", () => {
    renderScreen();
    const input = screen.getByRole("textbox", { name: "Quick add todo" });
    expect(input.closest(".sticky")).not.toBeNull();
    expect(input.closest(".sticky")).toHaveClass("top-ay-0", "lg:static");
  });

  it("keeps the List/Board switch reachable and switches to the Board", async () => {
    renderScreen();
    const layout = screen.getByRole("group", { name: "Layout" });
    await userEvent.click(within(layout).getByRole("button", { name: "Board" }));
    expect(window.localStorage.getItem(TODOS_PREF_KEYS.layout)).toContain("board");
    expect(screen.getByRole("region", { name: "Board" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Today 3" })).toHaveAttribute("aria-selected", "false");
  });

  it("keeps the live toggle and refresh reachable", async () => {
    renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "live · 1m" }));
    expect(screen.getByRole("button", { name: "paused" })).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(state.refetch).toHaveBeenCalled());
  });

  it("opens the composer from the floating New todo button, above the tab bar", async () => {
    renderScreen();
    const add = screen.getByRole("button", { name: "New todo" });
    // Landscape: the right gap is max(16px, right inset) so the button clears the notch side (ALY-272.6, AC-13).
    expect(add).toHaveClass("fixed", "bottom-ay-dock-clear", "right-ay-inset-right");
    expect(add).not.toHaveClass("right-ay-16");
    await userEvent.click(add);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("renders no right rail on the mobile shell by default and never scrolls the page sideways", () => {
    renderScreen();
    const rail = fs.readFileSync(path.join(here, "..", "rail", "TodosRail.tsx"), "utf8");
    expect(rail).toContain("useIsMobile");
    const page = screen.getByRole("heading", { level: 1 }).closest("header")!.parentElement!;
    expect(page).toHaveClass("overflow-x-clip", "max-w-full", "pb-ay-dock-clear");
    expect(read("TodosMobile.tsx")).not.toMatch(/\bpx\b|\[[0-9]/);
  });
});
