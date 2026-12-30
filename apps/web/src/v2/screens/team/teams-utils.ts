import { isAxiosError } from "axios";

import type { TAccessGroup, TTeam } from "@/types/team";

/** Persisted-state key of the Teams view mode: a contract with v1 (never rename). */
export const TEAM_VIEW_KEY = "allye:team:viewMode";
export type TeamView = "grid" | "list";

/** Band classes of a team card (literal classes so the Tailwind scan sees them); inactive teams are muted. */
const BANDS = [
  "bg-ay-g text-ay-ai",
  "bg-ay-blue text-ay-ai",
  "bg-ay-warn text-ay-ai",
  "bg-ay-vio text-ay-ai",
  "bg-ay-cyan text-ay-ai",
  "bg-ay-a text-ay-ai",
] as const;
const BAND_INACTIVE = "bg-ay-r text-ay-m";

export const isTeamInactive = (team: Pick<TTeam, "deleted_at">): boolean => Boolean(team.deleted_at);

/** v1 `getTeamColor`: a stable hash of the id picks the band. */
export function teamBand(team: Pick<TTeam, "id" | "deleted_at">): string {
  if (isTeamInactive(team)) return BAND_INACTIVE;
  let hash = 0;
  for (let i = 0; i < team.id.length; i++) {
    hash = team.id.charCodeAt(i) + ((hash << 5) - hash);
    hash |= 0;
  }
  return BANDS[Math.abs(hash) % BANDS.length]!;
}

/** "Next ID ALP-0004". */
export const nextTeamId = (team: Pick<TTeam, "prefix" | "next_key_number">): string =>
  `${team.prefix}-${String(team.next_key_number).padStart(4, "0")}`;

/** v1 `filteredTeams`: name, prefix or description, case-insensitive. */
export function filterTeams(teams: TTeam[], search: string): TTeam[] {
  const q = search.trim().toLowerCase();
  if (!q) return teams;
  return teams.filter(
    (t) => t.name.toLowerCase().includes(q) || t.prefix.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q),
  );
}

/** The server's raw message of a rejected request (v1 reads `error.message` as a string or `{ message }`). */
export function rawServerMessage(error: unknown): string | undefined {
  if (!isAxiosError(error)) return undefined;
  const msg = (error.response?.data as { error?: { message?: string | { message?: string } } } | undefined)?.error?.message;
  return typeof msg === "string" ? msg : msg?.message;
}

/** Which team field a 409 refers to (v1 TeamFormDialog: `name_already_exists` / `prefix_already_exists`). */
export function duplicateTeamField(error: unknown): "name" | "prefix" | null {
  const message = rawServerMessage(error);
  if (message?.includes("name_already_exists")) return "name";
  if (message?.includes("prefix_already_exists")) return "prefix";
  return null;
}

/** Granted permissions of a group, per module name, for the chips (only modules with at least one grant). */
export function grantedByModule(group: TAccessGroup, modules: { id: string; name: string }[]): { module: string; count: number }[] {
  return modules
    .map((mod) => ({ module: mod.name, count: group.group_permissions.filter((p) => p.module === mod.id && p.is_granted).length }))
    .filter((entry) => entry.count > 0);
}

export const grantedTotal = (group: TAccessGroup): number => group.group_permissions.filter((p) => p.is_granted).length;
