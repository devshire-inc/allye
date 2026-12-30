import type { ReactNode } from "react";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Card, EmptyState, Pill, RowMenu, type RowMenuEntry } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import type { TModule } from "@/hooks/use-modules";
import type { TAccessGroup } from "@/types/team";

import { pluralize } from "./hooks/use-teams-tab";
import { grantedByModule, grantedTotal } from "./teams-utils";

const ICON = 12;
const EMPTY_ICON = 40;
const TILE_ICON = 16;
const MAX_CHIPS = 5;

export interface GroupActions {
  /** Opens the permission matrix. */
  permissions: (group: TAccessGroup) => void;
  /** Opens the name / description / default form. */
  edit: (group: TAccessGroup) => void;
  setDefault: (group: TAccessGroup) => void | Promise<void>;
  remove: (group: TAccessGroup) => void | Promise<void>;
}

function GroupMenu({ group, actions, children }: { group: TAccessGroup; actions: GroupActions; children: ReactNode }) {
  const ctx = { groupIsDefault: group.is_default };
  const canUpdate = useCan("team.update");
  const canSetDefault = useCan("team.groups.set-default", ctx);
  const canDelete = useCan("team.delete");
  // The item exists with delete permission; it renders disabled for the default group.
  const deleteEnabled = useCan("team.groups.delete-enabled", ctx);
  if (!canUpdate && !canDelete) return <>{children}</>;

  const items: RowMenuEntry[] = [];
  if (canUpdate) {
    items.push({ id: "permissions", label: "Edit permissions", icon: <PixelIcon name="shield" size={ICON} />, onSelect: () => actions.permissions(group) });
    items.push({ id: "edit", label: "Edit group", icon: <PixelIcon name="edit" size={ICON} />, onSelect: () => actions.edit(group) });
  }
  if (canSetDefault) {
    items.push({ id: "default", label: "Set as default", icon: <PixelIcon name="check" size={ICON} />, onSelect: () => void actions.setDefault(group) });
  }
  if (canDelete) {
    if (items.length > 0) items.push({ type: "separator" });
    items.push({
      id: "delete",
      label: "Delete group",
      danger: true,
      icon: <PixelIcon name="trash" size={ICON} />,
      disabled: !deleteEnabled,
      disabledReason: deleteEnabled ? undefined : "The default group cannot be deleted",
      onSelect: () => void actions.remove(group),
    });
  }
  return (
    <RowMenu items={items} label={`Actions for ${group.name}`} className="w-full items-center gap-ay-8">
      {children}
    </RowMenu>
  );
}

function GroupCard({ group, modules, actions }: { group: TAccessGroup; modules: TModule[]; actions: GroupActions }) {
  const canUpdate = useCan("team.update");
  const chips = grantedByModule(group, modules);
  const granted = grantedTotal(group);
  const total = group.group_permissions.length;
  const percent = total === 0 ? 0 : Math.round((granted / total) * 100);

  const summary = (
    <>
      <span className="flex w-full justify-between font-mono text-ay-xs text-ay-m">
        <span>PERMISSIONS</span>
        <span className="text-ay-t2">
          {granted}/{total}
        </span>
      </span>
      <span className="block h-ay-4 w-full rounded-ay-4 bg-ay-bg">
        <span className="block h-full rounded-ay-4 bg-ay-a" style={{ width: `${percent}%` }} />
      </span>
      <span className="flex flex-wrap gap-ay-6">
        {chips.slice(0, MAX_CHIPS).map((chip) => (
          <span key={chip.module} className="rounded-ay-pill border border-ay-b bg-ay-r px-ay-8 py-ay-2 text-ay-sm text-ay-t2">
            {chip.module} · {chip.count}
          </span>
        ))}
        {chips.length > MAX_CHIPS ? (
          <span className="rounded-ay-pill border border-ay-b bg-ay-r px-ay-8 py-ay-2 text-ay-sm text-ay-t2">+{chips.length - MAX_CHIPS}</span>
        ) : null}
        {chips.length === 0 ? <span className="text-ay-sm italic text-ay-m">No permissions</span> : null}
      </span>
    </>
  );

  return (
    <Card padding="16" gap="12" className="animate-ay-rise motion-reduce:animate-none">
      <GroupMenu group={group} actions={actions}>
        <div className="flex min-w-0 items-center gap-ay-10">
          <span className="flex size-ay-32 shrink-0 items-center justify-center rounded-ay-12 bg-ay-as text-ay-a">
            <PixelIcon name="shield" size={TILE_ICON} />
          </span>
          <span className="min-w-0 truncate text-ay-xl font-bold text-ay-t">{group.name}</span>
          {group.is_default ? <Pill size="sm">Default</Pill> : null}
        </div>
      </GroupMenu>
      {group.description ? <p className="m-ay-0 line-clamp-2 text-ay-md text-ay-t2">{group.description}</p> : null}
      <span className="flex items-center gap-ay-8 text-ay-sm text-ay-m">
        <PixelIcon name="mywork" size={ICON} />
        {pluralize(group.usersCount || 0, "user")}
      </span>
      {canUpdate ? (
        <button
          type="button"
          aria-label={`Permissions of ${group.name}`}
          onClick={() => actions.permissions(group)}
          className="flex flex-col gap-ay-8 border-0 border-t border-solid border-ay-b bg-transparent pt-ay-12 text-left"
        >
          {summary}
        </button>
      ) : (
        <div className="flex flex-col gap-ay-8 border-t border-ay-b pt-ay-12">{summary}</div>
      )}
    </Card>
  );
}

export interface AccessGroupsListProps {
  groups: TAccessGroup[];
  modules: TModule[];
  actions: GroupActions;
}

/** Access group cards (prototype Team: two-column grid, permission bar and module chips). */
export function AccessGroupsList({ groups, modules, actions }: AccessGroupsListProps) {
  const mobile = useIsMobile();
  if (groups.length === 0) {
    return (
      <EmptyState
        icon={<PixelIcon name="shield" size={EMPTY_ICON} />}
        title="No access groups yet"
        description="Create your first access group to manage permissions"
      />
    );
  }
  return (
    <div role="list" aria-label="Access groups" className={`grid gap-ay-14 ${mobile ? "grid-cols-1" : "grid-cols-2"}`}>
      {groups.map((group) => (
        <div role="listitem" key={group.id}>
          <GroupCard group={group} modules={modules} actions={actions} />
        </div>
      ))}
    </div>
  );
}
