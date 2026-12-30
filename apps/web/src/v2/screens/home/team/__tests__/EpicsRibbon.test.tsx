import { screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { emptyWorld, makeEpic, makeSpec, route, type World } from "./team-world";

/** Epics in flight ribbon and Live slot (ALY-186.5, AC-08, AC-09), through the real screen. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: World;

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyWorld();
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  mockApi.get.mockImplementation((url: string) => route(world, url));
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

const E = { id: "e1", key: "ALY-66", title: "UI v2" };
const inFlight = makeEpic({ id: "e1", key: "ALY-66", title: "UI v2", status: "in_progress", progress: { done: 11, total: 13, percent: 85 } });
const spec = (id: string, status: string, epic: typeof E | null = E) => makeSpec({ id, key: `ALY-${id}`, status, epic });

describe("Epics in flight ribbon", () => {
  it("shows key, chip, done/total specs from progress, title and the segment bar with the derived line", async () => {
    world.epics = { p1: [inFlight, makeEpic({ id: "e2", key: "ALY-67", status: "planned" })] };
    world.specs = { in_progress: [spec("1", "in_progress")], approved: [spec("2", "approved")], draft: [spec("3", "draft", null)] };
    renderWithProviders(<Dashboard />);
    const ribbon = await screen.findByRole("region", { name: "Epics in flight" });
    await waitFor(() => expect(ribbon).toHaveTextContent("1 in progress · 1 approved"));
    expect(ribbon).toHaveTextContent("EPICS IN FLIGHT · epic.status = in_progress · 1");
    const card = within(ribbon).getByRole("link");
    expect(card).toHaveAttribute("href", "/projects/ALY/epics/ALY-66");
    expect(card).toHaveTextContent("ALY-66");
    expect(card).toHaveTextContent("In progress");
    expect(card).toHaveTextContent("11/13");
    expect(card).toHaveTextContent("UI v2");
    expect(within(card).getByRole("img", { name: "Specs by status: Done 11, In progress 1, Approved 1" })).toBeInTheDocument();
    expect(card.querySelectorAll("[data-segment]")).toHaveLength(3);
    expect(card).not.toHaveTextContent("partial");
    expect(card).not.toHaveTextContent("active");
  });

  it("labels the epic partial when a contributing lane has more rows than the loaded page", async () => {
    world.epics = { p1: [inFlight] };
    world.specs = { in_progress: [spec("1", "in_progress")] };
    world.specTotals = { approved: 30 };
    world.specs.approved = [spec("2", "approved")];
    renderWithProviders(<Dashboard />);
    const ribbon = await screen.findByRole("region", { name: "Epics in flight" });
    await waitFor(() => expect(ribbon).toHaveTextContent("partial"));
  });

  it("draws no ribbon when no epic is in progress", async () => {
    world.epics = { p1: [makeEpic({ status: "planned" })] };
    renderWithProviders(<Dashboard />);
    await screen.findByTestId("home-lede");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Epics in flight" })).toBeNull());
  });
});

describe("Live slot", () => {
  it("is a dashed slot labelled later, with no request of its own", async () => {
    renderWithProviders(<Dashboard />);
    const slot = await screen.findByTestId("live-slot");
    expect(slot.className).toContain("border-dashed");
    expect(slot).toHaveTextContent("later");
    expect(slot).toHaveTextContent("Allye Live");
    expect(mockApi.get.mock.calls.map((c) => c[0] as string).filter((u) => /live|agent/.test(u))).toEqual([]);
  });

  it("sits between the lede, the ribbon and the lanes in board order", async () => {
    world.epics = { p1: [inFlight] };
    renderWithProviders(<Dashboard />);
    const ribbon = await screen.findByRole("region", { name: "Epics in flight" });
    const lede = screen.getByTestId("home-lede");
    const slot = screen.getByTestId("live-slot");
    const lanes = screen.getByRole("group", { name: "Pipeline lanes" });
    const after = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(lede, slot) && after(slot, ribbon) && after(ribbon, lanes)).toBe(true);
  });
});
