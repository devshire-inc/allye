import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { runWithSudoRetry } from "@v2/ui";

import { useAuth } from "@/contexts/auth.context";
import { useSudo } from "@/contexts/sudo.context";
import { useAccessGroupsManagement } from "@/hooks/use-access-groups-management";
import { useTeams } from "@/hooks/use-teams";
import { useTeamsManagement } from "@/hooks/use-teams-management";
import { queryKeys } from "@/lib/query-keys";
import { mfaService } from "@/services/mfa.service";
import { teamService } from "@/services/team.service";
import type { TAccessGroup, TTeam, TUser, UserStatus } from "@/types/team";

export interface InviteUserInput {
  email: string;
  name: string;
  /** The first team goes with the create request, the rest through addTeamMember (v1 handleSaveUser). */
  teamIds: string[];
  accessGroupId: string;
}

export interface EditUserInput {
  name: string;
  teamIds: string[];
  accessGroupId: string;
}

/** What an invite created: the signature of the request that made the user, and the teams attached so far. */
export interface PendingInviteInfo {
  email: string;
  name: string;
  accessGroupId: string;
  firstTeamId: string;
  /** Team ids the created user already belongs to (the first team plus the extra teams added so far). */
  added: string[];
}

interface PendingInvite {
  info: PendingInviteInfo;
  userId: string;
}

const signatureOf = (i: Pick<PendingInviteInfo, "email" | "name" | "accessGroupId" | "firstTeamId">) =>
  JSON.stringify([i.email, i.name, i.accessGroupId, i.firstTeamId]);

/**
 * Team members hook (ALY-76.2, AC-01, BR-02, D-01, D-06). v2-owned: composes the shared `useTeams`,
 * `useTeamsManagement` and `useAccessGroupsManagement` queries with the same service requests as v1
 * `pages/Team.tsx` (handleSaveUser, handleUserStatusChange, handleResendInvite, handleDeleteUser,
 * handleResetMfa). Every mutation goes through `runWithSudoRetry` (one `requestSudo()` and one retry on a coded
 * 403 SUDO_REQUIRED). Toasts and error display stay with the caller.
 *
 * Deviation from v1 (TE13): when an extra team could not be added after the user was created, a retry reuses
 * the created user (and skips the teams already added) instead of creating it again. The reuse is keyed on the
 * whole signature (email, name, access group, first team): a retry with any of them changed creates a new
 * user. The form locks those fields while an invite is pending (`pendingInvite`), so a mismatch cannot happen
 * through the UI. Teams already attached stay attached (the form locks them as well).
 */
export function useTeamMembers() {
  const { requestSudo } = useSudo();
  const { refreshUser } = useAuth();
  const queryClient = useQueryClient();
  const members = useTeams();
  const teamsMgmt = useTeamsManagement();
  const groupsMgmt = useAccessGroupsManagement();
  const pending = useRef<PendingInvite | null>(null);
  const [pendingInvite, setPendingInvite] = useState<PendingInviteInfo | null>(null);

  const sudo = <T>(action: () => Promise<T>): Promise<T> => runWithSudoRetry(action, requestSudo);

  // The hooks return the API shapes of '@/types/teams.types'; the Team screen is typed against
  // '@/types/team' (same payloads, stricter field types). Re-typed once here, as v1 does at the page boundary.
  const users = members.users as unknown as TUser[];
  const teams = (teamsMgmt.teams.length > 0 ? teamsMgmt.teams : members.teams) as unknown as TTeam[];
  const accessGroups = (groupsMgmt.accessGroups.length > 0 ? groupsMgmt.accessGroups : members.accessGroups) as unknown as TAccessGroup[];

  const track = (next: PendingInvite | null) => {
    pending.current = next;
    setPendingInvite(next ? { ...next.info, added: [...next.info.added] } : null);
  };

  const inviteUser = async (input: InviteUserInput): Promise<void> => {
    const firstTeamId = input.teamIds[0] as string;
    const wanted = { email: input.email, name: input.name, accessGroupId: input.accessGroupId, firstTeamId };
    let state = pending.current && signatureOf(pending.current.info) === signatureOf(wanted) ? pending.current : null;
    if (!state) {
      const created = await sudo(() =>
        members.createUser({ email: input.email, name: input.name, teamId: firstTeamId, accessGroupId: input.accessGroupId }),
      );
      if (!created?.id) {
        // Never remember a user whose id is unknown; extra teams cannot be attached without it.
        track(null);
        if (input.teamIds.length > 1) throw new Error("The server did not return the created user, so its other teams were not added.");
        return;
      }
      state = { info: { ...wanted, added: [firstTeamId] }, userId: created.id };
      track(state);
    }
    const current = state;
    const extra = input.teamIds.slice(1).filter((id) => !current.info.added.includes(id));
    if (input.teamIds.length > 1) {
      await Promise.all(
        extra.map(async (teamId) => {
          await sudo(() => teamService.addTeamMember(teamId, current.userId));
          current.info.added.push(teamId);
          track(current);
        }),
      );
      void refreshUser();
    }
    track(null);
  };

  /** Forget a half-finished invite (the form was closed or restarted). */
  const resetInvite = () => track(null);

  const editUser = async (user: TUser, input: EditUserInput): Promise<void> => {
    // An unchanged name is not sent: the API refuses it for a person of two organizations, and the rest would be lost.
    if (input.name !== user.name?.trim()) await sudo(() => members.updateUser(user.id, { name: input.name }));
    const oldTeamIds = user.team_members?.map((tm) => tm.team_id) || [];
    const toAdd = input.teamIds.filter((id) => !oldTeamIds.includes(id));
    const toRemove = oldTeamIds.filter((id) => !input.teamIds.includes(id));
    await Promise.all([
      ...toAdd.map((teamId) => sudo(() => teamService.addTeamMember(teamId, user.id))),
      ...toRemove.map((teamId) => sudo(() => teamService.removeTeamMember(teamId, user.id))),
    ]);
    if (input.accessGroupId && input.accessGroupId !== user.access_group_id) {
      await sudo(() => members.updateUserAccessGroup(user.id, input.accessGroupId));
    }
    if (toAdd.length > 0 || toRemove.length > 0) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.teams.all });
      void refreshUser();
    }
  };

  const setStatus = (user: TUser, status: UserStatus): Promise<void> =>
    sudo(() => members.updateUserStatus(user.id, status)).then(() => undefined);

  const resendInvite = (user: TUser): Promise<void> => sudo(() => members.resendInvite(user.id));

  const removeUser = (user: TUser): Promise<void> => sudo(() => members.deleteUser(user.id));

  const resetMfa = (user: TUser): Promise<void> => sudo(() => mfaService.adminReset(user.id));

  return {
    users,
    teams,
    accessGroups,
    loading: members.loading || teamsMgmt.loading || groupsMgmt.loading,
    inviteUser,
    resetInvite,
    pendingInvite,
    editUser,
    setStatus,
    resendInvite,
    removeUser,
    resetMfa,
  };
}
