import { useState } from "react";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Button, IconButton, Skeleton } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import type { TAccessGroup } from "@/types/team";

import { AccessGroupFormDialog } from "./AccessGroupFormDialog";
import { AccessGroupsList } from "./AccessGroupsList";
import { useAccessGroups } from "./hooks/use-access-groups";
import { useGroupActions } from "./hooks/use-group-actions";
import { PermissionMatrix } from "./PermissionMatrix";

type FormState = { group: TAccessGroup | null } | null;

/**
 * Access Groups tab (ALY-76.12, AC-01, T9, T27-T32, T34-T36, TE9). Group cards with the granted summary, create /
 * edit form, set default, delete and the permission matrix, gated by `team.*`. Prototype Team and M-Team.
 */
export function AccessGroupsTab() {
  const mobile = useIsMobile();
  const api = useAccessGroups();
  const actions = useGroupActions(api);
  const canCreate = useCan("team.create");
  const canCreateMobile = useCan("team.create.mobile-action");
  const [form, setForm] = useState<FormState>(null);
  // Hold the id, not the group: the matrix follows the refreshed list.
  const [matrixId, setMatrixId] = useState<string | null>(null);
  const matrixGroup = api.groups.find((g) => g.id === matrixId) ?? null;

  if (api.loading) {
    return (
      <div role="status" aria-label="Loading access groups" className="flex flex-col gap-ay-12">
        <Skeleton className="h-ay-52 w-full rounded-ay-16" />
        <Skeleton className="h-ay-52 w-full rounded-ay-16" />
      </div>
    );
  }

  const openCreate = () => setForm({ group: null });

  return (
    <div className="flex flex-col gap-ay-12">
      <div className="flex items-center justify-end gap-ay-8">
        {mobile ? (
          <IconButton label="New group" icon={<PixelIcon name="plus" />} disabled={!canCreateMobile} onClick={canCreateMobile ? openCreate : undefined} />
        ) : canCreate ? (
          <Button onClick={openCreate}>New group</Button>
        ) : null}
      </div>

      <AccessGroupsList
        groups={api.groups}
        modules={api.modules}
        actions={{
          permissions: (group) => setMatrixId(group.id),
          edit: (group) => setForm({ group }),
          setDefault: actions.setDefault,
          remove: actions.remove,
        }}
      />

      <AccessGroupFormDialog open={form !== null} group={form?.group ?? null} api={api} onClose={() => setForm(null)} />
      <PermissionMatrix
        group={matrixGroup}
        modules={api.modules}
        loading={api.modulesLoading}
        onSave={(ids) => api.savePermissions(matrixId ?? "", ids)}
        onClose={() => setMatrixId(null)}
      />
    </div>
  );
}
