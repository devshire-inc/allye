import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../Dashboard";
import { codedError } from "./harness";
import { LocationProbe } from "./LocationProbe";

/**
 * Home lane row, through the real screen (ALY-185.4, AC-06, AC-08, AC-04): skeleton, loaded counts, collapsed
 * lanes, the empty-pipeline panel, a failed lane with its own Retry, the Team/Me lane sets and the request
 * budget. jsdom cannot prove layout: the key token classes are asserted instead.
 */
const TEAM = "team-1";
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
const sse = vi.hoisted(() => ({ handlers: new Map<string, ((payload: unknown) => void)[]>() }));
const allPages = vi.hoisted(() => ({ spy: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({
  sseService: {
    on: (event: string, handler: (payload: unknown) => void) => sse.handlers.set(event, [...(sse.handlers.get(event) ?? []), handler]),
    off: vi.fn(),
  },
}));
vi.mock("@/services/projects-api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/projects-api")>();
  allPages.spy.mockImplementation(original.fetchAllPages);
  return { ...original, fetchAllPages: allPages.spy };
});

const wrapPage = (items: unknown[], total = items.length) => ({
  data: { data: { statusCode: 200, message: "ok", data: items, pagination: { limit: 20, offset: 0, total } } },
});
const wrapOne = (data: unknown) => ({ data: { data: { statusCode: 200, message: "ok", data } } });
const projects = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, key: `P${i + 1}`, name: `Project ${i + 1}`, status: "active" }));
const overview = { epics: [], velocity_specs_per_week: 0 };
const NOW = () => new Date().toISOString();

interface World {
  projects: number;
  /** Total per spec status, returned with a single row (0 means an empty page). */
  specs: Record<string, number>;
  failUrl: RegExp | null;
  holdUrl: RegExp | null;
  tasks: number;
}
let world: World;

function route(url: string) {
  if (world.holdUrl?.test(url)) return new Promise(() => undefined);
  if (world.failUrl?.test(url)) return Promise.reject(codedError("request timed out"));
  if (url.startsWith("/api/projects?")) return Promise.resolve(wrapPage(projects(world.projects)));
  if (/^\/api\/projects\/[^/]+\/overview/.test(url)) return Promise.resolve(wrapOne(overview));
  if (url.startsWith("/api/epics?")) return Promise.resolve(wrapPage([]));
  if (url.startsWith("/api/specs?")) {
    const q = new URLSearchParams(url.split("?")[1]);
    const first = (q.get("status") ?? "").split(",")[0] ?? "";
    const total = world.specs[first] ?? 0;
    const item = { id: `s-${first}`, key: "ALY-1", priority: "high", status: first, updated_at: NOW(), done_at: NOW() };
    return Promise.resolve(wrapPage(total ? [item] : [], total));
  }
  if (url.startsWith("/api/tasks?")) return Promise.resolve(wrapPage(world.tasks ? [{ id: "t1" }] : [], world.tasks));
  if (url.startsWith("/api/todo-items")) return Promise.resolve({ data: { data: [] } });
  return Promise.reject(new Error(`unexpected ${url}`));
}

const urls = () => mockApi.get.mock.calls.map((call) => call[0] as string);
const count = (id: string) => screen.getByTestId(`lane-count-${id}`);
const lane = (id: string) => document.querySelector(`[data-lane="${id}"]`) as HTMLElement;

function renderHome(url = "/", role: Parameters<typeof roleAuth>[0] = "admin") {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(
    <>
      <Dashboard />
      <LocationProbe />
    </>,
    { routerProps: { initialEntries: [url] } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sse.handlers.clear();
  world = { projects: 1, specs: {}, failUrl: null, holdUrl: null, tasks: 0 };
  mockApi.get.mockImplementation(route);
  teamScopeStore.setReady(TEAM, true);
});
afterEach(() => teamScopeStore.reset());

const FULL = { draft: 19, in_review: 3, approved: 4, in_progress: 4, done: 7 };

describe("Home lanes: loading, loaded, collapsed (AC-06)", () => {
  it("shows a skeleton lane for every pending lane and no counts", async () => {
    world.holdUrl = /\/api\//;
    renderHome();
    await waitFor(() => expect(document.querySelectorAll('[data-state="pending"]')).toHaveLength(6));
    const review = lane("review");
    expect(review).toHaveAttribute("aria-busy", "true");
    expect(within(review).getByText("REVIEW")).toBeInTheDocument();
    expect(review.querySelectorAll(".animate-ay-pulse").length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByTestId("lane-count-review")).toBeNull();
    expect(screen.queryByRole("region", { name: "Empty pipeline" })).toBeNull();
  });

  it("paints each lane alone: a held lane stays a skeleton while the others show their counts", async () => {
    world.specs = FULL;
    world.holdUrl = /status=in_review/;
    renderHome();
    await waitFor(() => expect(count("queue")).toHaveTextContent("4"));
    expect(lane("review")).toHaveAttribute("data-state", "pending");
    expect(count("blueprint")).toHaveTextContent("19");
  });

  it("draws the lane head from the response total, with the real status text and plain truncation text (D-06)", async () => {
    world.specs = FULL;
    renderHome();
    await waitFor(() => expect(count("blueprint")).toHaveTextContent("19"));
    const blueprint = lane("blueprint");
    expect(within(blueprint).getByText("BLUEPRINT")).toBeInTheDocument();
    expect(within(blueprint).getByText("status = draft")).toBeInTheDocument();
    expect(within(blueprint).getByText("showing 1 of 19")).toBeInTheDocument();
    expect(lane("review")).toHaveTextContent("status = in_review");
    expect(lane("queue")).toHaveTextContent("status = approved");
    expect(lane("building")).toHaveTextContent("status = in_progress");
    expect(lane("shipped")).toHaveTextContent("status = done · 7 days");
    expect(lane("discovery")).toHaveAttribute("data-state", "collapsed");
    // Head card tokens: radius 12, panel background, 30px count -> 4xl.
    const head = blueprint.firstElementChild as HTMLElement;
    expect(head.className).toContain("rounded-ay-12");
    expect(head.className).toContain("bg-ay-p");
    expect(count("blueprint").className).toContain("text-ay-4xl");
    // The head, then the lane body (ALY-186.2: the Blueprint group card); the head stays the first child.
    expect(blueprint.children).toHaveLength(2);
  });

  it("collapses an empty lane to the dashed strip with its count and label, and never draws data-source tags", async () => {
    world.specs = { draft: 0, in_review: 3, approved: 4, in_progress: 4, done: 7 };
    renderHome();
    await waitFor(() => expect(count("review")).toHaveTextContent("3"));
    const blueprint = lane("blueprint");
    expect(blueprint).toHaveAttribute("data-state", "collapsed");
    expect(count("blueprint")).toHaveTextContent("0");
    expect(within(blueprint).getByText("BLUEPRINT")).toBeInTheDocument();
    expect(blueprint.className).toContain("border-dashed");
    expect(blueprint.className).toContain("w-ay-40");
    expect(screen.queryByRole("region", { name: "Empty pipeline" })).toBeNull();
    for (const tag of ["exists", "derived", "api+"]) expect(screen.queryByText(tag)).toBeNull();
  });
});

describe("Home empty pipeline (AC-06)", () => {
  it("shows the panel when every lane is empty, with New epic and /bridge blueprint as plain text", async () => {
    renderHome();
    const panel = await screen.findByRole("region", { name: "Empty pipeline" });
    expect(within(panel).getByRole("heading")).toHaveTextContent("the pipeline is empty_");
    expect(panel).toHaveTextContent(
      "Every lane collapses. Create an epic, then add specs to it (or run /bridge blueprint from your terminal).",
    );
    expect(within(panel).getByRole("button", { name: "New epic" })).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: /bridge blueprint/ })).toBeNull();
    expect(within(panel).queryByRole("link")).toBeNull();
    await waitFor(() => expect(document.querySelectorAll('[data-state="collapsed"]')).toHaveLength(6));
    expect(panel.className).toContain("bg-ay-p");
  });

  it("a team the user is not in is an empty pipeline, never an error (AC-07)", async () => {
    world.projects = 0;
    renderHome();
    expect(await screen.findByRole("region", { name: "Empty pipeline" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not show the panel while a lane is pending or failed", async () => {
    world.failUrl = /status=in_review/;
    renderHome();
    await screen.findByRole("alert");
    expect(screen.queryByRole("region", { name: "Empty pipeline" })).toBeNull();
  });

  it("New epic opens the only project, or the projects list, and is hidden without the permission", async () => {
    const first = renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "New epic" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/projects/P1");
    first.unmount();
    world.projects = 2;
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "New epic" }));
    expect(screen.getByTestId("location").textContent).toBe("/projects");
  });

  it("hides New epic for a viewer (v1 hides the control)", async () => {
    renderHome("/", "viewer");
    await screen.findByRole("region", { name: "Empty pipeline" });
    expect(screen.queryByRole("button", { name: "New epic" })).toBeNull();
  });
});

describe("Home failed lane (AC-06)", () => {
  it("shows the server message in that lane's strip and Retry refetches only that lane", async () => {
    world.specs = FULL;
    world.failUrl = /status=in_review/;
    renderHome();
    const strip = await screen.findByRole("region", { name: "REVIEW lane error" });
    expect(strip).toHaveTextContent("REVIEW lane couldn't load.");
    expect(strip).toHaveTextContent("The API said:");
    expect(strip).toHaveTextContent("request timed out");
    expect(lane("review")).toHaveAttribute("data-state", "error");
    await waitFor(() => expect(count("queue")).toHaveTextContent("4"));
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    const before = urls();
    world.failUrl = null;
    fireEvent.click(within(strip).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(count("review")).toHaveTextContent("3"));
    const added = urls().slice(before.length);
    expect(added).toHaveLength(1);
    expect(added[0]).toContain("status=in_review");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a second failing lane gets its own strip and its own Retry", async () => {
    world.specs = FULL;
    world.failUrl = /status=in_review|status=approved/;
    renderHome();
    await screen.findByRole("region", { name: "REVIEW lane error" });
    const queue = await screen.findByRole("region", { name: "QUEUE lane error" });
    const before = urls().length;
    fireEvent.click(within(queue).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(urls().length).toBe(before + 1));
    expect(urls().slice(before)[0]).toContain("status=approved");
  });
});

describe("Home views (AC-03)", () => {
  it("shows the Team lane set, and the Me set for ?view=me, switching with the toggle", async () => {
    world.specs = FULL;
    renderHome();
    await waitFor(() => expect(count("blueprint")).toHaveTextContent("19"));
    expect(lane("blueprint")).toHaveTextContent("status = draft");
    fireEvent.click(screen.getByRole("button", { name: "me" }));
    await waitFor(() => expect(screen.getByTestId("search")).toHaveTextContent("?view=me"));
    await waitFor(() => expect(lane("review")).toHaveTextContent("in_review · you can approve"));
    expect(lane("shipped")).toHaveTextContent("yours · done · 7 days");
    fireEvent.click(screen.getByRole("button", { name: "team" }));
    await waitFor(() => expect(lane("review")).toHaveTextContent("status = in_review"));
  });

  it("counts the Me own-spec lanes from my specs page and the review lane team-wide", async () => {
    world.specs = { draft: 5, in_review: 3, done: 2 };
    mockApi.get.mockImplementation((url: string) => {
      if (url.startsWith("/api/specs?") && url.includes("owner_id=me") && url.includes("draft")) {
        const rows = ["draft", "draft", "approved"].map((status, i) => ({ id: `m${i}`, key: `ALY-${i}`, status, priority: "low", updated_at: NOW() }));
        return Promise.resolve(wrapPage(rows));
      }
      return route(url);
    });
    renderHome("/?view=me");
    await waitFor(() => expect(count("blueprint")).toHaveTextContent("2"));
    expect(count("queue")).toHaveTextContent("1");
    expect(lane("building")).toHaveAttribute("data-state", "collapsed");
    expect(count("review")).toHaveTextContent("3");
  });
});

describe("Home request budget (AC-04)", () => {
  const lists = () => urls().filter((u) => !/\/overview$/.test(u) && !u.startsWith("/api/todo-items"));

  for (const p of [1, 3]) {
    it(`Team view issues exactly 9 + P requests (P=${p}), one page each`, async () => {
      world.projects = p;
      world.specs = FULL;
      renderHome();
      await waitFor(() => expect(count("shipped")).toHaveTextContent("1"));
      await waitFor(() => expect(urls()).toHaveLength(9 + p));
      expect(urls().filter((u) => u.startsWith("/api/todo-items"))).toHaveLength(1);
      for (const url of lists()) expect(new URLSearchParams(url.split("?")[1]).has("offset"), url).toBe(false);
      expect(allPages.spy).not.toHaveBeenCalled();
    });

    it(`Me view issues exactly 7 + 2P requests (P=${p})`, async () => {
      world.projects = p;
      world.specs = FULL;
      renderHome("/?view=me");
      await waitFor(() => expect(count("review")).toHaveTextContent("3"));
      await waitFor(() => expect(urls()).toHaveLength(7 + 2 * p));
      for (const url of lists()) expect(new URLSearchParams(url.split("?")[1]).has("offset"), url).toBe(false);
      expect(allPages.spy).not.toHaveBeenCalled();
    });
  }

  it("requests every lane with the selected team and shows only that team's lanes (ALY-156)", async () => {
    world.specs = FULL;
    renderHome();
    await waitFor(() => expect(count("shipped")).toHaveTextContent("1"));
    const scoped = urls().filter((u) => /^\/api\/(projects|specs|tasks)\?/.test(u));
    expect(scoped.length).toBeGreaterThan(5);
    for (const url of scoped) expect(new URLSearchParams(url.split("?")[1]).get("team_id"), url).toBe(TEAM);
  });

  it("fires no request of the removed Dashboard cards (activity, my-work counters, recent done)", async () => {
    world.specs = FULL;
    renderHome();
    await waitFor(() => expect(count("shipped")).toHaveTextContent("1"));
    expect(urls().filter((u) => /activity|events/.test(u))).toEqual([]);
    expect(urls().filter((u) => u.startsWith("/api/tasks?") && u.includes("limit=100"))).toEqual([]);
  });
});

describe("Home realtime", () => {
  it("invalidates the dashboard queries on task, spec and epic events", async () => {
    world.specs = FULL;
    const { queryClient } = renderHome();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    await waitFor(() => expect(sse.handlers.get("task.updated")?.length).toBeGreaterThan(0));
    await act(async () => {
      for (const event of ["task.updated", "spec.updated", "epic.updated"]) {
        for (const handler of sse.handlers.get(event) ?? []) handler({ project_id: "p1" });
      }
    });
    await waitFor(() => expect(spy).toHaveBeenCalled());
  });
});
