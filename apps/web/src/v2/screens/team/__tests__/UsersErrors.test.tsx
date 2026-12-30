import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { codedError, GROUPS, TEAMS, USERS } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const refreshUser = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "tid"), dismiss: vi.fn() }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  updateUserStatus: vi.fn(),
  updateUserAccessGroup: vi.fn(),
  resendInvite: vi.fn(),
  deleteUser: vi.fn(),
  addTeamMember: vi.fn(),
  removeTeamMember: vi.fn(),
}));
const mfa = vi.hoisted(() => ({ adminReset: vi.fn() }));

vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => false,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: mfa }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderTeam() {
  return renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
}

async function openMenu(name: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
}

async function fillInvite(teams: string[]) {
  await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
  const dialog = await screen.findByRole("dialog", { name: "Invite User" });
  await userEvent.type(within(dialog).getByLabelText("Name *"), "New Person");
  await userEvent.type(within(dialog).getByLabelText("Email *"), "new@example.com");
  for (const team of teams) await userEvent.click(within(dialog).getByRole("checkbox", { name: team }));
  return dialog;
}

/** In the open edit dialog: a new name, then save. An unchanged name is not sent. */
async function saveNewName() {
  const dialog = await screen.findByRole("dialog", { name: "Edit User" });
  await userEvent.type(within(dialog).getByLabelText("Name *"), " Smith");
  await userEvent.click(within(dialog).getByRole("button", { name: "Save Changes" }));
}

const sudoError = () => codedError("Re-verify your identity", 403, "SUDO_REQUIRED");

describe("Team users errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    auth.current = { ...roleAuth("admin"), refreshUser };
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
    svc.createUser.mockResolvedValue({ id: "nu" });
    for (const fn of [svc.updateUser, svc.updateUserStatus, svc.updateUserAccessGroup, svc.resendInvite, svc.deleteUser, svc.addTeamMember, svc.removeTeamMember, mfa.adminReset]) {
      fn.mockResolvedValue(undefined);
    }
  });

  it("shows the server conflict reason when an invite returns 409", async () => {
    svc.createUser.mockRejectedValue(codedError("A user with this email already exists", 409, "USER_ALREADY_EXISTS"));
    renderTeam();
    const dialog = await fillInvite(["Alpha"]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("A user with this email already exists", expect.anything()));
    expect(screen.getByRole("dialog", { name: "Invite User" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Name *")).toHaveValue("New Person");
    expect(within(dialog).getByLabelText("Email *")).toHaveValue("new@example.com");
  });

  it("names the missing permission on a 403 for user mutations", async () => {
    const missing = () => codedError("Missing permission access_management:update", 403, "MISSING_PERMISSION");
    svc.updateUser.mockRejectedValue(missing());
    svc.updateUserStatus.mockRejectedValue(missing());
    svc.deleteUser.mockRejectedValue(missing());
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" }));
    await saveNewName();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(2));
    await openMenu("Mary Poe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove user" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(3));
    for (const [title, options] of toasts.error.mock.calls as [string, { description?: string }][]) {
      expect(`${title} ${options.description ?? ""}`).toContain("access_management:update");
    }
  });

  it("shows the server message when resending an invite fails", async () => {
    svc.resendInvite.mockRejectedValue(codedError("Invite quota reached", 429, "INVITE_QUOTA"));
    renderTeam();
    await openMenu("John Smith");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Resend invite" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Invite quota reached", expect.anything()));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.dismiss).toHaveBeenCalledWith("tid");
  });

  it("shows the server message when the membership sync fails on edit", async () => {
    svc.addTeamMember.mockRejectedValue(codedError("Team is full", 422, "TEAM_FULL"));
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit User" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Beta" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Team is full", expect.anything()));
    expect(screen.getByRole("dialog", { name: "Edit User" })).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("shows the server message when adding an extra team fails after the user was created and does not duplicate the user on retry", async () => {
    svc.addTeamMember.mockRejectedValueOnce(codedError("Team is full", 422, "TEAM_FULL"));
    renderTeam();
    const dialog = await fillInvite(["Alpha", "Beta"]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Team is full", expect.anything()));
    expect(screen.getByRole("dialog", { name: "Invite User" })).toBeInTheDocument();
    // The created user's fields are locked, with a hint; the attached first team cannot be dropped.
    expect(within(dialog).getByText("User already created; only the remaining teams can change.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Name *")).toBeDisabled();
    expect(within(dialog).getByLabelText("Email *")).toBeDisabled();
    expect(within(dialog).getByLabelText("Access Group *")).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: "Alpha" })).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: "Beta" })).toBeEnabled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Invitation sent successfully"));
    expect(svc.createUser).toHaveBeenCalledTimes(1);
    expect(svc.addTeamMember).toHaveBeenCalledTimes(2);
    expect(svc.addTeamMember).toHaveBeenLastCalledWith("t2", "nu");
  });

  it("starts over after a partial invite: the fields unlock and a fresh user is created", async () => {
    svc.addTeamMember.mockRejectedValueOnce(codedError("Team is full", 422, "TEAM_FULL"));
    renderTeam();
    const dialog = await fillInvite(["Alpha", "Beta"]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    await userEvent.click(within(dialog).getByRole("button", { name: "Start over" }));
    expect(within(dialog).getByLabelText("Name *")).toBeEnabled();
    expect(within(dialog).queryByText(/User already created/)).not.toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText("Access Group *"), "g1");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Invitation sent successfully"));
    expect(svc.createUser).toHaveBeenCalledTimes(2);
    expect(svc.createUser).toHaveBeenLastCalledWith({ email: "new@example.com", name: "New Person", teamId: "t1", accessGroupId: "g1" });
  });

  it("shows the generic message and logs an unexpected error", async () => {
    svc.updateUserStatus.mockRejectedValue(new Error("boom"));
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(toasts.error.mock.calls[0]![0]).not.toContain("boom");
    expect(logger.error).toHaveBeenCalled();
  });

  describe("SUDO_REQUIRED", () => {
    const cases = [
      { name: "invite", mock: () => svc.createUser, act: async () => { const d = await fillInvite(["Alpha"]); await userEvent.click(within(d).getByRole("button", { name: "Send Invite" })); } },
      { name: "edit name", mock: () => svc.updateUser, act: async () => { await openMenu("Jane Doe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" })); await saveNewName(); } },
      { name: "membership add", mock: () => svc.addTeamMember, act: async () => { await openMenu("Jane Doe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" })); const d = await screen.findByRole("dialog", { name: "Edit User" }); await userEvent.click(within(d).getByRole("checkbox", { name: "Beta" })); await userEvent.click(within(d).getByRole("button", { name: "Save Changes" })); } },
      { name: "membership remove", mock: () => svc.removeTeamMember, act: async () => { await openMenu("Jane Doe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" })); const d = await screen.findByRole("dialog", { name: "Edit User" }); await userEvent.click(within(d).getByRole("checkbox", { name: "Alpha" })); await userEvent.click(within(d).getByRole("checkbox", { name: "Beta" })); await userEvent.click(within(d).getByRole("button", { name: "Save Changes" })); } },
      { name: "access group change", mock: () => svc.updateUserAccessGroup, act: async () => { await openMenu("Jane Doe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" })); const d = await screen.findByRole("dialog", { name: "Edit User" }); await userEvent.selectOptions(within(d).getByLabelText("Access Group *"), "g2"); await userEvent.click(within(d).getByRole("button", { name: "Save Changes" })); } },
      { name: "deactivate", mock: () => svc.updateUserStatus, act: async () => { await openMenu("Jane Doe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Deactivate" })); } },
      { name: "activate", mock: () => svc.updateUserStatus, act: async () => { await openMenu("Mary Poe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Activate" })); } },
      { name: "resend invite", mock: () => svc.resendInvite, act: async () => { await openMenu("John Smith"); await userEvent.click(await screen.findByRole("menuitem", { name: "Resend invite" })); } },
      { name: "remove user", mock: () => svc.deleteUser, act: async () => { await openMenu("Mary Poe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Remove user" })); await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" })); } },
      { name: "reset MFA", mock: () => mfa.adminReset, act: async () => { await openMenu("Jane Doe"); await userEvent.click(await screen.findByRole("menuitem", { name: "Reset MFA" })); await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Reset MFA" })); } },
    ];

    it.each(cases)("re-verifies and retries the $name mutation once on SUDO_REQUIRED", async (c) => {
      const mutation = c.mock();
      mutation.mockRejectedValueOnce(sudoError());
      renderTeam();
      await c.act();
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it.each(cases)("shows the server message when sudo is cancelled ($name)", async (c) => {
      const mutation = c.mock();
      mutation.mockRejectedValue(sudoError());
      sudo.requestSudo.mockResolvedValue(false);
      renderTeam();
      await c.act();
      await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Re-verify your identity", expect.anything()));
      expect(mutation).toHaveBeenCalledTimes(1);
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    });
  });
});

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}

// ALY-343 (R-02, R-07): a plan refusal shows inside the open form; its link asks before the typed values are lost.
describe("User form plan refusal", () => {
  it("asks before leaving and keeps the typed values", async () => {
    vi.clearAllMocks();
    localStorage.clear();
    auth.current = { ...roleAuth("admin"), user: { id: "u1" }, tenant: { id: "t1" }, refreshUser };
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
    svc.createUser.mockRejectedValue(codedError("x", 403, "PLAN_LIMIT_REACHED"));
    renderWithProviders(
      <ConfirmProvider>
        <TeamScreen />
        <Where />
      </ConfirmProvider>,
    );
    const dialog = await fillInvite([TEAMS[0].name]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    const link = await within(dialog).findByRole("link", { name: "Plan and usage" });
    expect(toasts.error).not.toHaveBeenCalled();
    await userEvent.click(link);
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep editing" }));
    expect(within(dialog).getByLabelText("Email *")).toHaveValue("new@example.com");
    await userEvent.click(within(dialog).getByRole("link", { name: "Plan and usage" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/settings?tab=plan"));
  });
});
