import { QueryClient } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { makeTodo } from "../../__tests__/harness";
import { wrapOne } from "../../team/__tests__/team-world";
import { emptyMeWorld, makeSpec, myTask, routeMe, type MeWorld } from "./me-world";

/** Me view on phones (ALY-188.2, AC-04, AC-05, AC-06), through the real screen below the shell breakpoint. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
const allPages = vi.hoisted(() => ({ spy: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/services/projects-api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/projects-api")>();
  allPages.spy.mockImplementation(original.fetchAllPages);
  return { ...original, fetchAllPages: allPages.spy };
});

const ME = { id: "u1", name: "Test User" };
let world: MeWorld;
let projectIds: string[];
let reviewSum: number;

function phoneRoute(url: string) {
  const overview = /^\/api\/projects\/([^/]+)\/overview/.exec(url);
  if (overview && !world.failUrl?.test(url)) {
    return Promise.resolve(wrapOne({ epics: [], velocity_specs_per_week: 0, specs_by_status: { draft: 0, in_review: reviewSum, approved: 0, in_progress: 0, done: 0, cancelled: 0 } }));
  }
  if (url.startsWith("/api/projects?") ) {
    world.projects = projectIds.map((id) => ({ id, key: id.toUpperCase() }));
  }
  return routeMe(world, url);
}

const urls = () => mockApi.get.mock.calls.map((call) => call[0] as string);
const params = (url: string) => new URLSearchParams(url.split("?")[1] ?? "");
const lane = () => document.querySelector("[data-lane]") as HTMLElement;
const pill = (name: RegExp) => within(screen.getByRole("group", { name: "Pipeline lanes" })).getByRole("button", { name });
const pillCount = (id: string) => screen.getByTestId(`pill-count-${id}`);
const openTasksRow = () => screen.findByRole("button", { name: /My open tasks/ });
const taskUrls = () => urls().filter((u) => u.startsWith("/api/tasks?"));

function renderHome(url = "/?view=me", cache = false) {
  auth.current = { ...roleAuth("admin"), user: ME };
  // `cache`: the app's own policy (a minute fresh), not the test client's gcTime 0.
  const queryClient = cache ? new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: Infinity } } }) : undefined;
  return renderWithProviders(<Dashboard />, { routerProps: { initialEntries: [url] }, ...(queryClient ? { queryClient } : {}) });
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyMeWorld();
  projectIds = ["p1"];
  reviewSum = 3;
  mockApi.get.mockImplementation(phoneRoute);
  teamScopeStore.setReady("team-1", true);
  world.mine = [
    makeSpec({ id: "d1", key: "ALY-2", title: "My draft", status: "draft", owner: ME }),
    makeSpec({ id: "a2", key: "ALY-4", title: "Low queue", status: "approved", priority: "low", owner: ME, task_stats: { total: 0, done: 0, cancelled: 0 } }),
    makeSpec({ id: "a1", key: "ALY-3", title: "High queue", status: "approved", priority: "high", owner: ME }),
    makeSpec({ id: "b1", key: "ALY-5", title: "My building", status: "in_progress", owner: ME }),
    makeSpec({ id: "b2", key: "ALY-55", title: "Second building", status: "in_progress", owner: ME, task_stats: { total: 0, done: 0, cancelled: 0 } }),
  ];
  world.mineDone = [makeSpec({ id: "x1", key: "ALY-6", title: "My shipped", status: "done", owner: ME })];
  world.review = [makeSpec({ id: "r1", key: "ALY-8", title: "Review me", status: "in_review", owner: { id: "u2", name: "Ana Lima" } })];
  world.reviewTotal = 3;
  world.myTasks = [myTask("ALY-5.1", "in_progress"), myTask("ALY-5.2", "todo"), myTask("ALY-5.3", "in_review"), myTask("ALY-5.4", "todo")];
  world.myTasksTotal = 4;
  world.todos = Array.from({ length: 5 }, (_, i) => makeTodo({ id: `t${i}`, title: `Todo ${i}` }));
});
afterEach(() => teamScopeStore.reset());

describe("Me on phones: request budget (AC-04, BR-04)", () => {
  it("issues 6 + 2P requests at load: my specs once, counts from the overview, no review page, no open-tasks page, no fetchAllPages", async () => {
    for (const p of [1, 3]) {
      vi.clearAllMocks();
      mockApi.get.mockImplementation(phoneRoute);
      projectIds = Array.from({ length: p }, (_, i) => `p${i + 1}`);
      const view = renderHome();
      await screen.findByText("My building");
      await openTasksRow();
      await waitFor(() => expect(screen.getByText("Todo 0")).toBeInTheDocument());
      await waitFor(() => expect(pillCount("shipped")).toHaveTextContent("1"));
      expect(urls(), `P=${p}`).toHaveLength(6 + 2 * p);
      const specs = urls().filter((u) => u.startsWith("/api/specs?"));
      expect(specs.every((u) => params(u).get("owner_id") === "me"), "no team-wide review page at load").toBe(true);
      expect(specs.map((u) => params(u).get("status"))).toContain("done");
      expect(specs).toHaveLength(2);
      // The selected lane is the one my-specs page (limit 50 as the board's tag), never offset.
      for (const url of specs) expect(params(url).has("offset"), url).toBe(false);
      expect(taskUrls().map((u) => (params(u).get("blocked") === "true" ? "blocked" : "mine")).sort()).toEqual(["blocked", "mine"]);
      for (const url of taskUrls()) expect(params(url).has("offset"), url).toBe(false);
      expect(urls().filter((u) => /\/overview$/.test(u))).toHaveLength(p);
      expect(urls().filter((u) => u.startsWith("/api/todo-items"))).toHaveLength(1);
      expect(allPages.spy).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("My open tasks requests nothing until tap, then ONE page: mine, limit 50, offset 0, and collapsing adds none", async () => {
    world.myTasksTotal = 80;
    renderHome();
    const row = await openTasksRow();
    await waitFor(() => expect(screen.getByTestId("my-open-count")).toHaveTextContent("80"));
    const before = urls().length;
    expect(screen.queryByRole("list", { name: "My open tasks" })).toBeNull();
    fireEvent.click(row);
    await screen.findByRole("list", { name: "My open tasks" });
    const added = urls().slice(before);
    expect(added).toHaveLength(1);
    const q = params(added[0]!);
    expect(added[0]).toContain("/api/tasks?");
    expect(q.get("mine")).toBe("true");
    expect(q.get("limit")).toBe("50");
    expect(q.has("offset")).toBe(false);
    expect(row).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(row);
    fireEvent.click(row);
    expect(urls()).toHaveLength(before + 1);
  });

  it("switching among my own lanes adds no request; Review adds exactly one team-wide page (limit <= 20, offset 0)", async () => {
    renderHome("/?view=me", true);
    await screen.findByText("My building");
    await waitFor(() => expect(pillCount("shipped")).toHaveTextContent("1"));
    const before = urls().length;
    for (const id of [/BLUEPRINT/, /QUEUE/, /SHIPPED/, /BUILDING/]) fireEvent.click(pill(id));
    expect(urls()).toHaveLength(before);
    fireEvent.click(pill(/REVIEW/));
    await screen.findByText("Review me");
    const added = urls().slice(before);
    expect(added).toHaveLength(1);
    const q = params(added[0]!);
    expect(q.get("status")).toBe("in_review");
    expect(q.get("owner_id")).toBeNull();
    expect(Number(q.get("limit"))).toBeLessThanOrEqual(20);
    expect(q.has("offset")).toBe(false);
    expect(q.get("team_id")).toBe("team-1");
  });
});

describe("Me on phones: arrangement (AC-04, AC-06)", () => {
  it("draws the pills with my counts (Review from the overview), BUILDING selected, and my cards of the lane", async () => {
    renderHome();
    await screen.findByText("My building");
    expect(pill(/BUILDING/)).toHaveAttribute("aria-current", "true");
    expect(pill(/BLUEPRINT/)).toHaveAttribute("aria-current", "false");
    expect(pillCount("building")).toHaveTextContent("2");
    expect(pillCount("blueprint")).toHaveTextContent("1");
    expect(pillCount("queue")).toHaveTextContent("2");
    expect(pillCount("review")).toHaveTextContent("3");
    expect(pillCount("shipped")).toHaveTextContent("1");
    expect(lane()).toHaveTextContent("BUILDING · 2");
    expect(lane()).toHaveTextContent("yours · in_progress");
    expect(screen.getByText("Second building")).toBeInTheDocument();
    expect(screen.queryByText("High queue")).toBeNull();
  });

  it("keeps the queue order of the cards: spec priority first", async () => {
    renderHome();
    await screen.findByText("My building");
    fireEvent.click(pill(/QUEUE/));
    await screen.findByText("High queue");
    const text = lane().textContent ?? "";
    expect(text.indexOf("High queue")).toBeLessThan(text.indexOf("Low queue"));
    // The 0-task badge of the Team cards stays (BR-05).
    expect(lane()).toHaveTextContent("0 tasks · can't start");
  });

  it("draws the header, divider, pills, lane, My open tasks row and todos in the board order, with none of the desktop strips", async () => {
    renderHome();
    await screen.findByText("My building");
    const row = await openTasksRow();
    await screen.findByText("Todo 0");
    const order = [
      screen.getByText("$ allye / home"),
      screen.getByText("← NOT CONCLUDED"),
      screen.getByRole("group", { name: "Pipeline lanes" }),
      lane(),
      row,
      screen.getByRole("region", { name: "My todos" }),
    ];
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING, `block ${i}`).toBeTruthy();
    }
    expect(screen.getByText("MOVING →")).toBeInTheDocument();
    expect(row).toHaveTextContent("My open tasks");
    expect(screen.getByTestId("my-open-count")).toHaveTextContent("4");
    expect(screen.queryByText("MY TASKS NOW")).toBeNull();
    expect(screen.queryByRole("region", { name: "Epics in flight" })).toBeNull();
    expect(screen.queryByTestId("home-lede")).toBeNull();
  });

  it("header: title and toggle for ?view=me, me pressed, full width, same text as the board", async () => {
    renderHome("/?view=me");
    await screen.findByText("My building");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("pipeline");
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("text-ay-4xl");
    expect(screen.getByText("$ allye / home")).toBeInTheDocument();
    const toggle = screen.getByRole("group", { name: "View" });
    expect(toggle).toHaveClass("w-full");
    expect(within(toggle).getByRole("button", { name: /me/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(toggle).getByRole("button", { name: /team/ })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(within(toggle).getByRole("button", { name: /team/ }));
    await waitFor(() => expect(within(screen.getByRole("group", { name: "View" })).getByRole("button", { name: /team/ })).toHaveAttribute("aria-pressed", "true"));
  });

  it("todos strip shows three pending todos at most with 'All →' to Todos and no 'only you see these'", async () => {
    renderHome();
    const strip = await screen.findByRole("region", { name: "My todos" });
    await within(strip).findByText("Todo 0");
    expect(within(strip).getAllByRole("checkbox", { name: /^Complete / })).toHaveLength(3);
    expect(within(strip).getByRole("link", { name: "All →" })).toHaveAttribute("href", "/todos");
    expect(strip).not.toHaveTextContent("only you see these");
  });

  it("draws no 'Next lane' control, as the Mobile Me board", async () => {
    renderHome();
    await screen.findByText("My building");
    expect(screen.queryByRole("button", { name: /Next lane/ })).toBeNull();
    fireEvent.click(pill(/SHIPPED/));
    await screen.findByText("My shipped");
    expect(screen.queryByRole("button", { name: /Next lane/ })).toBeNull();
  });
});

describe("Me on phones: states (AC-04, edge cases)", () => {
  it("a lane with 0 rows keeps pill 0 and shows the collapsed empty text", async () => {
    world.mine = world.mine.filter((s) => (s as { status: string }).status !== "draft");
    renderHome();
    await screen.findByText("My building");
    fireEvent.click(pill(/BLUEPRINT/));
    expect(pillCount("blueprint")).toHaveTextContent("0");
    expect(lane().querySelector("[data-empty]")).toHaveTextContent("Nothing in blueprint");
  });

  it("a Review lane whose page came back empty says so even though the overview counts three", async () => {
    world.review = [];
    renderHome();
    await screen.findByText("My building");
    fireEvent.click(pill(/REVIEW/));
    await waitFor(() => expect(lane().querySelector("[data-empty]")).toHaveTextContent("Nothing in review"));
    expect(pillCount("review")).toHaveTextContent("3");
  });

  it("a failed lane page shows Retry for that lane only, the pill counts stay, and Retry asks for that page alone", async () => {
    world.failUrl = /\/api\/specs\?.*owner_id=me.*status=draft/;
    renderHome();
    await screen.findByRole("button", { name: /Retry/ });
    expect(pillCount("review")).toHaveTextContent("3");
    expect(screen.getByRole("region", { name: "My todos" })).toBeInTheDocument();
    world.failUrl = null;
    const before = urls().length;
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await screen.findByText("My building");
    const added = urls().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(/\/api\/specs\?.*owner_id=me/);
  });

  it("a failed count request shows Retry in the My open tasks place and keeps the lane", async () => {
    world.failUrl = /\/api\/tasks\?.*mine=true/;
    renderHome();
    await screen.findByText("My building");
    expect(await screen.findByRole("button", { name: /Retry/ })).toBeInTheDocument();
    expect(screen.queryByTestId("my-open-count")).toBeNull();
  });

  it("still draws the My open tasks row at 0 open tasks, with count 0 and expandable", async () => {
    world.myTasks = [];
    world.myTasksTotal = 0;
    renderHome();
    await screen.findByText("My building");
    const row = await openTasksRow();
    expect(screen.getByTestId("my-open-count")).toHaveTextContent("0");
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    await screen.findByRole("list", { name: "My open tasks" });
  });
});

