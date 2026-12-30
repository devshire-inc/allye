import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { LocationProbe } from "../../__tests__/LocationProbe";
import { emptyWorld, makeEpic, makeSpec, route, type World } from "./team-world";

/** Discovery and Blueprint cards (ALY-186.2, AC-02, AC-03), through the real screen. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: World;
const lane = (id: string) => document.querySelector(`[data-lane="${id}"]`) as HTMLElement;

function renderHome(role: Parameters<typeof roleAuth>[0] = "admin") {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(
    <>
      <Dashboard />
      <LocationProbe />
    </>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyWorld();
  mockApi.get.mockImplementation((url: string) => route(world, url));
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

const epics = (n: number) => Array.from({ length: n }, (_, i) => makeEpic({ id: `e${i}`, key: `ALY-${100 + i}`, title: `Epic ${i}` }));

describe("Discovery cards", () => {
  it("shows an epic with 0 specs with its key, title, 0 specs and a dashed card", async () => {
    world.epics = { p1: epics(1) };
    renderHome();
    const card = await waitFor(() => {
      const el = lane("discovery").querySelector("[data-card]") as HTMLElement;
      expect(el).not.toBeNull();
      return el;
    });
    expect(card).toHaveTextContent("ALY-100");
    expect(card).toHaveTextContent("EPIC");
    expect(card).toHaveTextContent("Epic 0");
    expect(card).toHaveTextContent("0 specs");
    expect(card.className).toContain("border-dashed");
    expect(within(card).getByRole("link", { name: "Epic 0" })).toHaveAttribute("href", "/projects/ALY/epics/ALY-100");
  });

  it("opens the epic page with the spec composer request from New spec", async () => {
    world.epics = { p1: epics(1) };
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "New spec in ALY-100" }));
    expect(screen.getByTestId("location").textContent).toBe("/projects/ALY/epics/ALY-100");
    expect(screen.getByTestId("search").textContent).toBe("?new=spec");
  });

  it("hides New spec from a viewer, who can still open the epic", async () => {
    world.epics = { p1: epics(1) };
    renderHome("viewer");
    await screen.findByRole("link", { name: "Epic 0" });
    expect(screen.queryByRole("button", { name: /New spec/ })).toBeNull();
  });

  it("shows four epics and +N more epics, which reveals the rest", async () => {
    world.epics = { p1: epics(6) };
    renderHome();
    const more = await screen.findByRole("button", { name: "+2 more epics" });
    expect(lane("discovery").querySelectorAll("[data-card]")).toHaveLength(4);
    fireEvent.click(more);
    expect(lane("discovery").querySelectorAll("[data-card]")).toHaveLength(6);
    expect(screen.queryByRole("button", { name: /more epics/ })).toBeNull();
  });
});

describe("Blueprint cards", () => {
  const E = { id: "e1", key: "ALY-93", title: "Security testing" };
  it("groups drafts by epic with the 0-task count and the No epic group last", async () => {
    world.specs = {
      draft: [
        makeSpec({ id: "a", key: "ALY-130", epic: null, task_stats: { total: 0, done: 0, cancelled: 0 } }),
        makeSpec({ id: "b", key: "ALY-1", epic: E, task_stats: { total: 0, done: 0, cancelled: 0 } }),
        makeSpec({ id: "c", key: "ALY-2", epic: E, task_stats: { total: 3, done: 0, cancelled: 0 } }),
        makeSpec({ id: "d", key: "ALY-131", epic: null, task_stats: { total: 2, done: 0, cancelled: 2 } }),
      ],
    };
    renderHome();
    await waitFor(() => expect(lane("blueprint").querySelectorAll("[data-card]")).toHaveLength(2));
    const [epic, none] = Array.from(lane("blueprint").querySelectorAll("[data-card]")) as HTMLElement[];
    expect(epic).toHaveTextContent("ALY-93");
    expect(epic).toHaveTextContent("Security testing");
    expect(epic).toHaveTextContent("2 draft specs · 1 with 0 tasks");
    expect(none).toHaveTextContent("NO EPIC");
    expect(none).toHaveTextContent("ALY-130 · ALY-131");
    expect(none).toHaveTextContent("2 draft specs · 2 with 0 tasks");
    expect(epic!.querySelectorAll(".bg-ay-warn")).toHaveLength(1);
    expect(none!.querySelectorAll(".bg-ay-warn")).toHaveLength(2);
  });
});
