import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { ago } from "../../team/__tests__/team-world";
import { emptyMeWorld, makeSpec, myTask, routeMe, type MeWorld } from "./me-world";

/**
 * Me view through the real screen (ALY-187, AC-01..AC-06). jsdom proves data, DOM and token classes; layout is
 * the owed manual evidence (see the PR).
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
const allPages = vi.hoisted(() => ({ spy: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/services/projects-api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/projects-api")>();
  allPages.spy.mockImplementation(original.fetchAllPages);
  return { ...original, fetchAllPages: allPages.spy };
});

let world: MeWorld;
const lane = (id: string) => document.querySelector(`[data-lane="${id}"]`) as HTMLElement;
const count = (id: string) => screen.getByTestId(`lane-count-${id}`);
const urls = () => mockApi.get.mock.calls.map((call) => call[0] as string);
const params = (url: string) => new URLSearchParams(url.split("?")[1]);
const tasksUrls = () => urls().filter((u) => u.startsWith("/api/tasks?"));

const ME = { id: "u1", name: "Test User" };
const epicRef = { id: "e1", key: "ALY-66", title: "UI v2 rebuild" };
const overviewEpic = (over: Record<string, unknown> = {}) => ({
  id: "e1", key: "ALY-66", title: "UI v2 rebuild", status: "in_progress", progress: { done: 2, total: 4, percent: 50 }, ...over,
});

function renderMe(url = "/?view=me") {
  auth.current = { ...roleAuth("admin"), user: ME };
  return renderWithProviders(<Dashboard />, { routerProps: { initialEntries: [url] } });
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyMeWorld();
  mockApi.get.mockImplementation((url: string) => routeMe(world, url));
  mockApi.post.mockResolvedValue({ data: { data: { id: "new" } } });
  mockApi.patch.mockResolvedValue({ data: { data: { id: "td1" } } });
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

function fill() {
  world.overviewEpics = { p1: [overviewEpic(), overviewEpic({ id: "e9", key: "ALY-90", title: "Not mine" })] };
  world.epics = {
    p1: [
      { id: "e5", project_id: "p1", key: "ALY-109", title: "Plans and pricing", status: "planned", progress: { done: 0, total: 0, percent: 0 }, created_by: "u1", created_at: ago(6) },
      { id: "e6", project_id: "p1", key: "ALY-110", title: "Created by someone else", status: "planned", progress: { done: 0, total: 0, percent: 0 }, created_by: "u2", created_at: ago(2) },
    ],
  };
  world.mine = [
    makeSpec({ id: "d1", key: "ALY-2", status: "draft", owner: ME, epic: epicRef }),
    makeSpec({ id: "a2", key: "ALY-4", status: "approved", priority: "low", owner: ME }),
    makeSpec({ id: "a1", key: "ALY-3", status: "approved", priority: "high", owner: ME }),
    makeSpec({ id: "b1", key: "ALY-5", status: "in_progress", owner: ME, epic: epicRef, task_stats: { total: 4, done: 1, cancelled: 0 } }),
  ];
  world.mineDone = [makeSpec({ id: "x1", key: "ALY-6", status: "done", owner: ME, updated_at: ago(1) }), makeSpec({ id: "x2", key: "ALY-7", status: "done", owner: ME, updated_at: ago(20) })];
  world.review = [makeSpec({ id: "r1", key: "ALY-8", status: "in_review", owner: ME }), makeSpec({ id: "r2", key: "ALY-9", status: "in_review", owner: { id: "u2", name: "Ana Lima" } })];
  world.myTasks = [
    myTask("ALY-5.1", "in_progress", { spec: { id: "b1", key: "ALY-5", title: "s", status: "in_progress" } }),
    myTask("ALY-5.2", "todo"),
    myTask("ALY-5.3", "in_review"),
    myTask("ALY-5.4", "todo"),
  ];
  world.myTasksTotal = 4;
  world.blocked = [
    myTask("ALY-9.2", "todo", { assignee: null, blocked: true, blocked_by: [{ key: "ALY-5.2", status: "todo" }], spec: { id: "b1", key: "ALY-5", title: "s", status: "in_progress" } }),
  ];
}

describe("Me lanes (AC-01)", () => {
  it("shows only my specs in Blueprint, Queue, Building and Shipped with the Team lane names and real status text", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
    expect(count("blueprint")).toHaveTextContent("1");
    expect(count("building")).toHaveTextContent("1");
    // Shipped keeps the 7 day window: ALY-7 finished 20 days ago is out.
    expect(count("shipped")).toHaveTextContent("1");
    expect(lane("blueprint")).toHaveTextContent("BLUEPRINT");
    expect(lane("blueprint")).toHaveTextContent("your drafts");
    expect(lane("queue")).toHaveTextContent("yours · approved");
    expect(lane("building")).toHaveTextContent("yours · in_progress");
    expect(lane("shipped")).toHaveTextContent("yours · done · 7 days");
    expect(lane("review")).toHaveTextContent("in_review · you can approve");
    // Queue is numbered by spec priority, then key.
    const cards = within(lane("queue")).getAllByRole("link");
    expect(cards[0]).toHaveTextContent("#1");
    expect(cards[0]).toHaveTextContent("ALY-3");
    expect(cards[1]).toHaveTextContent("ALY-4");
    expect(within(lane("shipped")).getByText("ALY-6")).toBeInTheDocument();
    expect(within(lane("building")).getByText("1/4")).toBeInTheDocument();
  });

  it("asks for my specs with one request of at most 50 rows for the open statuses, and my done page", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
    const mine = urls().filter((u) => params(u).get("owner_id") === "me");
    expect(mine).toHaveLength(2);
    const open = mine.find((u) => params(u).get("status") === "draft,in_review,approved,in_progress")!;
    expect(params(open).get("limit")).toBe("50");
    expect(params(open).get("team_id")).toBe("team-1");
    expect(mine.map((u) => params(u).get("status")).sort()).toEqual(["done", "draft,in_review,approved,in_progress"]);
    for (const url of mine) expect(params(url).has("offset")).toBe(false);
  });

  it("collapses every empty lane and keeps the empty-pipeline panel for a Me view with nothing", async () => {
    renderMe();
    expect(await screen.findByRole("region", { name: "Empty pipeline" })).toBeInTheDocument();
    for (const id of ["discovery", "blueprint", "review", "queue", "building", "shipped"]) expect(lane(id)).toHaveAttribute("data-state", "collapsed");
  });

  it("marks my own specs 'you' in Review (the shared in_review page) and not the others", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("review")).toHaveTextContent("2"));
    const cards = within(lane("review")).getAllByRole("link", { name: /Open review/ });
    expect(cards).toHaveLength(2);
    const mineCard = within(lane("review")).getByText("ALY-8").closest("[data-card]") as HTMLElement;
    const otherCard = within(lane("review")).getByText("ALY-9").closest("[data-card]") as HTMLElement;
    expect(within(mineCard).getByText("you")).toBeInTheDocument();
    expect(within(otherCard).queryByText("you")).toBeNull();
    expect(within(lane("review")).queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("names a blocker that is one of my tasks with '· you' on the building card", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("building")).toHaveTextContent("1"));
    expect(await within(lane("building")).findByText(/ALY-9\.2 waits on ALY-5\.2 Title of ALY-5\.2 \(todo\) · you/)).toBeInTheDocument();
  });
});

describe("Me edge cases", () => {
  it("lists a task assigned to me on a spec I do not own in the tasks strip only", async () => {
    fill();
    world.mine = [];
    world.mineDone = [];
    world.myTasks = [myTask("ZZZ-1.1", "in_progress", { spec: { id: "other", key: "ZZZ-1", title: "x", status: "in_progress" } })];
    world.myTasksTotal = 1;
    renderMe();
    const strip = await screen.findByRole("region", { name: "My tasks now" });
    expect(strip.querySelector('[data-task="ZZZ-1.1"]')).not.toBeNull();
    await waitFor(() => expect(lane("building")).toHaveAttribute("data-state", "collapsed"));
    expect(screen.queryByText("ZZZ-1")).toBeNull();
  });

  it("writes a blocker that is not mine as key and status only, without a title or '· you'", async () => {
    fill();
    world.blocked = [
      myTask("ALY-9.2", "todo", { assignee: null, blocked: true, blocked_by: [{ key: "ZZZ-3.1", status: "todo" }], spec: { id: "b1", key: "ALY-5", title: "s", status: "in_progress" } }),
    ];
    renderMe();
    await waitFor(() => expect(count("building")).toHaveTextContent("1"));
    const line = await within(lane("building")).findByText("ALY-9.2 waits on ZZZ-3.1 (todo)");
    expect(line.textContent).not.toContain("you");
  });
});

describe("Me epics (AC-02, D-02)", () => {
  it("shows the real status of a ribbon epic, not a hard-coded in progress", async () => {
    fill();
    world.overviewEpics = { p1: [overviewEpic({ status: "planned" })] };
    renderMe();
    const ribbon = await screen.findByRole("region", { name: "My epics" });
    expect(within(ribbon).getByText("Planned")).toBeInTheDocument();
    expect(within(ribbon).queryByText("In progress")).toBeNull();
  });

  it("shows an epic I own a spec of in MY EPICS with done/total specs, and not an epic I own nothing in", async () => {
    fill();
    renderMe();
    const ribbon = await screen.findByRole("region", { name: "My epics" });
    expect(ribbon).toHaveTextContent("MY EPICS · epics of specs you own · 1");
    const card = within(ribbon).getByRole("link", { name: /ALY-66/ });
    expect(card).toHaveTextContent("2/4");
    expect(card).toHaveTextContent("specs");
    expect(within(ribbon).queryByText("ALY-90")).toBeNull();
    expect(screen.queryByRole("region", { name: "Epics in flight" })).toBeNull();
  });

  it("shows the epics I created with no specs in Discovery with their age, and not the ones created by others", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("discovery")).toHaveTextContent("1"));
    expect(lane("discovery")).toHaveTextContent("epics you created, 0 specs");
    expect(within(lane("discovery")).getByText("ALY-109")).toBeInTheDocument();
    expect(within(lane("discovery")).getByText("0 specs · created 6d")).toBeInTheDocument();
    expect(within(lane("discovery")).queryByText("ALY-110")).toBeNull();
  });
});

describe("MY TASKS NOW (AC-03)", () => {
  it("shows up to three current tasks, the total in 'All my open tasks (N)' and 'unblocks KEY' on a blocker of mine", async () => {
    fill();
    renderMe();
    const strip = await screen.findByRole("region", { name: "My tasks now" });
    await waitFor(() => expect(strip.querySelectorAll("[data-task]")).toHaveLength(3));
    // in progress first, then the one that unblocks another task, then the next todo.
    expect([...strip.querySelectorAll("[data-task]")].map((el) => el.getAttribute("data-task"))).toEqual(["ALY-5.1", "ALY-5.2", "ALY-5.4"]);
    expect(strip.querySelector('[data-task="ALY-5.1"]')).toHaveAttribute("href", "/projects/ALY/tasks/ALY-5.1");
    const chip = strip.querySelector('[data-task="ALY-5.2"]') as HTMLElement;
    expect(chip).toHaveTextContent("unblocks ALY-9.2");
    expect(chip).toHaveTextContent("· todo");
    expect(within(strip).getByRole("button", { name: /All my open tasks \(4\)/ })).toBeInTheDocument();
    const request = tasksUrls().find((u) => params(u).get("mine") === "true")!;
    expect(params(request).get("status")).toBe("todo,in_progress,in_review");
    expect(params(request).get("limit")).toBe("50");
  });

  it("takes N from the response total, not from the rows", async () => {
    fill();
    world.myTasksTotal = 137;
    renderMe();
    expect(await screen.findByRole("button", { name: /All my open tasks \(137\)/ })).toBeInTheDocument();
  });

  it("hides the strip when no task is assigned to me", async () => {
    fill();
    world.myTasks = [];
    world.myTasksTotal = 0;
    renderMe();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
    await waitFor(() => expect(screen.queryByRole("region", { name: "My tasks now" })).toBeNull());
  });

  it("a failed strip request shows its error with Retry and leaves the lanes alone", async () => {
    fill();
    world.failUrl = /\/api\/tasks\?.*mine=true/;
    renderMe();
    const strip = await screen.findByRole("region", { name: "My tasks now" });
    expect(await within(strip).findByRole("button", { name: /retry/i })).toBeInTheDocument();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
  });
});

describe("My open tasks (AC-04, D-03)", () => {
  const myOpenRequests = () => tasksUrls().filter((u) => params(u).get("mine") === "true");

  it("loads nothing until it is expanded, then ONE page of 50 with mine=true and never another page", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
    await screen.findByRole("button", { name: /All my open tasks/ });
    expect(myOpenRequests()).toHaveLength(1);

    const toggle = screen.getByRole("button", { name: /All my open tasks/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const list = await screen.findByRole("list", { name: "My open tasks" });
    expect(within(list).getAllByRole("link")).toHaveLength(4);
    expect(within(list).getByText("unblocks ALY-9.2")).toBeInTheDocument();
    expect(myOpenRequests()).toHaveLength(2);
    const page = myOpenRequests()[1]!;
    expect(params(page).get("limit")).toBe("50");
    expect(params(page).has("offset")).toBe(false);

    // Collapse keeps the data; expanding again loads nothing.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(myOpenRequests()).toHaveLength(2);
    expect(allPages.spy).not.toHaveBeenCalled();
  });

  it("says how many of the total it shows when the page is cut", async () => {
    fill();
    world.myTasksTotal = 80;
    renderMe();
    fireEvent.click(await screen.findByRole("button", { name: /All my open tasks \(80\)/ }));
    expect(await screen.findByText("showing 4 of 80")).toBeInTheDocument();
  });

  it("a failed expand shows Retry and keeps the strip", async () => {
    fill();
    renderMe();
    const toggle = await screen.findByRole("button", { name: /All my open tasks/ });
    await waitFor(() => expect(myOpenRequests()).toHaveLength(1));
    world.failUrl = /\/api\/tasks\?.*mine=true/;
    fireEvent.click(toggle);
    const retry = await screen.findByRole("button", { name: /retry/i });
    expect(screen.getByRole("region", { name: "My tasks now" }).querySelectorAll("[data-task]").length).toBeGreaterThan(0);
    world.failUrl = null;
    fireEvent.click(retry);
    expect(await screen.findByRole("list", { name: "My open tasks" })).toBeInTheDocument();
  });
});

describe("Me request budget (AC-06)", () => {
  it("issues exactly 7 + 2P requests at load (9 for one project), none with an offset and no fetchAllPages", async () => {
    fill();
    renderMe();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
    await screen.findByRole("button", { name: /All my open tasks/ });
    await screen.findByRole("region", { name: "My todos" });
    await waitFor(() => expect(urls().length).toBe(9));
    expect(urls().filter((u) => /\/overview$/.test(u))).toHaveLength(1);
    expect(urls().filter((u) => u.startsWith("/api/epics?"))).toHaveLength(1);
    for (const url of urls().filter((u) => u.includes("?"))) expect(params(url).has("offset"), url).toBe(false);
    expect(allPages.spy).not.toHaveBeenCalled();
  });

  it("scales as 7 + 2P with three projects", async () => {
    fill();
    world.projects = [{ id: "p1", key: "A" }, { id: "p2", key: "B" }, { id: "p3", key: "C" }];
    renderMe();
    await waitFor(() => expect(count("queue")).toHaveTextContent("2"));
    await waitFor(() => expect(urls().length).toBe(13));
  });
});
