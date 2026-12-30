import { notifyError, toast, useConfirm } from "@v2/ui";

import type { TAccessGroup } from "@/types/team";

import type { AccessGroupsApi } from "./use-access-groups";

/** Set default and delete for access groups with the v1 messages (pages/Team.tsx). Needs a `<ConfirmProvider>`. */
export function useGroupActions(api: Pick<AccessGroupsApi, "setDefault" | "deleteGroup">) {
  const confirm = useConfirm();

  const setDefault = async (group: TAccessGroup): Promise<void> => {
    try {
      await api.setDefault(group.id);
      toast.success(`${group.name} is now the default group`);
    } catch (error) {
      notifyError(error);
    }
  };

  const remove = async (group: TAccessGroup): Promise<void> => {
    // Unreachable from the menu (the item renders disabled); kept as v1 handleDeleteGroup.
    if (group.is_default) {
      toast.error("Cannot delete the default group");
      return;
    }
    const ok = await confirm({
      title: "Delete Access Group?",
      description: `This will delete ${group.name} and move users to the default group.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.deleteGroup(group.id);
      toast.success("Access group deleted");
    } catch (error) {
      notifyError(error);
    }
  };

  return { setDefault, remove };
}
