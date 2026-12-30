import { runWithSudoRetry } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useTeams } from "@/hooks/use-teams";
import { useTeamsManagement } from "@/hooks/use-teams-management";
import type { TTeam } from "@/types/team";

/** "1 member" / "2 members" (D-01); local to the v2 Team screen. */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** The list endpoint may return only `_count.members` (QA-020); `undefined` when neither count is present (BR-01). */
export function memberCountLabel(team: TTeam): string | null {
  const count = team.membersCount ?? (team as TTeam & { _count?: { members?: number } })._count?.members;
  return typeof count === "number" ? pluralize(count, "member") : null;
}

export interface TeamInput {
  name: string;
  description?: string;
  prefix: string;
}

/**
 * Teams tab data (ALY-76.12, AC-01, AC-14, BR-02, D-06). v2-owned: composes the shared `useTeamsManagement`
 * query (inactive teams on request) with the same service requests as v1 `pages/Team.tsx` (handleSaveTeam,
 * handleDeleteTeam). When the management list is empty the teams returned with the users are shown instead
 * (v1 `allTeams`, T5). Every mutation goes through `runWithSudoRetry` (one `requestSudo()` and one retry on a
 * coded 403 SUDO_REQUIRED). Toasts, confirms and error display stay with the caller.
 */
export function useTeamsTab() {
  const { requestSudo } = useSudo();
  const mgmt = useTeamsManagement();
  const withUsers = useTeams();

  const sudo = <T>(action: () => Promise<T>): Promise<T> => runWithSudoRetry(action, requestSudo);

  // The shared hooks return the API shapes of '@/types/teams.types'; the Team screen is typed against
  // '@/types/team' (same payloads, stricter field types), re-typed once here as in `use-team-members`.
  const teams = (mgmt.teams.length > 0 ? mgmt.teams : withUsers.teams) as unknown as TTeam[];

  return {
    teams,
    loading: mgmt.loading,
    showInactive: mgmt.showInactive,
    setShowInactive: mgmt.setShowInactive,
    createTeam: (input: TeamInput): Promise<unknown> => sudo(() => mgmt.createTeam(input)),
    updateTeam: (id: string, input: TeamInput): Promise<unknown> => sudo(() => mgmt.updateTeam(id, input)),
    deleteTeam: (id: string): Promise<void> => sudo(() => mgmt.deleteTeam(id)),
  };
}

export type TeamsTabApi = ReturnType<typeof useTeamsTab>;
