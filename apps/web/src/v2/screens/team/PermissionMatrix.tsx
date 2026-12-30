import { useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  Checkbox,
  notifyError,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Skeleton,
  toast,
} from "@v2/ui";

import type { TModule } from "@/hooks/use-modules";
import { PERMISSION_ACTIONS, type PermissionAction, type TAccessGroup } from "@/types/team";

const ICON = 12;

type Status = "all" | "some" | "none";

const idOf = (module: string, action: string) => `${module}:${action}`;
const allowed = (mod: TModule, action: string) => !mod.allowed_actions || mod.allowed_actions.includes(action);
const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((id) => b.has(id));

function StatusMark({ status }: { status: Status }) {
  const name = status === "all" ? "check" : status === "some" ? "minus" : "square";
  return (
    <span className={status === "none" ? "text-ay-m" : "text-ay-a"}>
      <PixelIcon name={name} size={ICON} />
    </span>
  );
}

export interface PermissionMatrixProps {
  /** The group being edited; null keeps the sheet closed. */
  group: TAccessGroup | null;
  modules: TModule[];
  loading: boolean;
  /** Saves the granted `module:action` ids; reject to keep the matrix open (the message shows as a toast). */
  onSave: (permissionIds: string[]) => Promise<unknown>;
  onClose: () => void;
}

interface MatrixBodyProps extends Omit<PermissionMatrixProps, "group"> {
  group: TAccessGroup;
}

function MatrixBody({ group, modules, loading, onSave, onClose }: MatrixBodyProps) {
  // The stored grants; modules added after the group was created are simply ungranted (T31).
  const stored = useMemo(
    () => new Set(group.group_permissions.filter((p) => p.is_granted).map((p) => idOf(p.module, p.action))),
    [group],
  );
  const [granted, setGranted] = useState<Set<string>>(() => new Set(stored));
  const [saving, setSaving] = useState(false);
  const hasChanges = !sameSet(granted, stored);

  const cells = useMemo(
    () => modules.flatMap((mod) => PERMISSION_ACTIONS.filter((a) => allowed(mod, a.key)).map((a) => idOf(mod.id, a.key))),
    [modules],
  );
  const total = cells.length;
  const grantedCount = cells.filter((id) => granted.has(id)).length;

  // v1 Clear All also revoked grants of modules no longer listed; the payload and the counter must agree.
  const clearAll = () =>
    setGranted((prev) => {
      const listed = new Set(modules.map((m) => m.id));
      const cellSet = new Set(cells);
      return new Set([...prev].filter((id) => listed.has(id.slice(0, id.indexOf(":"))) && !cellSet.has(id)));
    });
  const update = (ids: string[], on: boolean) =>
    setGranted((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const statusOf = (ids: string[]): Status => {
    const n = ids.filter((id) => granted.has(id)).length;
    return n === 0 ? "none" : n === ids.length ? "all" : "some";
  };
  const rowIds = (mod: TModule) => PERMISSION_ACTIONS.filter((a) => allowed(mod, a.key)).map((a) => idOf(mod.id, a.key));
  const colIds = (action: PermissionAction) => modules.filter((m) => allowed(m, action)).map((m) => idOf(m.id, action));
  const toggleGroup = (ids: string[]) => update(ids, statusOf(ids) !== "all");

  const save = async () => {
    setSaving(true);
    try {
      await onSave([...granted]);
      toast.success("Permissions saved");
      onClose();
    } catch (error) {
      notifyError(error);
    } finally {
      setSaving(false);
    }
  };

  const gridCols = "grid grid-cols-12";
  const first = "col-span-5";

  return (
    <>
      <SheetHeader>
        <SheetTitle>Permission Matrix</SheetTitle>
        <SheetDescription>Configure permissions for {group.name}</SheetDescription>
      </SheetHeader>
      <div className="flex items-center gap-ay-8">
        <span className="flex-1 font-mono text-ay-xs text-ay-m">
          {grantedCount}/{total} permissions
        </span>
        <Button size="sm" variant="secondary" onClick={() => update(cells, true)}>
          Select All
        </Button>
        <Button size="sm" variant="secondary" onClick={clearAll}>
          Clear All
        </Button>
      </div>
      {loading ? (
        <div role="status" aria-label="Loading modules" className="flex flex-col gap-ay-8">
          <Skeleton className="h-ay-32 w-full rounded-ay-12" />
          <Skeleton className="h-ay-32 w-full rounded-ay-12" />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-ay-12 border border-ay-b bg-ay-p">
          <div role="table" aria-label="Permissions" className="min-w-max">
            <div role="row" className={`${gridCols} items-center gap-ay-4 border-b border-ay-b px-ay-10 py-ay-8 font-mono text-ay-2xs text-ay-m`}>
              <span role="columnheader" className={first}>module</span>
              {PERMISSION_ACTIONS.map((action) => (
                <span role="columnheader" key={action.key} className="flex justify-center">
                  <button
                    type="button"
                    aria-label={`Toggle all ${action.label}`}
                    onClick={() => toggleGroup(colIds(action.key))}
                    className="flex flex-col items-center gap-ay-2 rounded-ay-4 px-ay-4 py-ay-2 hover:text-ay-t"
                  >
                    <span>{action.label}</span>
                    <StatusMark status={statusOf(colIds(action.key))} />
                  </button>
                </span>
              ))}
            </div>
            {modules.map((mod) => (
              <div role="row" key={mod.id} className={`${gridCols} items-center gap-ay-4 border-b border-ay-b px-ay-10 py-ay-6 last:border-b-0`}>
                <span role="rowheader" className={first}>
                  <button
                    type="button"
                    aria-label={`Toggle all ${mod.name}`}
                    onClick={() => toggleGroup(rowIds(mod))}
                    className="flex items-center gap-ay-6 rounded-ay-4 text-left text-ay-md text-ay-t"
                  >
                    <StatusMark status={statusOf(rowIds(mod))} />
                    {mod.name}
                  </button>
                </span>
                {PERMISSION_ACTIONS.map((action) => (
                  <span role="cell" key={action.key} className="flex justify-center">
                    {allowed(mod, action.key) ? (
                      <Checkbox
                        aria-label={`${mod.name} ${action.label}`}
                        checked={granted.has(idOf(mod.id, action.key))}
                        onCheckedChange={(checked) => update([idOf(mod.id, action.key)], checked === true)}
                      />
                    ) : (
                      <span aria-label="Not applicable" className="text-ay-m">
                        —
                      </span>
                    )}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="m-ay-0 flex flex-wrap gap-x-ay-14 gap-y-ay-6 text-ay-xs text-ay-m">
        <span>View · read</span>
        <span>Create · add</span>
        <span>Edit · modify</span>
        <span>Delete · remove</span>
        <span>Export · download</span>
        <span>Import · upload</span>
        <span title="Without manage, create, edit and delete are restricted to your own team. View is always cross-team.">Manage · cross-team</span>
        <span>— not applicable</span>
      </p>
      <SheetFooter>
        <Button variant="secondary" onClick={() => setGranted(new Set(stored))} disabled={!hasChanges || saving}>
          <PixelIcon name="refresh" size={ICON} />
          Reset
        </Button>
        <Button variant="secondary" onClick={onClose} disabled={saving}>
          Cancel
        </Button>
        <Button onClick={() => void save()} disabled={!hasChanges} loading={saving}>
          Save Permissions
        </Button>
      </SheetFooter>
    </>
  );
}

/**
 * Permission matrix of an access group (T31, T32, T35, TE9; D-06). Cells per module and action, row and column
 * toggles, Select / Clear All, and Save / Reset disabled until the grants differ from the stored ones. Presentational:
 * `onSave` receives the granted `module:action` ids. A right drawer on desktop, a bottom sheet on phone and tablet.
 */
export function PermissionMatrix({ group, ...rest }: PermissionMatrixProps) {
  return (
    <Sheet open={group !== null} onOpenChange={(open) => !open && rest.onClose()}>
      <SheetContent padded>{group ? <MatrixBody key={group.id} group={group} {...rest} /> : null}</SheetContent>
    </Sheet>
  );
}
