import { notifyError, toast, useConfirm } from "@v2/ui";

import type { TTeam } from "@/types/team";

import type { TeamsTabApi } from "./use-teams-tab";

/** Delete a team with the v1 messages (pages/Team.tsx handleDeleteTeam). Needs a `<ConfirmProvider>`. */
export function useTeamActions(api: Pick<TeamsTabApi, "deleteTeam">) {
  const confirm = useConfirm();

  const remove = async (team: TTeam): Promise<void> => {
    const ok = await confirm({
      title: "Delete Team?",
      description: `This will delete ${team.name} and unassign all members.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.deleteTeam(team.id);
      toast.success("Team deleted successfully");
    } catch (error) {
      notifyError(error);
    }
  };

  return { remove };
}
