import { formatDistanceToNow } from "date-fns";

import type { PillTone } from "@v2/ui";

import type { TUser, UserStatus } from "@/types/team";

/** Persisted-state keys of the Team screen: a contract with v1 (never rename). */
export const TEAM_TAB_KEY = "allye:team:tab";
export const TEAM_USER_STATUS_KEY = "allye:team:userStatus";
export const TEAM_USER_TEAM_KEY = "allye:team:userTeam";

/** The value stored for the Access Groups tab is `access`, as in v1. */
export type TeamTab = "users" | "teams" | "access";

export const STATUS_LABEL: Record<UserStatus, string> = {
  active: "Active",
  invited: "Invited",
  pending: "Pending",
  inactive: "Inactive",
  suspended: "Suspended",
};

export const STATUS_TONE: Record<UserStatus, PillTone> = {
  active: "green",
  invited: "blue",
  pending: "warn",
  inactive: "neutral",
  suspended: "red",
};

export const STATUS_FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: "all", label: "All Status" },
  { value: "active", label: "Active" },
  { value: "invited", label: "Invited" },
  { value: "pending", label: "Pending" },
  { value: "inactive", label: "Inactive" },
  { value: "suspended", label: "Suspended" },
];

export function statusLabel(status: string | undefined): string {
  return STATUS_LABEL[(status || "pending").toLowerCase() as UserStatus] ?? "Unknown";
}

export function statusTone(status: string | undefined): PillTone {
  return STATUS_TONE[(status || "pending").toLowerCase() as UserStatus] ?? "neutral";
}

export function isInvitePending(user: Pick<TUser, "status">): boolean {
  return user.status === "pending" || user.status === "invited";
}

/** v1 `UsersTable` filter: name or email (case-insensitive), status, and team (membership or primary team). */
export function filterUsers(users: TUser[], search: string, status: string, team: string): TUser[] {
  const q = search.toLowerCase();
  return users.filter((user) => {
    const matchesSearch = !q || user.name.toLowerCase().includes(q) || user.email.toLowerCase().includes(q);
    const matchesStatus = status === "all" || user.status === status;
    const matchesTeam = team === "all" || user.team_members?.some((tm) => tm.team_id === team) || user.team_id === team;
    return matchesSearch && matchesStatus && Boolean(matchesTeam);
  });
}

/** Team chips of a user: membership prefixes (or names), else the primary team prefix. */
export function teamChips(user: TUser): { id: string; label: string }[] {
  if (user.team_members && user.team_members.length > 0) {
    return user.team_members.map((tm) => ({ id: tm.team_id, label: tm.team.prefix || tm.team.name }));
  }
  if (user.team) return [{ id: user.team.id, label: user.team.prefix }];
  return [];
}

export function lastActive(user: Pick<TUser, "lastLoginAt">): string {
  return user.lastLoginAt ? formatDistanceToNow(new Date(user.lastLoginAt), { addSuffix: true }) : "Never";
}
