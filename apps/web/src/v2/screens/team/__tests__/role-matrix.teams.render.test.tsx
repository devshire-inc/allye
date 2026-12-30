import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { INACTIVE_TEAM, MODULES, PERM_GROUPS, TEAMS } from "./teams-harness";

/**
 * Role matrix, render side, for the Teams and Access Groups tabs (ALY-76.12, AC-11, BR-06): the gates
 * `team.create`, `team.teams.update`, `team.teams.delete`, `team.update`, `team.groups.set-default`,
 * `team.delete` and `team.groups.delete-enabled`, per role. The Users tab gates render in role-matrix.render.test.tsx.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
}));
const modulesSvc = vi.hoisted(() => ({ getAvailableModules: vi.fn() }));

vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => false,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/modules.service", () => ({ modulesService: modulesSvc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

interface Seen {
  create: boolean;
  menus: number;
  items: string[];
  defaultGroupDelete: string | null;
}

async function seen(role: MatrixRole, tab: "teams" | "access"): Promise<Seen> {
  localStorage.clear();
  localStorage.setItem("allye:team:tab", JSON.stringify(tab));
  auth.current = { ...roleAuth(role), refreshUser: vi.fn() };
  const view = renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
  await screen.findByRole("list", { name: tab === "teams" ? "Teams grid" : "Access groups" });
  const create = screen.queryByRole("button", { name: tab === "teams" ? "New team" : "New group" }) !== null;
  const menus = screen.queryAllByRole("button", { name: /^Actions for/ });
  let items: string[] = [];
  let defaultGroupDelete: string | null = null;
  if (menus.length > 0) {
    await userEvent.click(screen.getByRole("button", { name: tab === "teams" ? "Actions for Alpha" : "Actions for Admin" }));
    items = (await screen.findAllByRole("menuitem")).map((el) => el.textContent ?? "");
    if (tab === "access") {
      await userEvent.keyboard("{Escape}");
      await userEvent.click(screen.getByRole("button", { name: "Actions for Member" }));
      const del = (await screen.findAllByRole("menuitem")).find((el) => (el.textContent ?? "").startsWith("Delete group"));
      defaultGroupDelete = del ? del.getAttribute("aria-disabled") ?? "false" : null;
    }
  }
  view.unmount();
  return { create, menus: menus.length, items, defaultGroupDelete };
}

describe("Team role matrix (render, teams and access groups)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: [...TEAMS, INACTIVE_TEAM], accessGroups: PERM_GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(PERM_GROUPS);
    modulesSvc.getAvailableModules.mockResolvedValue(MODULES);
  });

  it("gives viewer, member and projects manager no Teams controls, and admin all of them", async () => {
    for (const role of MATRIX_ROLES) {
      const result = await seen(role, "teams");
      if (role === "admin") {
        expect(result).toMatchObject({ create: true, menus: 2, items: ["Edit team", "Delete team"] });
      } else {
        expect(result, role).toEqual({ create: false, menus: 0, items: [], defaultGroupDelete: null });
      }
    }
  });

  it("gives viewer, member and projects manager no Access Groups controls, and admin all of them with the default group's delete disabled", async () => {
    for (const role of MATRIX_ROLES) {
      const result = await seen(role, "access");
      if (role === "admin") {
        expect(result).toMatchObject({
          create: true,
          menus: 2,
          items: ["Edit permissions", "Edit group", "Set as default", "Delete group"],
          defaultGroupDelete: "true",
        });
      } else {
        expect(result, role).toEqual({ create: false, menus: 0, items: [], defaultGroupDelete: null });
      }
    }
  });
});
