import { QueryClient } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { makeTodo } from "../../__tests__/harness";
import { emptyWorld, makeEpic, makeSpec, makeTask, route, wrapOne, type World } from "./team-world";

/** Team view on phones (ALY-188.1, AC-01, AC-02, AC-05), through the real screen below the shell breakpoint. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: World;
let projectIds: string[];
let byStatus: Record<string, number>;
let todos: unknown[];
let hold: { match: RegExp; release: () => void } | null;

function phoneRoute(url: string, options?: { signal?: AbortSignal }) {
  const overview = /^\/api\/projects\/([^/]+)\/overview/.exec(url);
  if (overview) {
    return Promise.resolve(wrapOne({ epics: world.epics[overview[1]!] ?? [], velocity_specs_per_week: 1, specs_by_status: byStatus }));
  }
  if (url.startsWith("/api/projects?")) {
    return Promise.resolve({
      data: { data: { statusCode: 200, message: "ok", data: projectIds.map((id) => ({ id, key: id.toUpperCase(), name: id, status: "active" })), pagination: { limit: 20, offset: 0, total: projectIds.length } } },
    });
  }
  if (url.startsWith("/api/todo-items")) return Promise.resolve({ data: { data: todos } });
  if (hold?.match.test(url)) {
    return new Promise((resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      hold!.release = () => resolve(route(world, url));
    });
  }
  return route(world, url);
}

const urls = () => mockApi.get.mock.calls.map((call) => call[0] as string);
const params = (url: string) => new URLSearchParams(url.split("?")[1] ?? "");
const lane = () => document.querySelector("[data-lane]") as HTMLElement;
const pill = (name: RegExp) => within(screen.getByRole("group", { name: "Pipeline lanes" })).getByRole("button", { name });
const pillCount = (id: string) => screen.getByTestId(`pill-count-${id}`);

function renderHome(authOverrides: Record<string, unknown> = {}, queryClient?: QueryClient) {
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" }, ...authOverrides };
  return renderWithProviders(<Dashboard />, queryClient ? { queryClient } : undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyWorld();
  projectIds = ["p1"];
  byStatus = { draft: 19, in_review: 3, approved: 4, in_progress: 4, done: 265, cancelled: 0 };
  todos = [makeTodo({ id: "t1", title: "First todo" })];
  hold = null;
  mockApi.get.mockImplementation(phoneRoute);
  teamScopeStore.setReady("team-1", true);
  world.epics = { p1: [makeEpic({ id: "e1", key: "ALY-100", title: "In flight", status: "in_progress", progress: { done: 2, total: 5, percent: 40 } })] };
  world.specs = {
    in_review: [makeSpec({ id: "r1", key: "ALY-3", title: "Review me", status: "in_review" })],
    approved: [makeSpec({ id: "a1", key: "ALY-4", title: "Queued one", status: "approved" })],
    in_progress: [makeSpec({ id: "b1", key: "ALY-5", title: "Building one", status: "in_progress" })],
    done: [makeSpec({ id: "x1", key: "ALY-6", title: "Shipped one", status: "done" })],
  };
  world.specTotals = { in_review: 3, approved: 4, in_progress: 4 };
});
afterEach(() => teamScopeStore.reset());

describe("Team on phones: request budget (AC-01, BR-01, D-02)", () => {
  it("issues exactly 5 + P requests at load, one page each, no offset, no fetchAllPages", async () => {
    for (const p of [1, 3]) {
      vi.clearAllMocks();
      mockApi.get.mockImplementation(phoneRoute);
      projectIds = Array.from({ length: p }, (_, i) => `p${i + 1}`);
      const view = renderHome();
      await screen.findByText("Review me");
      await waitFor(() => expect(screen.getByText("First todo")).toBeInTheDocument());
      await waitFor(() => expect(pillCount("shipped")).toHaveTextContent("1"));
      expect(urls(), `P=${p}`).toHaveLength(5 + p);
      expect(urls().filter((u) => u.startsWith("/api/projects?"))).toHaveLength(1);
      expect(urls().filter((u) => /\/overview$/.test(u))).toHaveLength(p);
      const specs = urls().filter((u) => u.startsWith("/api/specs?"));
      expect(specs.map((u) => params(u).get("status")).sort()).toEqual(["done", "in_review"]);
      expect(urls().filter((u) => u.startsWith("/api/tasks?")).map((u) => params(u).get("blocked"))).toEqual(["true"]);
      expect(urls().filter((u) => u.startsWith("/api/todo-items"))).toHaveLength(1);
      for (const url of [...specs, ...urls().filter((u) => u.startsWith("/api/tasks?"))]) {
        const q = params(url);
        expect(Number(q.get("limit")), url).toBeLessThanOrEqual(20);
        expect(q.has("offset"), url).toBe(false);
        expect(q.get("team_id"), url).toBe("team-1");
      }
      view.unmount();
    }
  });

  it("a pill adds exactly one lane page: that lane, limit <= 20, offset 0 (AC-02, BR-02)", async () => {
    renderHome();
    await screen.findByText("Review me");
    await waitFor(() => expect(pillCount("shipped")).toHaveTextContent("1"));
    const before = urls().length;
    fireEvent.click(pill(/QUEUE/));
    await screen.findByText("Queued one");
    const added = urls().slice(before);
    expect(added).toHaveLength(1);
    const q = params(added[0]!);
    expect(added[0]).toContain("/api/specs?");
    expect(q.get("status")).toBe("approved");
    expect(Number(q.get("limit"))).toBeLessThanOrEqual(20);
    expect(q.has("offset")).toBe(false);
    expect(q.get("team_id")).toBe("team-1");
  });

  it("going back to a lane already read does not request it again", async () => {
    // The app's own cache policy (a minute fresh), not the test client's gcTime 0.
    renderHome({}, new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: Infinity } } }));
    await screen.findByText("Review me");
    fireEvent.click(pill(/QUEUE/));
    await screen.findByText("Queued one");
    const before = urls().length;
    fireEvent.click(pill(/REVIEW/));
    await screen.findByText("Review me");
    expect(urls()).toHaveLength(before);
  });

  it("Discovery reads the overviews and Shipped the done page already loaded: neither adds a request", async () => {
    world.epics = { p1: [makeEpic({ id: "e9", key: "ALY-109", title: "Empty epic" })] };
    renderHome();
    await screen.findByText("Review me");
    await waitFor(() => expect(pillCount("shipped")).toHaveTextContent("1"));
    const before = urls().length;
    fireEvent.click(pill(/DISCOVERY/));
    await screen.findByText("Empty epic");
    fireEvent.click(pill(/SHIPPED/));
    await screen.findByText("Shipped one");
    expect(urls()).toHaveLength(before);
  });

  it("Building also reads the in-progress tasks (its current-task line): the spec page plus one task page", async () => {
    world.tasksNow = [makeTask({ id: "tk1", key: "ALY-5.1", title: "Working now" })];
    renderHome();
    await screen.findByText("Review me");
    const before = urls().length;
    fireEvent.click(pill(/BUILDING/));
    await screen.findByText("Building one");
    const added = urls().slice(before);
    expect(added.map((u) => `${u.split("?")[0]}:${params(u).get("status")}`).sort()).toEqual(["/api/specs:in_progress", "/api/tasks:in_progress"]);
    expect(added.every((u) => Number(params(u).get("limit")) <= 20 && !params(u).has("offset"))).toBe(true);
  });

  it("leaving a lane cancels its request", async () => {
    renderHome();
    await screen.findByText("Review me");
    let signal: AbortSignal | undefined;
    hold = { match: /status=approved/, release: () => undefined };
    mockApi.get.mockImplementation((url: string, options?: { signal?: AbortSignal }) => {
      if (/status=approved/.test(url)) signal = options?.signal;
      return phoneRoute(url, options);
    });
    fireEvent.click(pill(/QUEUE/));
    await waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);
    fireEvent.click(pill(/REVIEW/));
    await waitFor(() => expect(signal!.aborted).toBe(true));
    expect(screen.queryByText("Queued one")).toBeNull();
  });
});

describe("Team on phones: pills and lane (AC-02, AC-05, BR-02)", () => {
  it("draws the six lane pills with name and count from the overview sums, the selected one aria-current", async () => {
    world.epics = { p1: [makeEpic({ id: "e9", key: "ALY-109" }), makeEpic({ id: "e8", key: "ALY-108" })] };
    renderHome();
    await waitFor(() => expect(pillCount("shipped")).toHaveTextContent("1"));
    const names = within(screen.getByRole("group", { name: "Pipeline lanes" })).getAllByRole("button").map((b) => b.textContent);
    expect(names).toEqual(["DISCOVERY2", "BLUEPRINT19", "REVIEW3", "QUEUE4", "BUILDING4", "SHIPPED1"]);
    expect(pill(/REVIEW/)).toHaveAttribute("aria-current", "true");
    for (const other of [/DISCOVERY/, /BLUEPRINT/, /QUEUE/, /BUILDING/, /SHIPPED/]) expect(pill(other)).toHaveAttribute("aria-current", "false");
    expect(pill(/REVIEW/)).toHaveClass("border-ay-cyan");
    expect(pill(/QUEUE/)).toHaveClass("border-ay-b");
  });

  it("tapping a pill selects it and shows its lane head, cards and Next lane", async () => {
    renderHome();
    await screen.findByText("Review me");
    expect(lane()).toHaveTextContent("REVIEW · 3");
    expect(lane()).toHaveTextContent("status = in_review");
    fireEvent.click(pill(/QUEUE/));
    await screen.findByText("Queued one");
    expect(pill(/QUEUE/)).toHaveAttribute("aria-current", "true");
    expect(pill(/REVIEW/)).toHaveAttribute("aria-current", "false");
    expect(lane()).toHaveAttribute("data-lane", "queue");
    expect(lane()).toHaveTextContent("QUEUE · 4");
    expect(screen.getByRole("button", { name: "Next lane: BUILDING · 4 →" })).toBeInTheDocument();
  });

  it("'Next lane: <name> · N →' moves on to that lane, and Shipped has none", async () => {
    renderHome();
    await screen.findByText("Review me");
    fireEvent.click(screen.getByRole("button", { name: "Next lane: QUEUE · 4 →" }));
    await screen.findByText("Queued one");
    expect(pill(/QUEUE/)).toHaveAttribute("aria-current", "true");
    fireEvent.click(pill(/SHIPPED/));
    await screen.findByText("Shipped one");
    expect(screen.queryByRole("button", { name: /Next lane/ })).toBeNull();
  });

  it("a lane with 0 rows keeps pill 0 and shows the collapsed empty text", async () => {
    byStatus = { ...byStatus, draft: 0 };
    renderHome();
    await screen.findByText("Review me");
    await waitFor(() => expect(pillCount("blueprint")).toHaveTextContent("0"));
    fireEvent.click(pill(/BLUEPRINT/));
    await waitFor(() => expect(document.querySelector("[data-empty]")).not.toBeNull());
    expect(document.querySelector("[data-empty]")).toHaveTextContent("Nothing in blueprint");
    expect(pillCount("blueprint")).toHaveTextContent("0");
  });

  it("a lane whose page came back empty says so although the overview counts rows", async () => {
    world.specs = { ...world.specs, in_review: [] };
    world.specTotals = { ...world.specTotals, in_review: 0 };
    renderHome();
    await waitFor(() => expect(document.querySelector("[data-empty]")).not.toBeNull());
    expect(document.querySelector("[data-empty]")).toHaveTextContent("Nothing in review");
    expect(pillCount("review")).toHaveTextContent("3");
  });

  it("a failed lane request shows Retry for that lane only and the pill counts stay", async () => {
    renderHome();
    await screen.findByText("Review me");
    world.failUrl = /status=approved/;
    fireEvent.click(pill(/QUEUE/));
    const strip = await screen.findByRole("region", { name: "QUEUE lane error" });
    expect(strip).toHaveTextContent("QUEUE lane couldn't load.");
    expect(pillCount("queue")).toHaveTextContent("4");
    expect(pillCount("review")).toHaveTextContent("3");
    world.failUrl = null;
    const before = urls().length;
    fireEvent.click(within(strip).getByRole("button", { name: /retry/i }));
    await screen.findByText("Queued one");
    expect(urls().slice(before)).toHaveLength(1);
    expect(urls().slice(before)[0]).toContain("status=approved");
  });

  it("keeps the counts when the selected list is slow: the counts do not wait for the lane", async () => {
    hold = { match: /status=in_review/, release: () => undefined };
    renderHome();
    await waitFor(() => expect(pillCount("blueprint")).toHaveTextContent("19"));
    expect(pillCount("review")).toHaveTextContent("3");
    expect(lane()).toHaveAttribute("data-state", "pending");
  });

});

describe("Team on phones: arrangement (AC-06)", () => {
  it("draws the header, the divider, the pills, the lane, the epics strip and the todos in the board order", async () => {
    renderHome();
    await screen.findByText("Review me");
    await screen.findByText("First todo");
    const order = [
      screen.getByText("$ allye / home"),
      screen.getByText("← NOT CONCLUDED"),
      screen.getByRole("group", { name: "Pipeline lanes" }),
      lane(),
      screen.getByRole("region", { name: "Epics in flight" }),
      screen.getByRole("region", { name: "My todos" }),
    ];
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING, `block ${i}`).toBeTruthy();
    }
    expect(screen.getByText("MOVING →")).toBeInTheDocument();
    expect(screen.queryByTestId("home-lede")).toBeNull();
  });

  it("header: full-width toggle, no team chip, title one step below the desktop one", async () => {
    renderHome({ team: { id: "team-1", name: "Allye" }, teams: [{ id: "team-1", name: "Allye", prefix: "ALLY" }] });
    await screen.findByText("Review me");
    expect(screen.getByRole("group", { name: "View" })).toHaveClass("w-full");
    expect(screen.queryByText("ALLY")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("text-ay-4xl");
  });

  it("epics strip: key, done/total, title and the done-versus-rest bar, from the overview only", async () => {
    renderHome();
    const card = await waitFor(() => {
      const el = document.querySelector('[data-epic="ALY-100"]') as HTMLElement;
      expect(el).not.toBeNull();
      return el;
    });
    expect(card).toHaveTextContent("ALY-100");
    expect(card).toHaveTextContent("2/5");
    expect(card).toHaveTextContent("In flight");
    expect(card.querySelector('[data-segment="done"]')).not.toBeNull();
    expect(card.querySelector('[data-segment="rest"]')).not.toBeNull();
    expect(screen.getByRole("region", { name: "Epics in flight" })).toHaveTextContent("EPICS IN FLIGHT · 1");
    // No chip, no derived line, no "partial" marker on the phone card.
    expect(card).not.toHaveTextContent(/partial|in progress/i);
  });

  it("todos strip shows four pending todos at most, 'All →' and no 'only you see these'", async () => {
    todos = Array.from({ length: 6 }, (_, i) => makeTodo({ id: `t${i}`, title: `Todo ${i}` }));
    renderHome();
    const strip = await screen.findByRole("region", { name: "My todos" });
    await within(strip).findByText("Todo 0");
    expect(within(strip).getAllByRole("checkbox", { name: /^Complete / })).toHaveLength(4);
    expect(within(strip).getByRole("link", { name: "All →" })).toHaveAttribute("href", "/todos");
    expect(strip).not.toHaveTextContent("only you see these");
    expect(within(strip).getByPlaceholderText("add a todo… ↵")).toBeInTheDocument();
  });
});
