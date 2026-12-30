import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { codedError } from "./harness";
import { MODULES, PERM_GROUPS, TEAMS } from "./teams-harness";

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
  useIsMobile: () => false,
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

function renderTab(tab: "teams" | "access") {
  localStorage.setItem("allye:team:tab", JSON.stringify(tab));
  return renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
}

async function openMenu(name: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
}

const sudoError = () => codedError("Re-verify your identity", 403, "SUDO_REQUIRED");

// One driver per mutation of the Teams and Access Groups tabs; each ends with the request being sent.
const createTeam = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "New team" }));
  const d = await screen.findByRole("dialog", { name: "Create Team" });
  await userEvent.type(within(d).getByLabelText("Team name"), "Gamma Team");
  await userEvent.click(within(d).getByRole("button", { name: "Create Team" }));
};
const editTeam = async () => {
  await openMenu("Alpha");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Edit team" }));
  await userEvent.click(within(await screen.findByRole("dialog", { name: "Edit Team" })).getByRole("button", { name: "Save Changes" }));
};
const deleteTeam = async () => {
  await openMenu("Alpha");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete team" }));
  await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
};
const createGroup = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "New group" }));
  const d = await screen.findByRole("dialog", { name: "Create Access Group" });
  await userEvent.type(within(d).getByLabelText("Group name"), "Ops");
  await userEvent.click(within(d).getByRole("button", { name: "Create Group" }));
};
const editGroup = async () => {
  await openMenu("Admin");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Edit group" }));
  await userEvent.click(within(await screen.findByRole("dialog", { name: "Edit Access Group" })).getByRole("button", { name: "Save Changes" }));
};
const setDefault = async () => {
  await openMenu("Admin");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Set as default" }));
};
const savePermissions = async () => {
  await openMenu("Admin");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Edit permissions" }));
  const sheet = await screen.findByRole("dialog", { name: "Permission Matrix" });
  await within(sheet).findByRole("checkbox", { name: "Projects Create" });
  // vaul sheet content is driven with fireEvent (see PermissionMatrix.test.tsx).
  fireEvent.click(within(sheet).getByRole("checkbox", { name: "Projects Create" }));
  fireEvent.click(within(sheet).getByRole("button", { name: "Save Permissions" }));
};
const deleteGroup = async () => {
  await openMenu("Admin");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete group" }));
  await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
};

const cases = [
  { name: "create team", tab: "teams" as const, mock: () => svc.createTeam, act: createTeam },
  { name: "edit team", tab: "teams" as const, mock: () => svc.updateTeam, act: editTeam },
  { name: "delete team", tab: "teams" as const, mock: () => svc.deleteTeam, act: deleteTeam },
  { name: "create group", tab: "access" as const, mock: () => svc.createAccessGroup, act: createGroup },
  { name: "edit group", tab: "access" as const, mock: () => svc.updateAccessGroup, act: editGroup },
  { name: "set default group", tab: "access" as const, mock: () => svc.updateAccessGroup, act: setDefault },
  { name: "save permissions", tab: "access" as const, mock: () => svc.updateAccessGroup, act: savePermissions },
  { name: "delete group", tab: "access" as const, mock: () => svc.deleteAccessGroup, act: deleteGroup },
];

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

describe("Team teams and groups errors", () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  beforeEach(() => {
    stubDesktop();
    vi.clearAllMocks();
    localStorage.clear();
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: PERM_GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(PERM_GROUPS);
    modulesSvc.getAvailableModules.mockResolvedValue(MODULES);
    for (const fn of [svc.createTeam, svc.updateTeam, svc.deleteTeam, svc.createAccessGroup, svc.updateAccessGroup, svc.deleteAccessGroup]) {
      fn.mockResolvedValue(undefined);
    }
  });

  it("shows the empty state until the list service surfaces the failure", async () => {
    // ALY-84: `getTeamManagementData` swallows list failures into [] (TE1-TE3 stay dropped until it surfaces them).
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: [], accessGroups: [] });
    svc.listTeams.mockResolvedValue([]);
    svc.listAccessGroups.mockResolvedValue([]);
    const view = renderTab("teams");
    expect(await screen.findByText("No teams yet")).toBeInTheDocument();
    view.unmount();
    renderTab("access");
    expect(await screen.findByText("No access groups yet")).toBeInTheDocument();
  });

  it.each(cases)("re-verifies and retries the $name mutation once on SUDO_REQUIRED", async (c) => {
    const mutation = c.mock();
    mutation.mockRejectedValueOnce(sudoError());
    renderTab(c.tab);
    await c.act();
    await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it.each(cases)("shows the server message when sudo is cancelled ($name)", async (c) => {
    const mutation = c.mock();
    mutation.mockRejectedValue(sudoError());
    sudo.requestSudo.mockResolvedValue(false);
    renderTab(c.tab);
    await c.act();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Re-verify your identity", expect.anything()));
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
  });

  it("shows duplicate name and prefix errors inline and other team save failures as the server message", async () => {
    renderTab("teams");
    await userEvent.click(await screen.findByRole("button", { name: "New team" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Team" });
    await userEvent.type(within(dialog).getByLabelText("Team name"), "Alpha");
    svc.createTeam.mockRejectedValueOnce(codedError("name_already_exists", 409, "CONFLICT"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    expect(await within(dialog).findByText("A team with this name already exists")).toBeInTheDocument();
    expect(toasts.error).not.toHaveBeenCalled();
    svc.createTeam.mockRejectedValueOnce(codedError("prefix_already_exists", 409, "CONFLICT"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    expect(await within(dialog).findByText("A team with this prefix already exists")).toBeInTheDocument();
    expect(toasts.error).not.toHaveBeenCalled();
    svc.createTeam.mockRejectedValueOnce(codedError("Team limit reached", 422, "TEAM_LIMIT"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Team" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Team limit reached", expect.anything()));
    expect(screen.getByRole("dialog", { name: "Create Team" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Team name")).toHaveValue("Alpha");
  });

  it("shows the server message when deleting a team fails", async () => {
    svc.deleteTeam.mockRejectedValue(codedError("Team still has open work", 422, "TEAM_BUSY"));
    renderTab("teams");
    await deleteTeam();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Team still has open work", expect.anything()));
    expect(toasts.success).not.toHaveBeenCalled();
    // The confirm closed and the team is still listed.
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByText("Alpha")).toBeInTheDocument();
  });

  it("shows the server message when an access group mutation fails", async () => {
    renderTab("access");
    svc.createAccessGroup.mockRejectedValueOnce(codedError("Group name taken", 409, "GROUP_EXISTS"));
    await createGroup();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Group name taken", expect.anything()));
    expect(screen.getByRole("dialog", { name: "Create Access Group" })).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole("dialog", { name: "Create Access Group" })).getByRole("button", { name: "Cancel" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));

    svc.updateAccessGroup.mockRejectedValueOnce(codedError("Cannot rename", 422, "RENAME"));
    await editGroup();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Cannot rename", expect.anything()));
    expect(screen.getByRole("dialog", { name: "Edit Access Group" })).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole("dialog", { name: "Edit Access Group" })).getByRole("button", { name: "Cancel" }));

    svc.updateAccessGroup.mockRejectedValueOnce(codedError("Another default exists", 422, "DEFAULT"));
    await setDefault();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Another default exists", expect.anything()));

    svc.deleteAccessGroup.mockRejectedValueOnce(codedError("Group is in use", 422, "IN_USE"));
    await deleteGroup();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Group is in use", expect.anything()));
    expect(toasts.success).not.toHaveBeenCalled();

    svc.updateAccessGroup.mockRejectedValueOnce(codedError("Too many grants", 422, "GRANTS"));
    await savePermissions();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Too many grants", expect.anything()));
    // The matrix stays open with its pending change.
    const sheet = screen.getByRole("dialog", { name: "Permission Matrix" });
    expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeEnabled();
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Permission Matrix" })).not.toBeInTheDocument());
  });

  it("names the missing permission on a 403 for team, group and permission mutations", async () => {
    const missing = (permission: string) => codedError(`Missing permission ${permission}`, 403, "MISSING_PERMISSION");
    renderTab("teams");
    svc.createTeam.mockRejectedValueOnce(missing("access_management:insert"));
    await createTeam();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    // The Composer asks before discarding the typed draft (parity: the old form closed at once).
    await userEvent.click(within(screen.getByRole("dialog", { name: "Create Team" })).getByRole("button", { name: "Cancel" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    svc.deleteTeam.mockRejectedValueOnce(missing("access_management:delete"));
    await deleteTeam();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(2));

    await userEvent.click(screen.getByRole("tab", { name: /Access Groups/ }));
    svc.updateAccessGroup.mockRejectedValueOnce(missing("access_management:update"));
    await savePermissions();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(3));

    const [team, remove, perms] = toasts.error.mock.calls as [string, { description?: string }][];
    expect(`${team[0]} ${team[1].description ?? ""}`).toContain("access_management:insert");
    expect(`${remove![0]} ${remove![1].description ?? ""}`).toContain("access_management:delete");
    expect(`${perms![0]} ${perms![1].description ?? ""}`).toContain("access_management:update");
  });
});

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}

// ALY-343 (R-02, R-07): a plan refusal shows inside the open form; its link asks before the typed values are lost.
describe("Team form plan refusal", () => {
  it("asks before leaving and keeps the typed name", async () => {
    vi.clearAllMocks();
    auth.current = { ...roleAuth("admin"), user: { id: "u1" }, tenant: { id: "t1" } };
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: [] });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue([]);
    modulesSvc.getAvailableModules.mockResolvedValue({ modules: MODULES, permissionGroups: PERM_GROUPS });
    svc.createTeam.mockRejectedValue(codedError("x", 403, "PLAN_LIMIT_REACHED"));
    // Desktop media: the Composer is a Dialog (a pointer release inside the vaul sheet throws in jsdom).
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    onTestFinished(() => {
      window.matchMedia = original;
    });
    localStorage.setItem("allye:team:tab", JSON.stringify("teams"));
    renderWithProviders(
      <ConfirmProvider>
        <TeamScreen />
        <Where />
      </ConfirmProvider>,
    );
    await createTeam();
    const dialog = await screen.findByRole("dialog", { name: "Create Team" });
    const link = await within(dialog).findByRole("link", { name: "Plan and usage" });
    expect(toasts.error).not.toHaveBeenCalled();
    await userEvent.click(link);
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Team name")).toHaveValue("Gamma Team");
    await userEvent.click(within(dialog).getByRole("link", { name: "Plan and usage" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/settings?tab=plan"));
  });
});
