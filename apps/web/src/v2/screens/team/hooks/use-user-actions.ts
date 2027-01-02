import { notifyError, toast, useConfirm } from "@v2/ui";

import { usePasskeysEnabled } from "@/hooks/use-passkey-support";
import type { TUser, UserStatus } from "@/types/team";

import type { useTeamMembers } from "./use-team-members";

type Members = ReturnType<typeof useTeamMembers>;

/**
 * Row actions on a user with the v1 messages (pages/Team.tsx): confirms through `useConfirm`, success toasts
 * with the v1 text, failures through `notifyError` (the server's message). Needs a `<ConfirmProvider>`.
 */
export function useUserActions(members: Pick<Members, "setStatus" | "resendInvite" | "removeUser" | "resetMfa">) {
  const confirm = useConfirm();
  const hasPasskeys = usePasskeysEnabled();

  const changeStatus = async (user: TUser, status: UserStatus): Promise<void> => {
    try {
      await members.setStatus(user, status);
      toast.success(`User ${status === "active" ? "activated" : "deactivated"}`);
    } catch (error) {
      notifyError(error);
    }
  };

  const resend = async (user: TUser): Promise<void> => {
    const id = toast.loading("Sending invitation...");
    try {
      await members.resendInvite(user);
      toast.success(`Invitation resent to ${user.email}`, { id });
    } catch (error) {
      toast.dismiss(id);
      notifyError(error);
    }
  };

  const remove = async (user: TUser): Promise<void> => {
    const ok = await confirm({
      title: "Delete User?",
      description: `This will remove ${user.name} from the workspace.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await members.removeUser(user);
      toast.success("User removed successfully");
    } catch (error) {
      notifyError(error);
    }
  };

  const resetMfa = async (user: TUser): Promise<void> => {
    const ok = await confirm({
      title: `Reset MFA for ${user.name}?`,
      description: `This will remove two-factor authentication ${hasPasskeys ? "and every passkey of" : "for"} this user. They will need to set it up again on their next login if MFA is required.`,
      confirmLabel: "Reset MFA",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await members.resetMfa(user);
      toast.success(`MFA reset for ${user.name}`);
    } catch (error) {
      notifyError(error);
    }
  };

  return { changeStatus, resend, remove, resetMfa };
}
