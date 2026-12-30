import { screen, waitFor } from "@testing-library/react";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../../Dashboard";
import { ago } from "../../team/__tests__/team-world";
import { emptyMeWorld, makeSpec, myTask, routeMe, type MeWorld } from "./me-world";

/**
 * Role matrix of the Me view (ALY-187, BR-06 access parity): the Me board adds no gate of its own. It reuses the
 * Team cards, so it carries exactly their two gated pieces: "New spec" on a Discovery card (`project.spec.create`)
 * and the "needs you" halo of Review (`spec.update`). The todos strip, the open tasks list and every link are
 * shown to every role (the API rejects what a role may not do).
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

const CAN: Record<MatrixRole, boolean> = { viewer: false, member: true, "projects:manage": true, admin: true };
let world: MeWorld;

beforeEach(() => {
  vi.clearAllMocks();
  world = emptyMeWorld();
  world.epics = { p1: [{ id: "e5", project_id: "p1", key: "ALY-109", title: "Plans", status: "planned", progress: { done: 0, total: 0, percent: 0 }, created_by: "u1", created_at: ago(2) }] };
  world.review = [makeSpec({ id: "r1", key: "ALY-8", status: "in_review", owner: { id: "u1", name: "Test User" } })];
  world.myTasks = [myTask("ALY-5.1", "in_progress")];
  mockApi.get.mockImplementation((url: string) => routeMe(world, url));
  teamScopeStore.setReady("team-own", true);
});
afterEach(() => teamScopeStore.reset());

describe("Me view role matrix", () => {
  it("follows the Team gates for New spec and the Review halo in every role and shows everything else to all", async () => {
    for (const role of MATRIX_ROLES) {
      auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
      const view = renderWithProviders(<Dashboard />, { routerProps: { initialEntries: ["/?view=me"] } });
      await screen.findByText("ALY-109");
      await waitFor(() => expect(screen.getByText("ALY-8")).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "New spec in ALY-109" }) !== null, role).toBe(CAN[role]);
      const card = screen.getByText("ALY-8").closest("[data-card]") as HTMLElement;
      expect(card.className.includes("ring-ay-glow"), role).toBe(CAN[role]);
      // Shown to every role.
      expect(screen.getByRole("region", { name: "My todos" }), role).toBeInTheDocument();
      expect(await screen.findByRole("button", { name: /All my open tasks/ }), role).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "New todo" }), role).toBeInTheDocument();
      view.unmount();
    }
  });
});
