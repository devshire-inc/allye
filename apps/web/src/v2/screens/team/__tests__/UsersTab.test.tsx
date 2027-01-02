import { roleAuth } from "@v2/access/testing";
import { hasDirtyWork } from "@v2/patterns/shared/dirty-work";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { GROUPS, TEAMS, USERS } from "./harness";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const refreshUser = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "tid"), dismiss: vi.fn() }));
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

const passkeys = vi.hoisted(() => ({ enabled: vi.fn() }));
vi.mock("@/lib/api/passkeys", () => ({ passkeysEnabled: passkeys.enabled }));
vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => env.mobile,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: mfa }));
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

describe("UsersTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    passkeys.enabled.mockResolvedValue(false);
    localStorage.clear();
    env.mobile = false;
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

  it("lists users with status, teams, access group and last active", async () => {
    renderTeam();
    const list = await screen.findByRole("list", { name: "Users list" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText("Jane Doe")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("jane@example.com")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("Active")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("ALP")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("Admin")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("3 days ago")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Never")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Pending")).toBeInTheDocument();
  });

  it("filters users by name or email", async () => {
    renderTeam();
    await screen.findByText("Jane Doe");
    await userEvent.type(screen.getByRole("textbox", { name: "Search users" }), "JOHN@");
    expect(screen.getByText("John Smith")).toBeInTheDocument();
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    await userEvent.clear(screen.getByRole("textbox", { name: "Search users" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search users" }), "zzz");
    expect(screen.getByText("No users found")).toBeInTheDocument();
  });

  it("filters by status and team and persists both filters", async () => {
    renderTeam();
    await screen.findByText("Jane Doe");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Status" }), "inactive");
    expect(screen.getByText("Mary Poe")).toBeInTheDocument();
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    expect(localStorage.getItem("allye:team:userStatus")).toBe('"inactive"');
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Status" }), "all");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Team" }), "t2");
    expect(screen.getByText("John Smith")).toBeInTheDocument();
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    expect(localStorage.getItem("allye:team:userTeam")).toBe('"t2"');
  });

  it("validates the user form fields", async () => {
    renderTeam();
    await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite User" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    expect(within(dialog).getByText("Name is required")).toBeInTheDocument();
    expect(within(dialog).getByText("Email is required")).toBeInTheDocument();
    expect(within(dialog).getByText("Select at least one team")).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("Name *"), "Cher");
    await userEvent.type(within(dialog).getByLabelText("Email *"), "nope");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    expect(within(dialog).getByText("Please enter first and last name")).toBeInTheDocument();
    expect(within(dialog).getByText("Invalid email format")).toBeInTheDocument();
    expect(svc.createUser).not.toHaveBeenCalled();
  });

  it("invites a user into several teams and toasts the success", async () => {
    renderTeam();
    await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite User" });
    await userEvent.type(within(dialog).getByLabelText("Name *"), "New Person");
    await userEvent.type(within(dialog).getByLabelText("Email *"), "New@Example.com");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Alpha" }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Beta" }));
    expect(within(dialog).getByLabelText("Access Group *")).toHaveValue("g2");
    await userEvent.click(within(dialog).getByRole("button", { name: "Send Invite" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Invitation sent successfully"));
    expect(svc.createUser).toHaveBeenCalledWith({ email: "new@example.com", name: "New Person", teamId: "t1", accessGroupId: "g2" });
    expect(svc.addTeamMember).toHaveBeenCalledWith("t2", "nu");
    expect(refreshUser).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Invite User" })).not.toBeInTheDocument());
  });

  // ALY-292.2 (AC-04, D-03): typed invite fields hold the stale-chunk reload back until reverted, closed or unmounted.
  it("the invite dialog is dirty work while its fields differ from the opening values", async () => {
    const view = renderTeam();
    await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite User" });
    expect(hasDirtyWork()).toBe(false);
    const name = within(dialog).getByLabelText("Name *");
    await userEvent.type(name, "New Person");
    expect(hasDirtyWork()).toBe(true);
    await userEvent.clear(name);
    expect(hasDirtyWork()).toBe(false);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Alpha" }));
    expect(hasDirtyWork()).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Invite User" })).not.toBeInTheDocument());
    expect(hasDirtyWork()).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Invite user" }));
    await userEvent.type(within(await screen.findByRole("dialog", { name: "Invite User" })).getByLabelText("Name *"), "x");
    expect(hasDirtyWork()).toBe(true);
    view.unmount();
    expect(hasDirtyWork()).toBe(false);
  });

  it("edits a user and syncs team memberships", async () => {
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit User" });
    expect(within(dialog).getByLabelText("Email *")).toBeDisabled();
    await userEvent.clear(within(dialog).getByLabelText("Name *"));
    await userEvent.type(within(dialog).getByLabelText("Name *"), "Jane Roe");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Alpha" }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Beta" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("User updated successfully"));
    expect(svc.updateUser).toHaveBeenCalledWith("u1", { name: "Jane Roe" });
    expect(svc.addTeamMember).toHaveBeenCalledWith("t2", "u1");
    expect(svc.removeTeamMember).toHaveBeenCalledWith("t1", "u1");
    expect(svc.updateUserAccessGroup).not.toHaveBeenCalled();
    expect(refreshUser).toHaveBeenCalledTimes(1);
  });

  it("changes the access group through its endpoint only with manage permission", async () => {
    const view = renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" }));
    let dialog = await screen.findByRole("dialog", { name: "Edit User" });
    await userEvent.selectOptions(within(dialog).getByLabelText("Access Group *"), "g2");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(svc.updateUserAccessGroup).toHaveBeenCalledWith("u1", "g2"));
    view.unmount();

    auth.current = { ...roleAuth("admin"), permissions: roleAuth("admin").permissions.filter((p) => p !== "access_management:manage"), refreshUser };
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit user" }));
    dialog = await screen.findByRole("dialog", { name: "Edit User" });
    expect(within(dialog).getByLabelText("Access Group *")).toBeDisabled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
    dialog = await screen.findByRole("dialog", { name: "Invite User" });
    expect(within(dialog).getByLabelText("Access Group *")).toBeEnabled();
  });

  it("resends an invite to a pending or invited user", async () => {
    renderTeam();
    await openMenu("Jane Doe");
    expect(screen.queryByRole("menuitem", { name: "Resend invite" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await openMenu("John Smith");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Resend invite" }));
    await waitFor(() => expect(svc.resendInvite).toHaveBeenCalledWith("u2"));
    expect(toasts.loading).toHaveBeenCalledWith("Sending invitation...");
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Invitation resent to john@example.com", { id: "tid" }));
  });

  it("deactivates and activates a user", async () => {
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    await waitFor(() => expect(svc.updateUserStatus).toHaveBeenCalledWith("u1", "inactive"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("User deactivated"));
    await openMenu("Mary Poe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Activate" }));
    await waitFor(() => expect(svc.updateUserStatus).toHaveBeenCalledWith("u3", "active"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("User activated"));
  });

  it("resets a user's MFA after confirming", async () => {
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reset MFA" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Reset MFA for Jane Doe?");
    expect(dialog).not.toHaveTextContent(/passkey/);
    expect(mfa.adminReset).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Reset MFA" }));
    await waitFor(() => expect(mfa.adminReset).toHaveBeenCalledWith("u1"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("MFA reset for Jane Doe"));
  });

  it("the question before a reset names the passkeys where the server has them", async () => {
    passkeys.enabled.mockResolvedValue(true);
    renderTeam();
    await openMenu("Jane Doe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reset MFA" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "This will remove two-factor authentication and every passkey of this user.",
    );
  });

  it("removes a user after confirming", async () => {
    renderTeam();
    await openMenu("Mary Poe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove user" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("This will remove Mary Poe from the workspace.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(svc.deleteUser).not.toHaveBeenCalled();
    await openMenu("Mary Poe");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove user" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(svc.deleteUser).toHaveBeenCalledWith("u3"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("User removed successfully"));
  });

  it("offers the row actions per permission and hides them without update and delete", async () => {
    const view = renderTeam();
    await screen.findByText("Jane Doe");
    expect(screen.getAllByRole("button", { name: /^Actions for/ })).toHaveLength(3);
    view.unmount();

    const only = (...p: string[]) => ({ ...roleAuth("viewer"), permissions: ["access_management:select", ...p], refreshUser });
    auth.current = only("access_management:update");
    const updateOnly = renderTeam();
    await openMenu("Jane Doe");
    expect(await screen.findByRole("menuitem", { name: "Edit user" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Remove user" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Reset MFA" })).not.toBeInTheDocument();
    updateOnly.unmount();

    auth.current = only();
    renderTeam();
    await screen.findByText("Jane Doe");
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
  });
});
