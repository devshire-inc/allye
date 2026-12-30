import { screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { emptyWorld, makeEpic, makeSpec, route, type World } from "./team-world";

/** Team view lede, brackets and lane grid (ALY-186.1, AC-01, AC-09, AC-10), through the real screen. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: World;
const lane = (id: string) => document.querySelector(`[data-lane="${id}"]`) as HTMLElement;
const count = (id: string) => screen.getByTestId(`lane-count-${id}`);

function renderHome() {
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(<Dashboard />);
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyWorld();
  mockApi.get.mockImplementation((url: string) => route(world, url));
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

function fill() {
  world.epics = { p1: [makeEpic({ id: "e1", key: "ALY-100" }), makeEpic({ id: "e2", key: "ALY-101" })] };
  world.specs = {
    draft: [makeSpec({ id: "d1", key: "ALY-2", status: "draft" })],
    in_review: [makeSpec({ id: "r1", key: "ALY-3", status: "in_review" })],
    approved: [makeSpec({ id: "a1", key: "ALY-4", status: "approved" })],
    in_progress: [makeSpec({ id: "b1", key: "ALY-5", status: "in_progress" })],
    done: [makeSpec({ id: "x1", key: "ALY-6", status: "done" })],
  };
  world.specTotals = { draft: 19, in_review: 3, approved: 4, in_progress: 4 };
  world.velocity = 27.5;
}

describe("Team view lede and brackets", () => {
  it("writes the lede from the lane counts and the specs per week (BR-10)", async () => {
    fill();
    renderHome();
    const lede = await screen.findByTestId("home-lede");
    await waitFor(() =>
      expect(lede).toHaveTextContent(
        "24 not concluded (2 epics with 0 specs · 19 draft · 3 in review) · 9 moving (4 approved · 4 in progress · 1 done in 7 days) · 27.5 specs/week",
      ),
    );
  });

  it("shows a dash for a group while one of its lanes has not loaded", async () => {
    world.failUrl = /status=in_review/;
    fill();
    renderHome();
    const lede = await screen.findByTestId("home-lede");
    await waitFor(() => expect(lede).toHaveTextContent("– not concluded"));
    expect(lede).toHaveTextContent("9 moving");
  });

  it("draws NOT CONCLUDED over the first three lanes and MOVING over the last three", async () => {
    fill();
    renderHome();
    const first = await waitFor(() => {
      const el = document.querySelector('[data-bracket="not-concluded"]') as HTMLElement;
      expect(el).toHaveTextContent("NOT CONCLUDED · 24");
      return el;
    });
    expect(first).toHaveTextContent("before approval");
    const second = document.querySelector('[data-bracket="moving"]') as HTMLElement;
    expect(second).toHaveTextContent("MOVING · 9");
    expect(second).toHaveTextContent("approved → done");
    const groups = [first, second].map((el) => el.parentElement as HTMLElement);
    expect(within(groups[0]!).getAllByRole("region").map((el) => el.getAttribute("data-lane"))).toEqual(["discovery", "blueprint", "review"]);
    expect(within(groups[1]!).getAllByRole("region").map((el) => el.getAttribute("data-lane"))).toEqual(["queue", "building", "shipped"]);
    expect(groups[0]!.parentElement!.className).toContain("lg:grid-cols-2");
  });

  it("keeps the six lanes with their real status and total, and the collapsed strip for an empty lane", async () => {
    fill();
    world.epics = {};
    renderHome();
    await waitFor(() => expect(count("blueprint")).toHaveTextContent("19"));
    expect(lane("discovery")).toHaveAttribute("data-state", "collapsed");
    expect(lane("blueprint")).toHaveTextContent("status = draft");
    expect(screen.getByText("showing 1 of 19")).toBeInTheDocument();
    for (const tag of ["exists", "derived", "api+"]) expect(screen.queryByText(tag, { exact: true })).toBeNull();
  });
});
