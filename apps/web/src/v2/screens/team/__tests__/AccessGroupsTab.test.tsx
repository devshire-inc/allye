import { pluralize } from "../hooks/use-teams-tab";
import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { codedError } from "./harness";
import { useGroupActions } from "../hooks/use-group-actions";
import { MODULES, PERM_GROUPS, TEAMS, makeGroup } from "./teams-harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "tid"), dismiss: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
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

function renderGroups() {
  localStorage.setItem("allye:team:tab", JSON.stringify("access"));
  return renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
}

const asRole = (permissions: string[]) => {
  auth.current = { ...roleAuth("admin"), permissions, refreshUser: vi.fn() };
};

async function openMenu(name: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
}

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

describe("AccessGroupsTab", () => {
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
    for (const fn of [svc.createAccessGroup, svc.updateAccessGroup, svc.deleteAccessGroup]) fn.mockResolvedValue(undefined);
  });

  it("lists access groups with the Default badge and the empty state", async () => {
    const view = renderGroups();
    const list = await screen.findByRole("list", { name: "Access groups" });
    const [admin, member] = within(list).getAllByRole("listitem");
    expect(within(admin!).getByText("Admin")).toBeInTheDocument();
    expect(within(admin!).getByText("Everything")).toBeInTheDocument();
    expect(within(admin!).getByText("2 users")).toBeInTheDocument();
    expect([pluralize(1, "user"), pluralize(0, "user"), pluralize(1, "member"), pluralize(2, "member")]).toEqual([
      "1 user",
      "0 users",
      "1 member",
      "2 members",
    ]);
    expect(within(admin!).queryByText("Default")).not.toBeInTheDocument();
    expect(within(member!).getByText("Default")).toBeInTheDocument();
    view.unmount();

    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: [] });
    svc.listAccessGroups.mockResolvedValue([]);
    renderGroups();
    expect(await screen.findByText("No access groups yet")).toBeInTheDocument();
  });

  it("creates and edits an access group", async () => {
    renderGroups();
    await userEvent.click(await screen.findByRole("button", { name: "New group" }));
    let dialog = await screen.findByRole("dialog", { name: "Create Access Group" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Group" }));
    expect(within(dialog).getByText("Name is required")).toBeInTheDocument();
    expect(svc.createAccessGroup).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText("Group name"), "Ops");
    await userEvent.type(within(dialog).getByLabelText("Description"), "Operators");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Yes" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create Group" }));
    await waitFor(() => expect(svc.createAccessGroup).toHaveBeenCalledWith({ name: "Ops", description: "Operators", is_default: true }));
    expect(toasts.success).toHaveBeenCalledWith("Access group created");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create Access Group" })).not.toBeInTheDocument());

    await openMenu("Admin");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Edit group" }));
    dialog = await screen.findByRole("dialog", { name: "Edit Access Group" });
    expect(within(dialog).getByLabelText("Group name")).toHaveValue("Admin");
    await userEvent.clear(within(dialog).getByLabelText("Group name"));
    await userEvent.type(within(dialog).getByLabelText("Group name"), "Owners");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(svc.updateAccessGroup).toHaveBeenCalledWith("g1", { name: "Owners", description: "Everything", is_default: false }));
    expect(toasts.success).toHaveBeenCalledWith("Access group updated");
  });

  it("shows the default choice as Yes/No pills and keeps the draft across a sudo retry", async () => {
    svc.createAccessGroup.mockRejectedValueOnce(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    renderGroups();
    await userEvent.click(await screen.findByRole("button", { name: "New group" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Access Group" });
    expect(within(dialog).getByRole("radiogroup", { name: "Default group" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: "No" })).toBeChecked();
    await userEvent.type(within(dialog).getByLabelText("Group name"), "Ops");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Yes" }));
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(svc.createAccessGroup).toHaveBeenCalledTimes(2));
    expect(svc.createAccessGroup.mock.calls[1]).toEqual(svc.createAccessGroup.mock.calls[0]);
    expect(svc.createAccessGroup).toHaveBeenLastCalledWith({ name: "Ops", description: undefined, is_default: true });
  });

  it("asks before discarding a dirty group form on Escape", async () => {
    renderGroups();
    await userEvent.click(await screen.findByRole("button", { name: "New group" }));
    const dialog = await screen.findByRole("dialog", { name: "Create Access Group" });
    await userEvent.type(within(dialog).getByLabelText("Group name"), "Ops");
    await userEvent.keyboard("{Escape}");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create Access Group" })).not.toBeInTheDocument());
    expect(svc.createAccessGroup).not.toHaveBeenCalled();
  });

  it("sets a group as the default", async () => {
    renderGroups();
    await openMenu("Admin");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Set as default" }));
    await waitFor(() => expect(svc.updateAccessGroup).toHaveBeenCalledWith("g1", { is_default: true }));
    expect(toasts.success).toHaveBeenCalledWith("Admin is now the default group");
    // The default group offers no "Set as default".
    await openMenu("Member");
    expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).not.toContain("Set as default");
  });

  it("deletes a non-default group and blocks the default one", async () => {
    renderGroups();
    await openMenu("Member");
    const disabled = await screen.findByRole("menuitem", { name: "Delete group" });
    expect(disabled).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(disabled);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(svc.deleteAccessGroup).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");

    await openMenu("Admin");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete group" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("This will delete Admin and move users to the default group.")).toBeInTheDocument();
    await userEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(svc.deleteAccessGroup).toHaveBeenCalledWith("g1"));
    expect(toasts.success).toHaveBeenCalledWith("Access group deleted");
  });

  it("refuses to delete the default group even when called directly", async () => {
    const wrapper = ({ children }: { children: ReactNode }) => <ConfirmProvider>{children}</ConfirmProvider>;
    const deleteGroup = vi.fn();
    const { result } = renderHook(() => useGroupActions({ setDefault: vi.fn(), deleteGroup }), { wrapper });
    await result.current.remove(makeGroup({ id: "g2", name: "Member", is_default: true }));
    expect(toasts.error).toHaveBeenCalledWith("Cannot delete the default group");
    expect(deleteGroup).not.toHaveBeenCalled();
  });

  it("shows granted counts per module and the granted over total summary", async () => {
    renderGroups();
    const list = await screen.findByRole("list", { name: "Access groups" });
    const [admin, member] = within(list).getAllByRole("listitem");
    expect(await within(admin!).findByText("Projects · 2")).toBeInTheDocument();
    expect(within(admin!).getByText("Skills · 1")).toBeInTheDocument();
    // projects (7 actions) + skills (select, update) = 9 stored permissions, 3 granted.
    expect(within(admin!).getByText("3/9")).toBeInTheDocument();
    expect(within(member!).getByText("0/9")).toBeInTheDocument();
    expect(within(member!).getByText("No permissions")).toBeInTheDocument();
  });

  it("hides group menus without update and delete and keeps the default group's delete for delete-only users", async () => {
    asRole(["access_management:select"]);
    const view = renderGroups();
    await screen.findByRole("list", { name: "Access groups" });
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Permissions of Admin" })).not.toBeInTheDocument();
    view.unmount();

    asRole(["access_management:select", "access_management:update"]);
    const updateOnly = renderGroups();
    await openMenu("Admin");
    expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).toEqual(["Edit permissions", "Edit group", "Set as default"]);
    updateOnly.unmount();

    asRole(["access_management:select", "access_management:delete"]);
    renderGroups();
    await openMenu("Member");
    const items = (await screen.findAllByRole("menuitem")).map((el) => el.textContent ?? "");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatch(/^Delete group/);
  });

  it("opens the group menu with a right-click on the card", async () => {
    renderGroups();
    const list = await screen.findByRole("list", { name: "Access groups" });
    fireEvent.contextMenu(within(list).getByText("Admin"));
    expect((await screen.findAllByRole("menuitem")).map((el) => el.textContent)).toContain("Set as default");
  });
});
