import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { INACTIVE_TEAM, MODULES, PERM_GROUPS, TEAMS } from "./teams-harness";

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
  useIsMobile: () => true,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/modules.service", () => ({ modulesService: modulesSvc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

function renderTeam() {
  return renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
}

describe("Team mobile (teams and access groups)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: PERM_GROUPS });
    svc.listTeams.mockImplementation(async (includeDeleted?: boolean) => (includeDeleted ? [...TEAMS, INACTIVE_TEAM] : TEAMS));
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(PERM_GROUPS);
    modulesSvc.getAvailableModules.mockResolvedValue(MODULES);
  });

  it("offers the mobile search, filters, pills, action bar and stat drawers", async () => {
    renderTeam();
    // Pills switch the section; the teams section has its search, status filter and one-column cards.
    await userEvent.click(await screen.findByRole("tab", { name: /Teams/ }));
    const grid = await screen.findByRole("list", { name: "Teams grid" });
    expect(within(grid).getAllByRole("listitem")).toHaveLength(2);
    await userEvent.type(screen.getByRole("textbox", { name: "Search teams" }), "beta");
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Status: Active" }));
    expect(await screen.findByRole("button", { name: "Status: All" })).toBeInTheDocument();

    // The action bar's create button opens the form.
    await userEvent.click(screen.getByRole("button", { name: "New team" }));
    expect(await screen.findByRole("dialog", { name: "Create Team" })).toBeInTheDocument();
  });

  it("keeps the New team and New group buttons inert without insert permission", async () => {
    auth.current = { ...roleAuth("viewer"), refreshUser: vi.fn() };
    renderTeam();
    await userEvent.click(await screen.findByRole("tab", { name: /Teams/ }));
    const newTeam = await screen.findByRole("button", { name: "New team" });
    expect(newTeam).toBeDisabled();
    await userEvent.click(newTeam);
    expect(screen.queryByRole("dialog", { name: "Create Team" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Access Groups/ }));
    const newGroup = await screen.findByRole("button", { name: "New group" });
    expect(newGroup).toBeDisabled();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
  });

  it("opens the group form from the action bar and lists the group cards in one column", async () => {
    renderTeam();
    await userEvent.click(await screen.findByRole("tab", { name: /Access Groups/ }));
    const list = await screen.findByRole("list", { name: "Access groups" });
    expect(list.className).toContain("grid-cols-1");
    await userEvent.click(screen.getByRole("button", { name: "New group" }));
    expect(await screen.findByRole("dialog", { name: "Create Access Group" })).toBeInTheDocument();
  });
});
