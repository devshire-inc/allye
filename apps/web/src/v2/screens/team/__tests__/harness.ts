import { AxiosError, type AxiosResponse } from "axios";

import type { TAccessGroup, TTeam, TUser } from "@/types/team";

/** A coded API rejection: the envelope the server sends, with a code no Projects copy maps. */
export function codedError(message: string, status = 422, code = "TEAM_TEST_CODE"): AxiosError {
  const config = { url: "/api/users", method: "post" } as never;
  const response = {
    status,
    data: { requestId: "req-1", error: { statusCode: status, message: { code, message } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

export function makeTeam(overrides: Partial<TTeam> = {}): TTeam {
  return {
    id: "t1",
    name: "Alpha",
    description: "Alpha team",
    prefix: "ALP",
    next_key_number: 4,
    membersCount: 2,
    created_at: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

export function makeGroup(overrides: Partial<TAccessGroup> = {}): TAccessGroup {
  return {
    id: "g1",
    name: "Admin",
    description: "Everything",
    is_default: false,
    group_permissions: [],
    created_at: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

export function makeUser(overrides: Partial<TUser> = {}): TUser {
  return {
    id: "u1",
    email: "jane@example.com",
    name: "Jane Doe",
    type: "human",
    status: "active",
    team_id: "t1",
    team_members: [{ team_id: "t1", role: "member", team: { id: "t1", name: "Alpha", prefix: "ALP" } }],
    access_group_id: "g1",
    lastLoginAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

export const TEAMS: TTeam[] = [makeTeam(), makeTeam({ id: "t2", name: "Beta", prefix: "BET", description: "Beta team" })];
export const GROUPS: TAccessGroup[] = [makeGroup(), makeGroup({ id: "g2", name: "Member", is_default: true })];
export const USERS: TUser[] = [
  makeUser(),
  makeUser({
    id: "u2",
    email: "john@example.com",
    name: "John Smith",
    status: "pending",
    team_id: "t2",
    team_members: [{ team_id: "t2", role: "member", team: { id: "t2", name: "Beta", prefix: "BET" } }],
    access_group_id: "g2",
    lastLoginAt: undefined,
  }),
  makeUser({ id: "u3", email: "mary@example.com", name: "Mary Poe", status: "inactive", access_group_id: "g2" }),
];
