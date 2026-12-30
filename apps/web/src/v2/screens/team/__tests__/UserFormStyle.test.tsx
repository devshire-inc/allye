import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { GROUPS, TEAMS, USERS } from "./harness";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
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
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

/** Invite / edit user restyle (ALY-120.2, BR-02, D-02): mono prompt title and pill team rows, in place. */
describe("Invite and edit user form style", () => {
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

  const renderTeam = () =>
    renderWithProviders(
      <ConfirmProvider>
        <TeamScreen />
      </ConfirmProvider>,
    );

  async function openInvite() {
    renderTeam();
    await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
    return screen.findByRole("dialog", { name: "Invite User" });
  }

  it("shows a mono accent title with a decorative prompt and keeps the accessible name", async () => {
    const dialog = await openInvite();
    const title = within(dialog).getByRole("heading", { name: "Invite User" });
    for (const cls of ["font-mono", "text-ay-md", "text-ay-a"]) expect(title).toHaveClass(cls);
    expect(title.querySelector('[aria-hidden="true"]')?.textContent).toBe("> ");
  });

  it("renders team options as pill rows that turn accent when selected", async () => {
    const dialog = await openInvite();
    const box = within(dialog).getByRole("checkbox", { name: TEAMS[0]!.name });
    const row = box.closest("label")!;
    for (const cls of ["rounded-ay-pill", "border", "border-ay-b", "bg-ay-p"]) expect(row).toHaveClass(cls);
    await userEvent.click(box);
    expect(row).toHaveClass("rounded-ay-pill", "border-ay-a", "bg-ay-as");
    expect(row).not.toHaveClass("border-ay-b");
    expect(row).toHaveAttribute("data-selected", "true");
  });

});
