import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { MODULES, PERM_GROUPS, TEAMS, makeGroup, permissionsOf } from "./teams-harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "tid"), dismiss: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
  updateAccessGroup: vi.fn(),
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

// The sheet renders as a vaul bottom sheet in jsdom (no matchMedia match): its content is driven with fireEvent.
async function openMatrix(name = "Admin") {
  localStorage.setItem("allye:team:tab", JSON.stringify("access"));
  renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Edit permissions" }));
  return screen.findByRole("dialog", { name: "Permission Matrix" });
}

const checked = (sheet: HTMLElement, name: string) => (within(sheet).getByRole("checkbox", { name }) as HTMLElement).getAttribute("aria-checked") === "true";
const click = (el: HTMLElement) => fireEvent.click(el);

describe("PermissionMatrix", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: PERM_GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(PERM_GROUPS);
    modulesSvc.getAvailableModules.mockResolvedValue(MODULES);
    svc.updateAccessGroup.mockResolvedValue(undefined);
  });

  it("is a desktop drawer whose has exactly one padding layer (AC-06)", async () => {
    const original = window.matchMedia;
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
    try {
      const sheet = await openMatrix();
      await within(sheet).findByRole("checkbox", { name: "Projects View" });
      const padding = /(^|\s)(md:)?p[xytblr]?-ay-(?!0(\s|$))\d+(\s|$)/;
      const layers = [sheet, ...Array.from(sheet.children)].filter((el) => padding.test(el.getAttribute("class") ?? ""));
            // Exactly one layer: the Sheet's `padded`. This deviates from D-06 ("stays as it is") on purpose: zero desktop
      // padding (drawer flush with its edge) was the QA-023 defect. The table scrolls inside its own overflow-x-auto.
      expect(sheet.className).toContain("md:pl-ay-24");
      expect(sheet.className).toContain("md:pt-ay-inset-24-top");
      expect(layers.length).toBe(1);
    } finally {
      window.matchMedia = original;
    }
  });

  it("toggles cells, rows, columns and all permissions", async () => {
    const sheet = await openMatrix();
    await within(sheet).findByRole("checkbox", { name: "Projects View" });
    // Stored grants: projects select + update, skills select. Skills only allows select and update.
    expect(checked(sheet, "Projects View")).toBe(true);
    expect(checked(sheet, "Projects Create")).toBe(false);
    expect(within(sheet).queryByRole("checkbox", { name: "Skills Create" })).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("checkbox", { name: "Skills Manage" })).not.toBeInTheDocument();
    expect(within(sheet).getAllByLabelText("Not applicable")).toHaveLength(5);
    expect(within(sheet).getByText("3/9 permissions")).toBeInTheDocument();

    click(within(sheet).getByRole("checkbox", { name: "Projects Create" }));
    expect(checked(sheet, "Projects Create")).toBe(true);

    // A whole module (row): every action the module allows.
    click(within(sheet).getByRole("button", { name: "Toggle all Skills" }));
    expect(checked(sheet, "Skills View")).toBe(true);
    expect(checked(sheet, "Skills Edit")).toBe(true);
    click(within(sheet).getByRole("button", { name: "Toggle all Skills" }));
    expect(checked(sheet, "Skills View")).toBe(false);
    expect(checked(sheet, "Skills Edit")).toBe(false);

    // A whole action (column): only modules that allow it.
    click(within(sheet).getByRole("button", { name: "Toggle all Delete" }));
    expect(checked(sheet, "Projects Delete")).toBe(true);

    click(within(sheet).getByRole("button", { name: "Select All" }));
    expect(within(sheet).getByText("9/9 permissions")).toBeInTheDocument();
    click(within(sheet).getByRole("button", { name: "Clear All" }));
    expect(within(sheet).getByText("0/9 permissions")).toBeInTheDocument();
  });

  it("saves the granted permissions as module:action ids", async () => {
    const sheet = await openMatrix();
    await within(sheet).findByRole("checkbox", { name: "Projects View" });
    click(within(sheet).getByRole("checkbox", { name: "Projects Edit" }));
    click(within(sheet).getByRole("checkbox", { name: "Skills Edit" }));
    click(within(sheet).getByRole("button", { name: "Save Permissions" }));
    await waitFor(() => expect(svc.updateAccessGroup).toHaveBeenCalledTimes(1));
    const [id, body] = svc.updateAccessGroup.mock.calls[0] as [string, { permissions: string[] }];
    expect(id).toBe("g1");
    expect([...body.permissions].sort()).toEqual(["projects:select", "skills:select", "skills:update"]);
    expect(toasts.success).toHaveBeenCalledWith("Permissions saved");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Permission Matrix" })).not.toBeInTheDocument());
  });

  it("disables Save and Reset until the matrix changes and resets to the stored state", async () => {
    const sheet = await openMatrix();
    await within(sheet).findByRole("checkbox", { name: "Projects View" });
    expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeDisabled();
    expect(within(sheet).getByRole("button", { name: "Reset" })).toBeDisabled();
    click(within(sheet).getByRole("checkbox", { name: "Projects Create" }));
    expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeEnabled();
    expect(within(sheet).getByRole("button", { name: "Reset" })).toBeEnabled();
    click(within(sheet).getByRole("button", { name: "Reset" }));
    expect(checked(sheet, "Projects Create")).toBe(false);
    expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeDisabled();
    // Toggling back to the stored value is also "no change".
    click(within(sheet).getByRole("checkbox", { name: "Projects Create" }));
    click(within(sheet).getByRole("checkbox", { name: "Projects Create" }));
    expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeDisabled();
  });

  describe("a group stored before the current modules", () => {
    // `skills` is missing entirely and `legacy` is no longer listed; both are real states of old groups.
    const LEGACY = makeGroup({
      id: "g3",
      name: "Legacy",
      group_permissions: [...permissionsOf(["projects:select"], [MODULES[0]!]), { module: "legacy", action: "select", is_granted: true }],
    });
    const payload = () => (svc.updateAccessGroup.mock.calls[0] as [string, { permissions: string[] }])[1].permissions.slice().sort();

    beforeEach(() => {
      svc.getTeamManagementData.mockResolvedValue({ users: [], teams: TEAMS, accessGroups: [LEGACY] });
      svc.listAccessGroups.mockResolvedValue([LEGACY]);
    });

    it("opens unchanged, shows the missing module ungranted and keeps unlisted grants on save", async () => {
      const sheet = await openMatrix("Legacy");
      await within(sheet).findByRole("checkbox", { name: "Skills View" });
      expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeDisabled();
      expect(within(sheet).getByRole("button", { name: "Reset" })).toBeDisabled();
      expect(checked(sheet, "Skills View")).toBe(false);
      expect(checked(sheet, "Skills Edit")).toBe(false);
      click(within(sheet).getByRole("checkbox", { name: "Skills View" }));
      expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeEnabled();
      click(within(sheet).getByRole("checkbox", { name: "Skills View" }));
      expect(within(sheet).getByRole("button", { name: "Save Permissions" })).toBeDisabled();
      click(within(sheet).getByRole("checkbox", { name: "Skills View" }));
      click(within(sheet).getByRole("button", { name: "Save Permissions" }));
      await waitFor(() => expect(svc.updateAccessGroup).toHaveBeenCalledTimes(1));
      expect(payload()).toEqual(["legacy:select", "projects:select", "skills:select"]);
    });

    it("Clear All also revokes grants of unlisted modules and Select All adds only listed cells", async () => {
      const sheet = await openMatrix("Legacy");
      await within(sheet).findByRole("checkbox", { name: "Skills View" });
      click(within(sheet).getByRole("button", { name: "Select All" }));
      expect(within(sheet).getByText("9/9 permissions")).toBeInTheDocument();
      click(within(sheet).getByRole("button", { name: "Clear All" }));
      expect(within(sheet).getByText("0/9 permissions")).toBeInTheDocument();
      click(within(sheet).getByRole("button", { name: "Save Permissions" }));
      await waitFor(() => expect(svc.updateAccessGroup).toHaveBeenCalledTimes(1));
      expect(payload()).toEqual([]);
    });

    it("Select All keeps the unlisted grant and adds only allowed cells", async () => {
      const sheet = await openMatrix("Legacy");
      await within(sheet).findByRole("checkbox", { name: "Skills View" });
      click(within(sheet).getByRole("button", { name: "Select All" }));
      click(within(sheet).getByRole("button", { name: "Save Permissions" }));
      await waitFor(() => expect(svc.updateAccessGroup).toHaveBeenCalledTimes(1));
      const ids = payload();
      expect(ids).toHaveLength(10);
      expect(ids).toContain("legacy:select");
      expect(ids).not.toContain("skills:insert");
    });
  });
});
