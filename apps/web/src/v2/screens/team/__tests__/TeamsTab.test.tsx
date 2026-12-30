import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { codedError } from "./harness";
import { GROUPS, INACTIVE_TEAM, MODULES, TEAMS, makeTeam } from "./teams-harness";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "tid"), dismiss: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
  createTeam: vi.fn(),
  updateTeam: vi.fn(),
  deleteTeam: vi.fn(),
  createAccessGroup: vi.fn(),
  updateAccessGroup: vi.fn(),
  deleteAccessGroup: vi.fn(),
}));
const modulesSvc = vi.hoisted(() => ({ getAvailableModules: vi.fn() }));

vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => env.mobile,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/modules.service", () => ({ modulesService: modulesSvc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderTeams() {
  localStorage.setItem("allye:team:tab", JSON.stringify("teams"));
  return renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
}

const asRole = (permissions: string[]) => {
  auth.current = { ...roleAuth("admin"), permissions, refreshUser: vi.fn() };
};

const originalMatchMedia = window.matchMedia;
/** The Composer picks its surface from the md media query: tests run it as the desktop dialog. */
function stubDesktop() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 768px"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
}

describe("TeamsTab", () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  beforeEach(() => {
    stubDesktop();
    vi.clearAllMocks();
    localStorage.clear();
    env.mobile = false;
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockImplementation(async (includeDeleted?: boolean) => (includeDeleted ? [...TEAMS, INACTIVE_TEAM] : TEAMS));
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
    modulesSvc.getAvailableModules.mockResolvedValue(MODULES);
    for (const fn of [svc.createTeam, svc.updateTeam, svc.deleteTeam]) fn.mockResolvedValue(undefined);
  });

  it("shows the create button of the active tab only with insert permission", async () => {
    const view = renderTeams();
    expect(await screen.findByRole("button", { name: "New team" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invite user" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Access Groups/ }));
    expect(await screen.findByRole("button", { name: "New group" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New team" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Users/ }));
    expect(await screen.findByRole("button", { name: "Invite user" })).toBeInTheDocument();
    view.unmount();

    asRole(["access_management:select", "access_management:update", "access_management:delete"]);
    renderTeams();
    await screen.findByRole("list", { name: "Teams grid" });
    expect(screen.queryByRole("button", { name: "New team" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Access Groups/ }));
    await screen.findByRole("list", { name: "Access groups" });
    expect(screen.queryByRole("button", { name: "New group" })).not.toBeInTheDocument();
  });

  it("filters teams by name, prefix or description", async () => {
    renderTeams();
    await screen.findByText("Alpha");
    const search = screen.getByRole("textbox", { name: "Search teams" });
    await userEvent.type(search, "BET");
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, "alpha team");
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.queryByText("Beta")).not.toBeInTheDocument();
    expect(screen.getByText("Showing 1 of 2 teams")).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, "nothing");
    expect(screen.getByText("No teams yet")).toBeInTheDocument();
  });

  it("toggles inactive teams and removes the status chip", async () => {
    renderTeams();
    await screen.findByText("Alpha");
    expect(screen.queryByText("Zeta")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Status: Active" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Status: Active" }));
    expect(await screen.findByText("Zeta")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Status: All" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove Status: Active" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Status: All" }));
    await waitFor(() => expect(screen.queryByText("Zeta")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Remove Status: Active" }));
    expect(await screen.findByText("Zeta")).toBeInTheDocument();
  });

  it("switches between grid and list and persists the view", async () => {
    renderTeams();
    expect(await screen.findByRole("list", { name: "Teams grid" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "List view" }));
    const list = await screen.findByRole("list", { name: "Teams list" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(localStorage.getItem("allye:team:viewMode")).toBe('"list"');
    await userEvent.click(screen.getByRole("button", { name: "Grid view" }));
    expect(await screen.findByRole("list", { name: "Teams grid" })).toBeInTheDocument();
    expect(localStorage.getItem("allye:team:viewMode")).toBe('"grid"');
  });

  it("shows the count from _count.members, pluralizes it and hides it when both counts are missing (QA-020)", async () => {
    const only = { ...makeTeam({ id: "t3", name: "Gamma", prefix: "GAM" }), membersCount: undefined, _count: { members: 1 } };
    const none = { ...makeTeam({ id: "t4", name: "Delta", prefix: "DEL" }), membersCount: undefined };
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: [only, none], accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue([only, none]);
    svc.listTeamsSummary.mockResolvedValue([only, none]);
    renderTeams();
    const grid = await screen.findByRole("list", { name: "Teams grid" });
    const [gamma, delta] = within(grid).getAllByRole("listitem");
    expect(within(gamma!).getByText("1 member")).toBeInTheDocument();
    expect(within(delta!).queryByText(/member/)).not.toBeInTheDocument();
    expect(within(delta!).queryByText(/undefined/)).not.toBeInTheDocument();
  });

  it("shows team cards with prefix and next id and the empty state", async () => {
    const view = renderTeams();
    const grid = await screen.findByRole("list", { name: "Teams grid" });
    const alpha = within(grid).getAllByRole("listitem")[0]!;
    expect(within(alpha).getByText("ALP")).toBeInTheDocument();
    expect(within(alpha).getByText("Alpha")).toBeInTheDocument();
    expect(within(alpha).getByText("Alpha team")).toBeInTheDocument();
    expect(within(alpha).getByText("2 members")).toBeInTheDocument();
    expect(within(alpha).getByText("ALP-0004")).toBeInTheDocument();
    view.unmount();

    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: [], accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue([]);
    svc.listTeamsSummary.mockResolvedValue([]);
    renderTeams();
    expect(await screen.findByText("No teams yet")).toBeInTheDocument();
  });

  it("validates and auto-generates the team prefix", async () => {
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Team" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    expect(within(dialog).getByText("Name is required")).toBeInTheDocument();
    expect(within(dialog).getByText("Prefix is required")).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Platform Engineering");
    expect(within(dialog).getByLabelText("Key prefix")).toHaveValue("PE");
    expect(within(dialog).getByText("Preview: PE-0001")).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText("Key prefix"));
    await userEvent.type(within(dialog).getByLabelText("Key prefix"), "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    expect(within(dialog).getByText("Prefix must be 2-4 characters")).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText("Key prefix"));
    await userEvent.type(within(dialog).getByLabelText("Key prefix"), "ab-c1de");
    expect(within(dialog).getByLabelText("Key prefix")).toHaveValue("ABC1");
    // Once edited the prefix no longer follows the name.
    await userEvent.type(within(dialog).getByLabelText("Team name"), " X");
    expect(within(dialog).getByLabelText("Key prefix")).toHaveValue("ABC1");
    expect(svc.createTeam).not.toHaveBeenCalled();
  });

  it("creates and edits a team", async () => {
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    let dialog = await screen.findByRole("dialog", { name: "Create Team" });
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Gamma Team");
    await userEvent.type(within(dialog).getByLabelText("Description"), "The third");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    await waitFor(() => expect(svc.createTeam).toHaveBeenCalledWith({ name: "Gamma Team", description: "The third", prefix: "GT" }));
    expect(toasts.success).toHaveBeenCalledWith("Team created successfully");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create Team" })).not.toBeInTheDocument());

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Alpha" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit team" }));
    dialog = await screen.findByRole("dialog", { name: "Edit Team" });
    expect(within(dialog).getByLabelText("Team name")).toHaveValue("Alpha");
    expect(within(dialog).getByLabelText("Key prefix")).toHaveValue("ALP");
    await userEvent.clear(within(dialog).getByLabelText("Team name"));
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Alpha Prime");
    // Editing keeps the stored prefix.
    expect(within(dialog).getByLabelText("Key prefix")).toHaveValue("ALP");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(svc.updateTeam).toHaveBeenCalledWith("t1", { name: "Alpha Prime", description: "Alpha team", prefix: "ALP" }));
    expect(toasts.success).toHaveBeenCalledWith("Team updated successfully");
  });

  it("shows duplicate name and prefix errors under the field", async () => {
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Team" });
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Alpha");
    svc.createTeam.mockRejectedValueOnce(codedError("name_already_exists", 409, "CONFLICT"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    expect(await within(dialog).findByText("A team with this name already exists")).toBeInTheDocument();
    svc.createTeam.mockRejectedValueOnce(codedError("prefix_already_exists", 409, "CONFLICT"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    expect(await within(dialog).findByText("A team with this prefix already exists")).toBeInTheDocument();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("keeps the draft across a sudo retry and replays the same payload once", async () => {
    svc.createTeam.mockRejectedValueOnce(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Team" });
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Gamma Team");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    await waitFor(() => expect(svc.createTeam).toHaveBeenCalledTimes(2));
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(svc.createTeam.mock.calls[1]).toEqual(svc.createTeam.mock.calls[0]);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create Team" })).not.toBeInTheDocument());

    // A cancelled sudo keeps the form open with the draft.
    sudo.requestSudo.mockResolvedValue(false);
    svc.createTeam.mockRejectedValue(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    const again = await screen.findByRole("dialog", { name: "Create Team" });
    await userEvent.type(within(again).getByLabelText("Team name"), "Delta");
    await userEvent.click(within(again).getByRole("button", { name: "Create Team" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(within(again).getByLabelText("Team name")).toHaveValue("Delta");
    expect(within(again).getByLabelText("Key prefix")).toHaveValue("DELT");
  });

  it("asks before discarding a dirty form on Escape and submits on Ctrl+Enter", async () => {
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Team" });
    // Parity: the prefix hint and uppercase prefix survive the move to the Composer.
    expect(within(dialog).getByText("Preview: XXX-0001")).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Gamma Team");
    await userEvent.keyboard("{Escape}");
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(within(confirm).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("dialog", { name: "Create Team" })).toBeInTheDocument();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(svc.createTeam).toHaveBeenCalledWith({ name: "Gamma Team", description: undefined, prefix: "GT" }));
  });

  it("deletes a team after confirming", async () => {
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Alpha" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete team" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("This will delete Alpha and unassign all members.")).toBeInTheDocument();
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(svc.deleteTeam).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Alpha" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete team" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(svc.deleteTeam).toHaveBeenCalledWith("t1"));
    expect(toasts.success).toHaveBeenCalledWith("Team deleted successfully");
  });

  it("hides empty action menus, uses action menus on mobile and keeps inactive teams without actions", async () => {
    // Update only: Edit team without Delete team, and no separator.
    asRole(["access_management:select", "access_management:update"]);
    const view = renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Alpha" }));
    expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).toEqual(["Edit team"]);
    view.unmount();

    // Neither update nor delete: no trigger at all.
    asRole(["access_management:select"]);
    const readOnly = renderTeams();
    await screen.findByRole("list", { name: "Teams grid" });
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
    readOnly.unmount();

    // Admin on a phone: menus work and the inactive team has none.
    env.mobile = true;
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    renderTeams();
    await userEvent.click(await screen.findByRole("button", { name: "Status: Active" }));
    expect(await screen.findByText("Zeta")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Alpha" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for Zeta" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Beta" }));
    expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).toEqual(["Edit team", "Delete team"]);
  });

  it("opens the team menu with a right-click on the card", async () => {
    renderTeams();
    const grid = await screen.findByRole("list", { name: "Teams grid" });
    fireEvent.contextMenu(within(grid).getByText("Alpha"));
    expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).toEqual(["Edit team", "Delete team"]);
  });
});
