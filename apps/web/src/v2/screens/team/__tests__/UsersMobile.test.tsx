import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import TeamScreen from "../TeamScreen";
import { GROUPS, TEAMS, USERS } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "tid"), dismiss: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
  resendInvite: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => true,
}));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));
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

describe("Team mobile (users)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    auth.current = { ...roleAuth("admin"), refreshUser: vi.fn() };
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
    svc.resendInvite.mockResolvedValue(undefined);
  });

  it("shows the pills, user cards, search and the filter sheet with its badge and reset", async () => {
    renderTeam();
    expect(await screen.findAllByRole("tab")).toHaveLength(3);
    const list = screen.getByRole("list", { name: "Users list" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    await userEvent.type(screen.getByRole("textbox", { name: "Search users" }), "mary");
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    await userEvent.clear(screen.getByRole("textbox", { name: "Search users" }));

    await userEvent.click(screen.getByRole("button", { name: "Filters" }));
    const sheet = await screen.findByRole("dialog", { name: "User Filters" });
    // vaul reads layout on pointerup, which jsdom lacks: sheet content is driven with fireEvent (as Home's tests do).
    fireEvent.change(within(sheet).getByLabelText("Status"), { target: { value: "inactive" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument());
    expect(screen.getByText("Mary Poe")).toBeInTheDocument();
    expect(screen.getByLabelText("1 active filters")).toBeInTheDocument();

  });

  it("resets the persisted filters from the filter sheet", async () => {
    localStorage.setItem("allye:team:userStatus", '"inactive"');
    renderTeam();
    await screen.findByText("Mary Poe");
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "User Filters" })).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(localStorage.getItem("allye:team:userStatus")).toBe('"all"'));
    expect(screen.getByText("Jane Doe", { selector: "span" })).toBeInTheDocument();
  });

  it("opens the Pending Invites drawer and resends from it", async () => {
    renderTeam();
    const stats = await screen.findByRole("list", { name: "Team stats" });
    await userEvent.click(within(stats).getByText("Pending Invites").closest("button")!);
    const drawer = await screen.findByRole("dialog", { name: "Pending Invites" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Resend invite to John Smith" }));
    await waitFor(() => expect(svc.resendInvite).toHaveBeenCalledWith("u2"));
  });

  it("keeps the Invite button inert without insert permission and opens the form with it", async () => {
    const view = renderTeam();
    await userEvent.click(await screen.findByRole("button", { name: "Invite user" }));
    expect(await screen.findByRole("dialog", { name: "Invite User" })).toBeInTheDocument();
    view.unmount();
    auth.current = { ...roleAuth("viewer"), refreshUser: vi.fn() };
    renderTeam();
    const button = await screen.findByRole("button", { name: "Invite user" });
    expect(button).toBeDisabled();
    expect(screen.queryByRole("dialog", { name: "Invite User" })).not.toBeInTheDocument();
  });
});
