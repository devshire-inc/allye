import { screen, waitFor, within } from "@testing-library/react";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { ago, emptyWorld, makeSpec, makeTask, route, type World } from "./team-world";

/** Review cards and Needs you (ALY-186.3, AC-04), through the real screen. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

let world: World;
const lane = (id: string) => document.querySelector(`[data-lane="${id}"]`) as HTMLElement;
const cards = (id: string) => Array.from(lane(id).querySelectorAll("[data-card]")) as HTMLElement[];

function renderHome(role: MatrixRole = "admin") {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(<Dashboard />);
}

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyWorld();
  mockApi.get.mockImplementation((url: string) => route(world, url));
  teamScopeStore.setReady("team-1", true);
});
afterEach(() => teamScopeStore.reset());

const review = (over: Record<string, unknown> = {}) =>
  makeSpec({
    id: "r1",
    key: "ALY-59",
    status: "in_review",
    title: "Review and browse tenant memories",
    owner: { id: "u2", name: "Ana Lima" },
    approvals_on_current: 0,
    task_stats: { total: 6, done: 0, cancelled: 1 },
    updated_at: ago(5),
    submitted_at: ago(2),
    ...over,
  });

describe("Review cards", () => {
  it("shows key, updated age from submitted_at, title, owner, tasks, approvals and an Open review link", async () => {
    world.specs = { in_review: [review()] };
    renderHome();
    await waitFor(() => expect(cards("review")).toHaveLength(1));
    const [card] = cards("review");
    expect(card).toHaveTextContent("ALY-59");
    expect(card).toHaveTextContent("updated 2d");
    expect(card).toHaveTextContent("5 tasks");
    expect(card).toHaveTextContent("· 0 approvals");
    expect(within(card!).getByRole("img", { name: "Ana Lima" })).toBeInTheDocument();
    expect(within(card!).getByRole("link", { name: "Review and browse tenant memories" })).toHaveAttribute("href", "/projects/ALY/specs/ALY-59");
    expect(within(card!).getByRole("link", { name: "Open review" })).toHaveAttribute("href", "/projects/ALY/specs/ALY-59");
    expect(within(card!).queryByRole("button")).toBeNull();
  });

  it("falls back to updated_at for the age and warns about 0 tasks", async () => {
    world.specs = { in_review: [review({ submitted_at: undefined, task_stats: { total: 2, done: 0, cancelled: 2 } })] };
    renderHome();
    await waitFor(() => expect(cards("review")).toHaveLength(1));
    const [card] = cards("review");
    expect(card).toHaveTextContent("updated 5d");
    const tasks = within(card!).getByText("0 tasks");
    expect(tasks.className).toContain("text-ay-warn");
  });

  it.each(MATRIX_ROLES.map((role) => [role, role !== "viewer"] as const))(
    "highlights needs you (cyan border and halo) only for roles with projects:update: %s",
    async (role, highlighted) => {
      world.specs = { in_review: [review()] };
      renderHome(role);
      await waitFor(() => expect(cards("review")).toHaveLength(1));
      const [card] = cards("review");
      expect(card!.className.includes("border-ay-cyan")).toBe(highlighted);
      expect(card!.className.includes("ring-ay-glow")).toBe(highlighted);
      expect(within(card!).getByRole("link", { name: "Open review" })).toBeInTheDocument();
    },
  );
});

describe("Needs you", () => {
  const blocked = makeTask({
    id: "t2",
    key: "ALY-123.2",
    title: "Run the three flows",
    spec: { id: "gone", key: "ALY-123", title: "HML flows", status: "in_progress" },
    blocked: true,
    blocked_by: [{ key: "ALY-123.1", status: "in_progress" }],
  });

  it("lists blocked tasks as X waits on Y (status), with no blocker title, linking to the task", async () => {
    world.specs = { in_review: [review()] };
    world.blocked = [blocked];
    renderHome();
    const section = await screen.findByRole("region", { name: "Needs you" });
    expect(section).toHaveTextContent("NEEDS YOU · 1");
    const link = within(section).getByRole("link");
    expect(link).toHaveTextContent("ALY-123.2 waits on ALY-123.1 (in_progress)");
    expect(link).toHaveAttribute("href", "/projects/ALY/tasks/ALY-123.2");
    expect(section).not.toHaveTextContent("HML flows");
    expect(section).not.toHaveTextContent("Run the three flows");
    expect(section.textContent).not.toContain("· you");
    expect(lane("review").contains(section)).toBe(true);
  });

  it("keeps the Review column open for the list when no spec is in review", async () => {
    world.blocked = [blocked];
    renderHome();
    await screen.findByRole("region", { name: "Needs you" });
    expect(lane("review")).toHaveAttribute("data-state", "ready");
  });

  it("draws nothing when no task is blocked", async () => {
    world.specs = { in_review: [review()] };
    renderHome();
    await waitFor(() => expect(cards("review")).toHaveLength(1));
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  });
});
