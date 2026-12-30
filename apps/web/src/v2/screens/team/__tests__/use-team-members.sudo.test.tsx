import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createTestQueryClient } from "@/test/query-client";

import { useTeamMembers } from "../hooks/use-team-members";
import { codedError, GROUPS, TEAMS, USERS } from "./harness";

const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
  updateUser: vi.fn(),
  addTeamMember: vi.fn(),
  removeTeamMember: vi.fn(),
}));

vi.mock("@/contexts/auth.context", () => ({ useAuth: () => ({ refreshUser: vi.fn() }) }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

// Concurrent membership calls that all need sudo must share one prompt and all apply.
describe("useTeamMembers editUser with concurrent SUDO_REQUIRED", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
    svc.updateUser.mockResolvedValue(USERS[0]);
  });

  it("prompts once and applies every add/remove call", async () => {
    let calls = 0;
    sudo.requestSudo.mockImplementation(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return true;
    });
    const applied: string[] = [];
    svc.addTeamMember.mockRejectedValueOnce(codedError("Re-verify", 403, "SUDO_REQUIRED"));
    svc.removeTeamMember.mockRejectedValueOnce(codedError("Re-verify", 403, "SUDO_REQUIRED"));
    svc.addTeamMember.mockImplementation(async (t: string) => void applied.push(`add:${t}`));
    svc.removeTeamMember.mockImplementation(async (t: string) => void applied.push(`remove:${t}`));

    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useTeamMembers(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));

    const user = { ...USERS[0], team_members: [{ team_id: "t1", role: "member", team: { id: "t1", name: "Alpha", prefix: "ALP" } }] };
    await act(async () => {
      await result.current.editUser(user as never, { name: user.name, teamIds: ["t2"], accessGroupId: user.access_group_id });
    });
    await waitFor(() => expect(applied.sort()).toEqual(["add:t2", "remove:t1"]), { timeout: 2000 });
    expect(calls).toBe(1);
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(svc.addTeamMember).toHaveBeenCalledTimes(2);
    expect(svc.removeTeamMember).toHaveBeenCalledTimes(2);
  });

  // ALY-309 AC-07: the API refuses a new name for a person of two organizations; the rest of the save must still work.
  it("sends the name only when it changed, and reloads the list after a team change", async () => {
    svc.addTeamMember.mockReset().mockResolvedValue(undefined);
    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useTeamMembers(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const user = { ...USERS[0], team_members: [] };
    const reads = svc.getTeamManagementData.mock.calls.length;

    await act(() => result.current.editUser(user as never, { name: user.name, teamIds: ["t2"], accessGroupId: user.access_group_id }));
    expect(svc.updateUser).not.toHaveBeenCalled();
    expect(svc.addTeamMember).toHaveBeenCalledWith("t2", user.id);
    await waitFor(() => expect(svc.getTeamManagementData.mock.calls.length).toBeGreaterThan(reads));

    await act(() => result.current.editUser(user as never, { name: "New name", teamIds: [], accessGroupId: user.access_group_id }));
    expect(svc.updateUser).toHaveBeenCalledWith(user.id, { name: "New name" });
  });
});
