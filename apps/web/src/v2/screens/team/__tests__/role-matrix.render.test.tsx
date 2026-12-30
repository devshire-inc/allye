import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { GROUPS, TEAMS, USERS } from "./harness";

/**
 * Role matrix, render side (ALY-76.2, AC-11, BR-06) for what the shell and the Users tab render: the gates
 * `team.create`, `team.update`, `team.users.*`, `team.reset-mfa` and `team.delete`, per role. The scaffold in
 * role-matrix.test.tsx pins the inventory and the committed cases; the Teams and Access Groups gates render
 * with ALY-76.12.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => false,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

async function controlsFor(role: MatrixRole): Promise<{ invite: boolean; menus: number; pending: string[]; active: string[] }> {
  auth.current = { ...roleAuth(role), refreshUser: vi.fn() };
  const view = renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
  const list = await screen.findByRole("list", { name: "Users list" });
  const invite = screen.queryByRole("button", { name: "Invite user" }) !== null;
  const menus = within(list).queryAllByRole("button", { name: /^Actions for/ });
  const itemsOf = async (name: string): Promise<string[]> => {
    if (menus.length === 0) return [];
    await userEvent.click(within(list).getByRole("button", { name: `Actions for ${name}` }));
    const items = (await screen.findAllByRole("menuitem")).map((el) => el.textContent ?? "");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
    return items;
  };
  // The entries depend on the state of the person: John Smith is pending, Jane Doe is active.
  const pending = await itemsOf("John Smith");
  const active = await itemsOf("Jane Doe");
  view.unmount();
  return { invite, menus: menus.length, pending, active };
}

describe("Team role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
  });

  it("gives viewer, member and projects manager no Team controls, and admin all of them", async () => {
    const byRole = new Map<MatrixRole, Awaited<ReturnType<typeof controlsFor>>>();
    for (const role of MATRIX_ROLES) byRole.set(role, await controlsFor(role));
    for (const role of ["viewer", "member", "projects:manage"] as const) {
      expect(byRole.get(role), role).toEqual({ invite: false, menus: 0, pending: [], active: [] });
    }
    const admin = byRole.get("admin")!;
    expect(admin.invite).toBe(true);
    expect(admin.menus).toBe(3);
    // No two-step reset before the invite is accepted (ALY-332 AC-23)
    expect(admin.pending).toEqual(["Edit user", "Resend invite", "Copy email", "Remove user"]);
    expect(admin.active).toEqual(["Edit user", "Reset MFA", "Deactivate", "Copy email", "Remove user"]);
  });
});
