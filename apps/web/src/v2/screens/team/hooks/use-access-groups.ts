import { runWithSudoRetry } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useAccessGroupsManagement } from "@/hooks/use-access-groups-management";
import { useAvailableModules } from "@/hooks/use-modules";
import { useTeams } from "@/hooks/use-teams";
import type { TAccessGroup } from "@/types/team";

export interface GroupInput {
  name: string;
  description?: string;
  is_default: boolean;
}

/**
 * Access groups tab data (ALY-76.12, AC-01, AC-14, BR-02, D-06). v2-owned: composes the shared
 * `useAccessGroupsManagement` and `useAvailableModules` queries with the same service requests as v1
 * `pages/Team.tsx` (handleSaveGroup, handleSetDefaultGroup, handleSavePermissions, handleDeleteGroup). Falls
 * back to the groups returned with the users when the management list is empty (T5). Every mutation goes
 * through `runWithSudoRetry`. Toasts, confirms and error display stay with the caller.
 */
export function useAccessGroups() {
  const { requestSudo } = useSudo();
  const mgmt = useAccessGroupsManagement();
  const withUsers = useTeams();
  const modules = useAvailableModules();

  const sudo = <T>(action: () => Promise<T>): Promise<T> => runWithSudoRetry(action, requestSudo);

  const groups = (mgmt.accessGroups.length > 0 ? mgmt.accessGroups : withUsers.accessGroups) as unknown as TAccessGroup[];

  return {
    groups,
    loading: mgmt.loading,
    modules: modules.modules,
    modulesLoading: modules.isLoading,
    createGroup: (input: GroupInput): Promise<unknown> =>
      sudo(() => mgmt.createAccessGroup({ name: input.name, description: input.description, is_default: input.is_default })),
    updateGroup: (id: string, input: GroupInput): Promise<unknown> =>
      sudo(() => mgmt.updateAccessGroup(id, { name: input.name, description: input.description, is_default: input.is_default })),
    setDefault: (id: string): Promise<unknown> => sudo(() => mgmt.updateAccessGroup(id, { is_default: true })),
    /** `permissionIds` are the granted `module:action` ids (v1 handleSavePermissions). */
    savePermissions: (id: string, permissionIds: string[]): Promise<unknown> =>
      sudo(() => mgmt.updateAccessGroup(id, { permissions: permissionIds })),
    deleteGroup: (id: string): Promise<void> => sudo(() => mgmt.deleteAccessGroup(id)),
  };
}

export type AccessGroupsApi = ReturnType<typeof useAccessGroups>;
