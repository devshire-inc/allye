import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createTestQueryClient } from "@/test/query-client";

import { useTeamMembers } from "../hooks/use-team-members";
import { GROUPS, TEAMS, USERS } from "./harness";

const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({
  getTeamManagementData: vi.fn(),
  listTeams: vi.fn(),
  listTeamsSummary: vi.fn(),
  listAccessGroups: vi.fn(),
  createUser: vi.fn(),
  addTeamMember: vi.fn(),
}));

vi.mock("@/contexts/auth.context", () => ({ useAuth: () => ({ refreshUser: vi.fn() }) }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/team.service", () => ({ teamService: svc }));
vi.mock("@/services/mfa.service", () => ({ mfaService: { adminReset: vi.fn() } }));

const base = { email: "a@b.co", name: "Ann Lee", teamIds: ["t1", "t2"], accessGroupId: "g1" };

async function setup() {
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useTeamMembers(), { wrapper });
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

describe("useTeamMembers inviteUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTeamManagementData.mockResolvedValue({ users: USERS, teams: TEAMS, accessGroups: GROUPS });
    svc.listTeams.mockResolvedValue(TEAMS);
    svc.listTeamsSummary.mockResolvedValue(TEAMS);
    svc.listAccessGroups.mockResolvedValue(GROUPS);
    svc.createUser.mockResolvedValue({ id: "nu" });
    svc.addTeamMember.mockResolvedValue(undefined);
  });

  it("reuses the created user only when the whole signature matches", async () => {
    svc.addTeamMember.mockRejectedValueOnce(new Error("full"));
    const { result } = await setup();
    await act(async () => {
      await expect(result.current.inviteUser(base)).rejects.toThrow("full");
    });
    expect(result.current.pendingInvite).toMatchObject({ email: "a@b.co", firstTeamId: "t1", added: ["t1"] });

    await act(async () => result.current.inviteUser(base));
    expect(svc.createUser).toHaveBeenCalledTimes(1);
    expect(result.current.pendingInvite).toBeNull();
  });

  it.each([
    ["name", { name: "Ann Other" }],
    ["access group", { accessGroupId: "g2" }],
    ["first team", { teamIds: ["t2", "t1"] }],
    ["email", { email: "c@d.co" }],
  ])("creates a new user when the %s changed", async (_label, change) => {
    svc.addTeamMember.mockRejectedValueOnce(new Error("full"));
    const { result } = await setup();
    await act(async () => {
      await expect(result.current.inviteUser(base)).rejects.toThrow("full");
    });
    await act(async () => result.current.inviteUser({ ...base, ...change }));
    expect(svc.createUser).toHaveBeenCalledTimes(2);
  });

  it("never stores a pending invite or reports success when the created user has no id and extra teams are needed", async () => {
    svc.createUser.mockResolvedValue(undefined);
    const { result } = await setup();
    await act(async () => {
      await expect(result.current.inviteUser(base)).rejects.toThrow(/did not return the created user/);
    });
    expect(result.current.pendingInvite).toBeNull();
    expect(svc.addTeamMember).not.toHaveBeenCalled();
  });

  it("succeeds for a single team even when the response carries no id", async () => {
    svc.createUser.mockResolvedValue(undefined);
    const { result } = await setup();
    await act(async () => result.current.inviteUser({ ...base, teamIds: ["t1"] }));
    expect(result.current.pendingInvite).toBeNull();
  });
});
