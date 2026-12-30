import { screen, waitFor, within } from "@testing-library/react";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { ago, emptyWorld, makeSpec, makeTask, route, type World } from "./team-world";

/** Queue, Building and Shipped cards (ALY-186.4, AC-05, AC-06, AC-07), through the real screen. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: World;
const lane = (id: string) => document.querySelector(`[data-lane="${id}"]`) as HTMLElement;
const cards = (id: string) => Array.from(lane(id).querySelectorAll("[data-card]")) as HTMLElement[];

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyWorld();
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  mockApi.get.mockImplementation((url: string) => route(world, url));
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

const render = () => renderWithProviders(<Dashboard />);

describe("Queue cards", () => {
  const approved = (key: string, priority: string, total: number, cancelled = 0) =>
    makeSpec({ id: key, key, status: "approved", priority, title: `Title ${key}`, task_stats: { total, done: 0, cancelled } });

  it("numbers the specs by priority then key and shows N tasks and the priority", async () => {
    world.specs = { approved: [approved("ALY-125", "medium", 4), approved("ALY-79", "high", 6), approved("ALY-57", "high", 1), approved("ALY-9", "high", 3, 1)] };
    render();
    await waitFor(() => expect(cards("queue")).toHaveLength(4));
    const found = cards("queue");
    expect(found.map((c) => c.textContent?.match(/#\d+ALY-\d+/)?.[0])).toEqual(["#1ALY-9", "#2ALY-57", "#3ALY-79", "#4ALY-125"]);
    expect(found[0]).toHaveTextContent("2 tasks · high priority");
    expect(found[1]).toHaveTextContent("1 task · high priority");
    expect(found[3]).toHaveTextContent("4 tasks · medium priority");
    expect(found[0]).toHaveAttribute("href", "/projects/ALY/specs/ALY-9");
  });

  it("flags an approved spec with no non-cancelled task as 0 tasks, can't start, with a warn border", async () => {
    world.specs = { approved: [approved("ALY-60", "medium", 3, 3)] };
    render();
    await waitFor(() => expect(cards("queue")).toHaveLength(1));
    const [card] = cards("queue");
    expect(card).toHaveTextContent("0 tasks · can't start");
    expect(card!.className).toContain("border-ay-warn");
    expect(card).not.toHaveTextContent("priority");
  });
});

describe("Building cards", () => {
  const building = (key: string, id: string, total: number, done: number, cancelled = 0) =>
    makeSpec({ id, key, status: "in_progress", title: `Build ${key}`, task_stats: { total, done, cancelled } });

  it("shows the done over open tasks bar, the fraction and the current task of the spec", async () => {
    world.specs = { in_progress: [building("ALY-78", "s78", 6, 3, 1)] };
    world.tasksNow = [makeTask({ id: "t9", key: "ALY-9.1", spec: { id: "other", key: "ALY-9", title: "x", status: "in_progress" } }), makeTask({ id: "t1", key: "ALY-78.4", title: "Update documentation", spec: { id: "s78", key: "ALY-78", title: "x", status: "in_progress" } })];
    render();
    await waitFor(() => expect(cards("building")).toHaveLength(1));
    const [card] = cards("building");
    expect(card).toHaveTextContent("3/5");
    const bar = within(card!).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "3");
    expect(bar).toHaveAttribute("aria-valuemax", "5");
    expect((bar.firstElementChild as HTMLElement).style.width).toBe("60%");
    expect((bar.firstElementChild as HTMLElement).className).toContain("bg-ay-blue");
    expect(card).toHaveTextContent("ALY-78.4 Update documentation");
    expect(card!.className).not.toContain("border-ay-red");
  });

  it("shows the blocked line instead, with a red bar and border, when a blocked task belongs to the spec", async () => {
    world.specs = { in_progress: [building("ALY-123", "s123", 3, 1)] };
    world.tasksNow = [makeTask({ id: "t1", key: "ALY-123.1", spec: { id: "s123", key: "ALY-123", title: "x", status: "in_progress" } })];
    world.blocked = [makeTask({ id: "t2", key: "ALY-123.2", spec: { id: "s123", key: "ALY-123", title: "x", status: "in_progress" }, blocked: true, blocked_by: [{ key: "ALY-123.1", status: "in_progress" }] })];
    render();
    await waitFor(() => expect(cards("building")).toHaveLength(1));
    const [card] = cards("building");
    await waitFor(() => expect(card).toHaveTextContent("ALY-123.2 waits on ALY-123.1 (in_progress)"));
    expect(card).not.toHaveTextContent("ALY-123.1 Do the thing");
    expect(card!.className).toContain("border-ay-red");
    expect((within(card!).getByRole("progressbar").firstElementChild as HTMLElement).className).toContain("bg-ay-red");
  });
});

describe("Shipped cards", () => {
  it("lists specs done within 7 days with updated age from done_at, a two-line title and no epic card", async () => {
    world.specs = {
      done: [
        makeSpec({ id: "x1", key: "ALY-173", status: "done", title: "Archive the tables", updated_at: ago(6), done_at: ago(1) }),
        makeSpec({ id: "x2", key: "ALY-100", status: "done", title: "Old one", updated_at: ago(30) }),
      ],
    };
    render();
    await waitFor(() => expect(cards("shipped")).toHaveLength(1));
    const [card] = cards("shipped");
    expect(card).toHaveTextContent("ALY-173");
    expect(card).toHaveTextContent("updated 1d");
    expect(within(card!).getByText("Archive the tables").className).toContain("line-clamp-2");
    expect(card).toHaveAttribute("href", "/projects/ALY/specs/ALY-173");
    expect(screen.queryByText("EPIC")).toBeNull();
  });
});
