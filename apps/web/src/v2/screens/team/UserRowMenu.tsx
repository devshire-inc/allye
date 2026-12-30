import type { ReactNode } from "react";

import { PixelIcon } from "@v2/assets";
import { useCan } from "@v2/access";
import { RowMenu, toast, type RowMenuEntry } from "@v2/ui";

import type { TUser, UserStatus } from "@/types/team";

import { isInvitePending } from "./team-utils";

const ICON = 12;

export interface UserRowActions {
  edit: (user: TUser) => void;
  resend: (user: TUser) => void | Promise<void>;
  resetMfa: (user: TUser) => void | Promise<void>;
  changeStatus: (user: TUser, status: UserStatus) => void | Promise<void>;
  remove: (user: TUser) => void | Promise<void>;
}

interface UserRowMenuProps {
  user: TUser;
  actions: UserRowActions;
  children: ReactNode;
}

/**
 * Row menu of a user (T14-T18): the ⋯ menu and the right-click menu share one description. Every entry is
 * gated by its `team.*` row with the user's status; with neither update nor delete the row has no menu at all.
 */
export function UserRowMenu({ user, actions, children }: UserRowMenuProps) {
  const ctx = { userStatus: user.status };
  const canUpdate = useCan("team.update");
  const canDelete = useCan("team.delete");
  const canResend = useCan("team.users.resend-invite", ctx);
  // ALY-332 AC-23: the API refuses a two-step reset of a person who has not accepted the invite.
  const canResetMfa = useCan("team.reset-mfa") && !isInvitePending(user);
  const canDeactivate = useCan("team.users.deactivate", ctx);
  const canActivate = useCan("team.users.activate", ctx);

  if (!canUpdate && !canDelete) return <div className="min-w-0 flex-1">{children}</div>;

  const items: RowMenuEntry[] = [];
  if (canUpdate) items.push({ id: "edit", label: "Edit user", icon: <PixelIcon name="edit" size={ICON} />, onSelect: () => actions.edit(user) });
  if (canResend) items.push({ id: "resend", label: "Resend invite", icon: <PixelIcon name="mail" size={ICON} />, onSelect: () => void actions.resend(user) });
  if (canResetMfa) items.push({ id: "reset-mfa", label: "Reset MFA", icon: <PixelIcon name="shieldoff" size={ICON} />, onSelect: () => void actions.resetMfa(user) });
  if (canDeactivate) items.push({ id: "deactivate", label: "Deactivate", icon: <PixelIcon name="userminus" size={ICON} />, onSelect: () => void actions.changeStatus(user, "inactive") });
  if (canActivate) items.push({ id: "activate", label: "Activate", icon: <PixelIcon name="usercheck" size={ICON} />, onSelect: () => void actions.changeStatus(user, "active") });
  items.push({
    id: "copy-email",
    label: "Copy email",
    icon: <PixelIcon name="copy" size={ICON} />,
    onSelect: () => {
      void navigator.clipboard.writeText(user.email);
      toast.success("Email copied!");
    },
  });
  if (canDelete) {
    items.push({ type: "separator" });
    items.push({ id: "remove", label: "Remove user", danger: true, icon: <PixelIcon name="trash" size={ICON} />, onSelect: () => void actions.remove(user) });
  }

  return (
    <RowMenu items={items} label={`Actions for ${user.name}`} className="w-full">
      {children}
    </RowMenu>
  );
}
