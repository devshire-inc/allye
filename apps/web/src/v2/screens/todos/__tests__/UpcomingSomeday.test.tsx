import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TodoItem } from "@/services/todo.service";

import type { UseTodoViewResult } from "../data/use-todo-queries";
import { nextWeekDate } from "../views/next-week";
import { NO_FILTERS, type TodosViewContext } from "../todos-types";
import { SomedayView } from "../views/SomedayView";
import { UpcomingView } from "../views/UpcomingView";

const TODAY = "2026-10-18"; // a Sunday

const hooks = vi.hoisted(() => ({ view: vi.fn(), reschedule: vi.fn(), notifyError: vi.fn() }));

vi.mock("../data/use-todo-queries", () => ({ useTodoView: hooks.view }));
vi.mock("../data/use-local-today", () => ({ useLocalToday: () => ({ today: "2026-10-18", utcOffset: 0 }) }));
vi.mock("../data/use-todo-mutations", () => ({ useRescheduleTodo: () => ({ mutateAsync: hooks.reschedule }), useMoveTodo: () => ({ mutateAsync: vi.fn() }) }));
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
    scheduled_for: null,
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
    view: "upcoming",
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

beforeEach(() => {
  hooks.view.mockReset();
  hooks.reschedule.mockReset().mockResolvedValue(undefined);
  hooks.notifyError.mockReset();
});

const UPCOMING = [
  todo("t1", { title: "Review PRs", scheduled_for: "2026-10-19" }),
  todo("t2", { title: "Write spec", scheduled_for: "2026-10-19" }),
  todo("t3", { title: "Plan sprint", scheduled_for: "2026-10-22" }),
  todo("t4", { title: "Pay taxes", scheduled_for: "2026-10-28", priority: "high" }),
  todo("t5", { title: "Beyond the month", scheduled_for: "2026-12-01" }),
];

function renderUpcoming(items: TodoItem[] = UPCOMING, ctx = makeCtx(), partial: Partial<UseTodoViewResult> = {}) {
  hooks.view.mockReturnValue(result(items, partial));
  return { ctx, ...render(<UpcomingView ctx={ctx} />) };
}

describe("UpcomingView", () => {
  it("reads the upcoming view with the screen filters", () => {
    const ctx = makeCtx({ viewFilters: { q: "pr" } });
    renderUpcoming(UPCOMING, ctx);
    expect(hooks.view).toHaveBeenCalledWith("upcoming", { q: "pr" });
  });

  it("shows 7 days after today in order with today marked", () => {
    renderUpcoming();
    const days = within(screen.getByRole("list", { name: "Next 7 days" })).getAllByRole("listitem").filter((li) => li.hasAttribute("data-date"));
    expect(days.map((d) => d.getAttribute("data-date"))).toEqual([
      "2026-10-19",
      "2026-10-20",
      "2026-10-21",
      "2026-10-22",
      "2026-10-23",
      "2026-10-24",
      "2026-10-25",
    ]);
    expect(days[0]).toHaveTextContent("MON");
    const marker = screen.getByRole("button", { name: /^Today · SUN Oct 18/ });
    expect(marker).toHaveAttribute("aria-current", "date");
  });

  it("opens the detail from a day chip", async () => {
    const { ctx } = renderUpcoming();
    await userEvent.click(within(screen.getByRole("list", { name: "Next 7 days" })).getByRole("button", { name: "Open Plan sprint" }));
    expect(ctx.setOpenTodoId).toHaveBeenCalledWith("t3");
  });

  it("puts the chips on their day and nothing from beyond the strip", () => {
    renderUpcoming();
    const monday = screen.getByRole("list", { name: "Next 7 days" }).querySelector('[data-date="2026-10-19"]') as HTMLElement;
    expect(within(monday).getAllByRole("button", { name: /^Open / })).toHaveLength(2);
    expect(within(screen.getByRole("list", { name: "Next 7 days" })).queryByText("Pay taxes")).toBeNull();
  });

  it("passes the day's ISO date to the new-todo intent from the plus button", async () => {
    const { ctx } = renderUpcoming();
    await userEvent.click(screen.getByRole("button", { name: "Add a todo on Oct 21" }));
    expect(ctx.requestNewTodo).toHaveBeenCalledTimes(1);
    expect(ctx.requestNewTodo).toHaveBeenCalledWith("2026-10-21");
  });

  it("lists the later-this-month todos after the strip and opens them", async () => {
    const { ctx } = renderUpcoming();
    const later = screen.getByRole("region", { name: "Later this month" });
    const rows = within(later).getAllByRole("button");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Oct 28");
    expect(rows[0]).toHaveTextContent("Pay taxes");
    await userEvent.click(rows[0]);
    expect(ctx.setOpenTodoId).toHaveBeenCalledWith("t4");
    expect(screen.queryByText("Beyond the month")).toBeNull();
  });

  it("omits the later list when nothing falls in it", () => {
    renderUpcoming([UPCOMING[0]]);
    expect(screen.queryByRole("region", { name: "Later this month" })).toBeNull();
  });

  it("renders titles with markup as text", () => {
    renderUpcoming([todo("x", { title: "<img src=x onerror=alert(1)>", scheduled_for: "2026-10-20" })]);
    expect(screen.getByRole("button", { name: "Open <img src=x onerror=alert(1)>" })).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
  });

  it("jumps to Today from the today marker", async () => {
    const { ctx } = renderUpcoming();
    await userEvent.click(screen.getByRole("button", { name: /^Today · / }));
    expect(ctx.setView).toHaveBeenCalledWith("today");
  });

  it("shows the empty state and loads more when the view has another page", async () => {
    const loadMore = vi.fn();
    const { unmount } = renderUpcoming([], makeCtx());
    expect(screen.getByText("Nothing scheduled.")).toBeInTheDocument();
    unmount();
    renderUpcoming(UPCOMING, makeCtx(), { hasMore: true, loadMore });
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(loadMore).toHaveBeenCalledTimes(1);
  });
});

const PARKED = [
  todo("s1", { title: "Try the new theme", priority: "low", tags: ["ui", "later"] }),
  todo("s2", { title: "Write the blog post", priority: "high" }),
];

function renderSomeday(ctx = makeCtx({ view: "someday" })) {
  hooks.view.mockReturnValue(result(PARKED));
  return { ctx, ...render(<SomedayView ctx={ctx} />) };
}

async function openMenu(title: string) {
  await userEvent.click(screen.getByRole("button", { name: `Schedule ${title}` }));
  return screen.findByRole("dialog", { name: `Schedule ${title}` });
}

describe("SomedayView", () => {
  it("renders dashed cards with title, priority and tags as text", () => {
    renderSomeday();
    const card = document.querySelector('[data-todo-id="s1"]') as HTMLElement;
    expect(card.className).toContain("border-dashed");
    expect(card.className).toContain("border-ay-b2");
    expect(within(card).getByText("Try the new theme")).toBeInTheDocument();
    expect(within(card).getByText("Low")).toBeInTheDocument();
    expect(within(card).getByText("#ui")).toBeInTheDocument();
    expect(within(card).getByText("#later")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Schedule / })).toHaveLength(2);
  });

  it("opens the detail when a card is clicked", async () => {
    const { ctx } = renderSomeday();
    await userEvent.click(screen.getByRole("button", { name: "Open Write the blog post" }));
    expect(ctx.setOpenTodoId).toHaveBeenCalledWith("s2");
  });

  it("offers Today, Tomorrow, Next week and a date in the schedule menu", async () => {
    renderSomeday();
    const menu = await openMenu("Try the new theme");
    expect(within(menu).getAllByRole("button").map((b) => b.textContent)).toEqual(["Today", "Tomorrow", "Next week"]);
    expect(within(menu).getByLabelText("Pick date")).toHaveAttribute("min", TODAY);
  });

  it.each([
    ["Today", "2026-10-18"],
    ["Tomorrow", "2026-10-19"],
    ["Next week", "2026-10-19"],
  ])("schedules with the %s option", async (name, date) => {
    renderSomeday();
    const menu = await openMenu("Try the new theme");
    await userEvent.click(within(menu).getByRole("button", { name }));
    expect(hooks.reschedule).toHaveBeenCalledWith({ id: "s1", scheduledFor: date });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("schedules with the picked date", async () => {
    renderSomeday();
    const menu = await openMenu("Write the blog post");
    fireEvent.change(within(menu).getByLabelText("Pick date"), { target: { value: "2026-11-03" } });
    expect(hooks.reschedule).toHaveBeenCalledWith({ id: "s2", scheduledFor: "2026-11-03" });
  });

  it("refuses a past date and keeps the menu open", async () => {
    renderSomeday();
    const menu = await openMenu("Write the blog post");
    fireEvent.change(within(menu).getByLabelText("Pick date"), { target: { value: "2026-10-17" } });
    expect(hooks.reschedule).not.toHaveBeenCalled();
    expect(within(menu).getByRole("alert")).toHaveTextContent("Pick today or a later date.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("reports the server message when scheduling fails", async () => {
    const failure = new Error("boom");
    hooks.reschedule.mockRejectedValue(failure);
    renderSomeday();
    const menu = await openMenu("Try the new theme");
    await userEvent.click(within(menu).getByRole("button", { name: "Tomorrow" }));
    await waitFor(() => expect(hooks.notifyError).toHaveBeenCalledWith(failure, { operation: "todos.schedule" }));
  });

  it("shows the empty state", () => {
    hooks.view.mockReturnValue(result([]));
    render(<SomedayView ctx={makeCtx({ view: "someday" })} />);
    expect(screen.getByText("Parked ideas live here.")).toBeInTheDocument();
  });
});

describe("nextWeekDate", () => {
  it.each([
    ["2026-10-18", "2026-10-19"], // Sunday
    ["2026-10-19", "2026-10-26"], // Monday: a week later
    ["2026-10-21", "2026-10-26"], // Wednesday
    ["2026-10-24", "2026-10-26"], // Saturday
    ["2026-12-30", "2027-01-04"], // across the year
  ])("%s -> %s", (today, expected) => {
    expect(nextWeekDate(today)).toBe(expected);
  });
});
