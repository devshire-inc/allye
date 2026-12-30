import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { GROUPS, makeUser, TEAMS, USERS } from "./harness";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const modulesSvc = vi.hoisted(() => ({ getAvailableModules: vi.fn().mockResolvedValue([]) }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => env.mobile,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/modules.service", () => ({ modulesService: modulesSvc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

const PAGE_GRID = 'div.pointer-events-none[data-tone="b"]';
const pageGrid = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(PAGE_GRID)).filter((el) => el.style.backgroundSize === "22px 22px");

function renderTeam() {
  return renderWithProviders(
    <ConfirmProvider>
      <TeamScreen />
    </ConfirmProvider>,
  );
}

describe("TeamScreen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    env.mobile = false;
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
  });

  it("shows the Users, Teams and Access Groups tabs and persists the active one", async () => {
    renderTeam();
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Users3", "Teams2", "Access Groups2"]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: /Teams/ }));
    expect(screen.getByRole("tab", { name: /Teams/ })).toHaveAttribute("aria-selected", "true");
    expect(localStorage.getItem("allye:team:tab")).toBe('"teams"');
    await userEvent.click(screen.getByRole("tab", { name: /Access Groups/ }));
    expect(localStorage.getItem("allye:team:tab")).toBe('"access"');
  });

  it("restores the persisted tab", async () => {
    localStorage.setItem("allye:team:tab", '"teams"');
    renderTeam();
    expect(await screen.findByRole("tab", { name: /Teams/, selected: true })).toBeInTheDocument();
  });

  it("falls back to the defaults when the persisted tab or status is unknown", async () => {
    localStorage.setItem("allye:team:tab", '"bogus"');
    localStorage.setItem("allye:team:userStatus", '"bogus"');
    renderTeam();
    expect(await screen.findByRole("tab", { name: /Users/, selected: true })).toBeInTheDocument();
    expect(screen.getByText("Jane Doe")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveValue("all");
  });

  it("draws the page grid on desktop and none on phones (ALY-130 AC-08)", async () => {
    const view = renderTeam();
    const region = await screen.findByRole("region", { name: "Team Management" });
    const grids = pageGrid(region);
    expect(grids).toHaveLength(1);
    expect(grids[0]).toHaveClass("-z-10");
    view.unmount();

    env.mobile = true;
    renderTeam();
    const phone = await screen.findByRole("region", { name: "Team Management" });
    expect(pageGrid(phone)).toHaveLength(0);
  });

  it("renders the Team Management header", async () => {
    renderTeam();
    const region = await screen.findByRole("region", { name: "Team Management" });
    expect(within(region).getByText("$ team / management")).toBeInTheDocument();
    expect(within(region).getByRole("heading", { level: 1 })).toHaveTextContent("team");
  });

  it("shows a loading state until users, teams and access groups are loaded", async () => {
    svc.listAccessGroups.mockReturnValue(new Promise(() => {}));
    renderTeam();
    expect(await screen.findByRole("status", { name: "Loading team" })).toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Team Management" })).toBeInTheDocument();
  });

  it("counts users, pending invites, teams and access groups", async () => {
    renderTeam();
    const stats = await screen.findByRole("list", { name: "Team stats" });
    const text = (label: string) => within(stats).getByText(label).closest("button")!.textContent;
    expect(text("Total Users")).toContain("3");
    expect(text("Total Users")).toContain("1 active");
    expect(text("Pending Invites")).toContain("1");
    expect(text("Teams")).toContain("2");
    expect(text("Access Groups")).toContain("2");
  });

  it("falls back to the teams and groups returned with the users", async () => {
    svc.listTeams.mockResolvedValue([]);
    svc.listAccessGroups.mockResolvedValue([]);
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    renderTeam();
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Users3", "Teams2", "Access Groups2"]);
  });

  it("shows the Invite user button only with insert permission", async () => {
    const view = renderTeam();
    expect(await screen.findByRole("button", { name: "Invite user" })).toBeInTheDocument();
    view.unmount();
    auth.current = { ...roleAuth("viewer"), refreshUser: vi.fn() };
    renderTeam();
    await screen.findAllByRole("tab");
    expect(screen.queryByRole("button", { name: "Invite user" })).not.toBeInTheDocument();
  });

  it("opens the Teams tab from its stat card and filters pending invites from the Pending card", async () => {
    renderTeam();
    const stats = await screen.findByRole("list", { name: "Team stats" });
    await userEvent.click(within(stats).getByText("Pending Invites").closest("button")!);
    await waitFor(() => expect(localStorage.getItem("allye:team:userStatus")).toBe('"pending"'));
    expect(screen.getByText("John Smith")).toBeInTheDocument();
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    await userEvent.click(within(stats).getByText("Teams").closest("button")!);
    expect(screen.getByRole("tab", { name: /Teams/ })).toHaveAttribute("aria-selected", "true");
  });

  it.each(["pending", "invited"] as const)("offers no two-step reset while the status is %s (ALY-332 AC-23)", async (status) => {
    const invited = makeUser({ id: "u4", email: "ana@example.com", name: "Ana Lima", status });
    svc.getTeamManagementData.mockResolvedValue({ users: [...USERS, invited], teams: TEAMS, accessGroups: GROUPS });
    renderTeam();

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Ana Lima" }));
    expect(await screen.findByRole("menuitem", { name: "Resend invite" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Reset MFA" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "Actions for Jane Doe" }));
    expect(await screen.findByRole("menuitem", { name: "Reset MFA" })).toBeInTheDocument();
  });
});
