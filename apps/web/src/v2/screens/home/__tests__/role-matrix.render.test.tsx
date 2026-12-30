import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";

import Dashboard from "../Dashboard";

/**
 * Role matrix, render side (ALY-185.4, BR-06): Home gates one action, New epic in the empty-pipeline panel,
 * through the inventory row `project.epic.create` (v1 hides the control without `projects:insert`). Everything
 * else on Home (view toggle, lane heads, Retry) is shown to every role. The scaffold in role-matrix.test.tsx
 * pins that no gate row is sourced from the old dashboard files.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockApi = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

const page = (items: unknown[]) => ({
  data: { data: { statusCode: 200, message: "ok", data: items, pagination: { limit: 20, offset: 0, total: items.length } } },
});

const CAN_CREATE: Record<MatrixRole, boolean> = { viewer: false, member: true, "projects:manage": true, admin: true };

async function actionsFor(role: MatrixRole): Promise<string[]> {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  const view = renderWithProviders(<Dashboard />);
  await screen.findByRole("region", { name: "Empty pipeline" });
  const names = screen.getAllByRole("button").map((el) => el.textContent ?? "").sort();
  view.unmount();
  return names;
}

describe("Home role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    teamScopeStore.setReady("team-own", true);
    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith("/api/todo-items") ? { data: { data: [] } } : page([])),
    );
  });

  it("offers New epic to every role that v1 lets create epics and the same other actions to all", async () => {
    const byRole = new Map<MatrixRole, string[]>();
    for (const role of MATRIX_ROLES) byRole.set(role, await actionsFor(role));
    for (const role of MATRIX_ROLES) {
      const names = byRole.get(role)!;
      expect(names.includes("New epic"), role).toBe(CAN_CREATE[role]);
      expect(names.filter((n) => n !== "New epic"), role).toEqual(byRole.get("viewer"));
    }
    expect(byRole.get("viewer")).toEqual(expect.arrayContaining(["team", "me"]));
  });
});
