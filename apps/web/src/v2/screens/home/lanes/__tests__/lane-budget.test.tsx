import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";

const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/services/api", () => ({ default: mockApi }));

const allPages = vi.hoisted(() => ({ spy: vi.fn() }));
vi.mock("@/services/projects-api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/projects-api")>();
  allPages.spy.mockImplementation(original.fetchAllPages);
  return { ...original, fetchAllPages: allPages.spy };
});

import { useMeLanes } from "../use-me-lanes";
import { useTeamLanes } from "../use-team-lanes";

const TEAM = "team-1";

const wrapPage = (items: unknown[], total = items.length) => ({
  data: { data: { statusCode: 200, message: "ok", data: items, pagination: { limit: 20, offset: 0, total } } },
});
const wrapOne = (data: unknown) => ({ data: { data: { statusCode: 200, message: "ok", data } } });

const projects = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, key: `P${i + 1}` }));
const overview = { epics: [{ id: "e0", key: "E-0", title: "x", status: "planned", progress: { done: 0, total: 0, percent: 0 } }], velocity_specs_per_week: 1 };

let nProjects = 1;
let projectsTotal: number | undefined;
let failUrl: RegExp | null = null;
let foreign = false;

function route(url: string) {
  if (failUrl?.test(url)) return Promise.reject(new Error("boom"));
  if (url.startsWith("/api/projects?")) return Promise.resolve(wrapPage(foreign ? [] : projects(nProjects), projectsTotal));
  if (/^\/api\/projects\/[^/]+\/overview/.test(url)) return Promise.resolve(wrapOne(overview));
  if (url.startsWith("/api/epics?")) return Promise.resolve(wrapPage([]));
  if (url.startsWith("/api/specs?")) {
    const status = new URLSearchParams(url.split("?")[1]).get("status");
    return Promise.resolve(wrapPage(foreign ? [] : [{ id: `s-${status}`, key: "ALY-1", priority: "high", updated_at: new Date().toISOString() }], foreign ? 0 : 57));
  }
  if (url.startsWith("/api/tasks?")) return Promise.resolve(wrapPage(foreign ? [] : [{ id: "t1" }]));
  if (url.startsWith("/api/todo-items")) return Promise.resolve({ data: { data: [{ id: "td1" }] } });
  return Promise.reject(new Error(`unexpected ${url}`));
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

const urls = () => mockApi.get.mock.calls.map((call) => call[0] as string);
const params = (url: string) => new URLSearchParams(url.split("?")[1] ?? "");
const lists = () => urls().filter((url) => !/\/overview$/.test(url) && !url.startsWith("/api/todo-items"));

beforeEach(() => {
  vi.clearAllMocks();
  nProjects = 1;
  projectsTotal = undefined;
  failUrl = null;
  foreign = false;
  mockApi.get.mockImplementation(route);
  teamScopeStore.setReady(TEAM, true);
});
afterEach(() => teamScopeStore.reset());

describe("request budget (AC-04)", () => {
  for (const p of [1, 3]) {
    it(`Team view issues exactly 9 + P requests (P=${p})`, async () => {
      nProjects = p;
      const { wrapper } = setup();
      const { result } = renderHook(() => useTeamLanes(), { wrapper });
      await waitFor(() => expect(result.current.discovery.status).toBe("success"));
      await waitFor(() => expect(result.current.shipped.status).toBe("success"));
      await waitFor(() => expect(result.current.todos.status).toBe("success"));
      expect(urls()).toHaveLength(9 + p);
      expect(urls().filter((u) => u.startsWith("/api/projects?"))).toHaveLength(1);
      expect(urls().filter((u) => /\/overview$/.test(u))).toHaveLength(p);
      expect(urls().filter((u) => u.startsWith("/api/specs?"))).toHaveLength(5);
      expect(urls().filter((u) => u.startsWith("/api/tasks?"))).toHaveLength(2);
      expect(urls().filter((u) => u.startsWith("/api/todo-items"))).toHaveLength(1);
      expect(result.current.discovery.rows).toHaveLength(p);
      assertRules(50);
    });

    it(`Me view issues exactly 7 + 2P requests (P=${p})`, async () => {
      nProjects = p;
      const { wrapper } = setup();
      const { result } = renderHook(() => useMeLanes(), { wrapper });
      await waitFor(() => expect(result.current.epics.status).toBe("success"));
      await waitFor(() => expect(result.current.myShipped.status).toBe("success"));
      await waitFor(() => expect(result.current.todos.status).toBe("success"));
      expect(urls()).toHaveLength(7 + 2 * p);
      expect(urls().filter((u) => u.startsWith("/api/epics?"))).toHaveLength(p);
      expect(urls().filter((u) => u.startsWith("/api/specs?"))).toHaveLength(3);
      expect(urls().filter((u) => u.startsWith("/api/tasks?"))).toHaveLength(2);
      assertRules(50);
    });
  }

  it("Me with one project is 9", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useMeLanes(), { wrapper });
    await waitFor(() => expect(result.current.epics.status).toBe("success"));
    await waitFor(() => expect(result.current.todos.status).toBe("success"));
    await waitFor(() => expect(result.current.myTasks.status).toBe("success"));
    expect(urls()).toHaveLength(9);
  });

  it("Team and Me share their identical requests in one cache (review, blocked, todos, overview)", async () => {
    const { wrapper } = setup();
    const team = renderHook(() => useTeamLanes(), { wrapper });
    const me = renderHook(() => useMeLanes(), { wrapper });
    await waitFor(() => expect(team.result.current.todos.status).toBe("success"));
    await waitFor(() => expect(me.result.current.epics.status).toBe("success"));
    await waitFor(() => expect(me.result.current.myTasks.status).toBe("success"));
    await waitFor(() => expect(team.result.current.shipped.status).toBe("success"));
    // Team 10 + Me 9 - shared (projects, overview, review, blocked, todos) = 5
    expect(urls()).toHaveLength(10 + 9 - 5);
    expect(new Set(urls()).size).toBe(urls().length);
  });

  function assertRules(maxMe: number) {
    for (const url of lists()) {
      const q = params(url);
      const limit = Number(q.get("limit"));
      expect(limit, url).toBeGreaterThan(0);
      expect(limit, url).toBeLessThanOrEqual(q.get("owner_id") || q.get("mine") ? maxMe : 20);
      expect(q.has("offset"), url).toBe(false);
      // `/epics?project_id` is addressed by project: the project fixes the team (ALY-156 BR-09, exempt).
      if (url.startsWith("/api/epics?")) expect(q.has("team_id"), url).toBe(false);
      else expect(q.get("team_id"), url).toBe(TEAM);
    }
    expect(urls().filter((u) => u.startsWith("/api/todo-items") && u.includes("team_id"))).toHaveLength(0);
    expect(allPages.spy).not.toHaveBeenCalled();
  }
});

describe("lane behavior", () => {
  it("projects beyond the first page flag the Discovery lanes approximate (Team and Me)", async () => {
    nProjects = 20;
    projectsTotal = 23;
    const { wrapper } = setup();
    const team = renderHook(() => useTeamLanes(), { wrapper });
    const me = renderHook(() => useMeLanes(), { wrapper });
    await waitFor(() => expect(team.result.current.discovery.status).toBe("success"));
    await waitFor(() => expect(me.result.current.discovery.status).toBe("success"));
    expect(team.result.current.projects).toMatchObject({ total: 23, shown: 20, truncated: true });
    expect(team.result.current.discovery.approximate).toBe(true);
    expect(team.result.current.epicsInFlight.approximate).toBe(true);
    expect(team.result.current.velocity.approximate).toBe(true);
    expect(me.result.current.discovery.approximate).toBe(true);
  });

  it("a complete projects page keeps Discovery exact", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useTeamLanes(), { wrapper });
    await waitFor(() => expect(result.current.discovery.status).toBe("success"));
    expect(result.current.discovery.approximate).toBe(false);
    expect(result.current.velocity.approximate).toBe(false);
  });

  it("the Me own-spec page is sorted newest first, one page, no offset", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useMeLanes(), { wrapper });
    await waitFor(() => expect(result.current.mySpecs.status).toBe("success"));
    const mine = urls().find((u) => u.startsWith("/api/specs?") && u.includes("owner_id=me") && u.includes("draft"));
    expect(params(mine ?? "").get("sort")).toBe("-updated_at");
    expect(params(mine ?? "").get("limit")).toBe("50");
  });

  it("count is the response total, rows are capped and deduped, truncation is exposed (D-06)", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useTeamLanes(), { wrapper });
    await waitFor(() => expect(result.current.review.status).toBe("success"));
    expect(result.current.review).toMatchObject({ total: 57, shown: 1, truncated: true });
    expect(result.current.tasksNow).toMatchObject({ total: 1, truncated: false });
  });

  it("a failing lane fails alone and keeps the others painted (AC-05)", async () => {
    failUrl = /status=in_review/;
    const { wrapper } = setup();
    const { result } = renderHook(() => useTeamLanes(), { wrapper });
    await waitFor(() => expect(result.current.review.status).toBe("error"));
    await waitFor(() => expect(result.current.queue.status).toBe("success"));
    expect(result.current.review.error).toBeInstanceOf(Error);
    expect(result.current.blueprint.status).toBe("success");
    expect(result.current.tasksNow.status).toBe("success");
    failUrl = null;
    await act(async () => result.current.review.refetch());
    await waitFor(() => expect(result.current.review.status).toBe("success"));
  });

  it("a team the user is not in gives empty lanes, not errors (AC-07)", async () => {
    foreign = true;
    teamScopeStore.setReady("foreign-team", true);
    const { wrapper } = setup();
    const { result } = renderHook(() => useTeamLanes(), { wrapper });
    await waitFor(() => expect(result.current.shipped.status).toBe("success"));
    await waitFor(() => expect(result.current.discovery.status).toBe("success"));
    for (const lane of [result.current.blueprint, result.current.review, result.current.queue, result.current.building, result.current.discovery, result.current.tasksNow]) {
      expect(lane).toMatchObject({ status: "success", rows: [], total: 0 });
    }
    expect(lists().every((url) => params(url).get("team_id") === "foreign-team")).toBe(true);
    expect(lists().length).toBeGreaterThan(0);
  });

  it("unset scope is unscoped and enabled; pending waits", async () => {
    teamScopeStore.reset();
    const a = setup();
    const unscoped = renderHook(() => useTeamLanes(), { wrapper: a.wrapper });
    await waitFor(() => expect(unscoped.result.current.blueprint.status).toBe("success"));
    expect(lists().every((url) => !params(url).has("team_id"))).toBe(true);
    unscoped.unmount();

    mockApi.get.mockClear();
    teamScopeStore.setPending();
    const b = setup();
    renderHook(() => useTeamLanes(), { wrapper: b.wrapper });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(lists()).toHaveLength(0);
  });

  it("a team change uses new keys (new requests with the new team_id)", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useTeamLanes(), { wrapper });
    await waitFor(() => expect(result.current.blueprint.status).toBe("success"));
    mockApi.get.mockClear();
    act(() => teamScopeStore.setReady("team-2", true));
    await waitFor(() => expect(lists().length).toBeGreaterThan(0));
    expect(lists().every((url) => params(url).get("team_id") === "team-2")).toBe(true);
  });
});
