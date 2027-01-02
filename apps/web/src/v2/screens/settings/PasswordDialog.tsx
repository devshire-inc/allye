import { useState } from "react";

import { useDirtyWork } from "@v2/patterns/shared/dirty-work";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  notifyError,
  toast,
} from "@v2/ui";

import { passkeysStayText } from "@/lib/passkeys";
import type { TChangePasswordRequest } from "@/types/profile.types";

import { useMfaStatus } from "./hooks/use-security";

const MIN_LENGTH = 8;

interface PasswordDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChangePassword: (data: TChangePasswordRequest) => Promise<unknown>;
}

/** Change password (S13, SE5): the fields live in the content, which unmounts (clears them) on close. */
export function PasswordDialog({ open, onOpenChange, onChangePassword }: PasswordDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <PasswordForm onChangePassword={onChangePassword} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

type Errors = Partial<Record<"currentPassword" | "newPassword" | "confirmPassword", string>>;

function PasswordForm({ onChangePassword, onClose }: { onChangePassword: PasswordDialogProps["onChangePassword"]; onClose: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const { status } = useMfaStatus();
  const hasPasskeys = (status?.passkeys ?? 0) > 0;
  // Any typed password holds the stale-chunk reload back; the form unmounts (and unregisters) on close (ALY-292.2, AC-04).
  useDirtyWork(currentPassword !== "" || newPassword !== "" || confirmPassword !== "");

  const validate = () => {
    const next: Errors = {};
    if (!currentPassword) next.currentPassword = "Current password is required";
    if (!newPassword) next.newPassword = "New password is required";
    else if (newPassword.length < MIN_LENGTH) next.newPassword = "Password must be at least 8 characters";
    if (newPassword !== confirmPassword) next.confirmPassword = "Passwords do not match";
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const submit = async () => {
    if (!validate()) return;
    setBusy(true);
    try {
      await onChangePassword({ currentPassword, newPassword });
      toast.success("Password changed successfully");
      onClose();
    } catch (error) {
      // A 503 gets the generic text, but this one says the password did change (ALY-311): show the API's words.
      const answer = (error as { response?: { data?: { error?: { message?: { code?: unknown; message?: unknown } } } } })
        .response?.data?.error?.message;
      if (answer?.code === "SESSION_END_FAILED" && typeof answer.message === "string") toast.error(answer.message);
      else notifyError(error, { operation: "settings.profile.password" });
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-ay-14"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>Change Password</DialogTitle>
        <DialogDescription>Enter your current password and choose a new one.</DialogDescription>
      </DialogHeader>
      <Field label="Current Password" error={errors.currentPassword}>
        <Input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
      </Field>
      <Field label="New Password" error={errors.newPassword}>
        <Input type="password" autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
      </Field>
      <Field label="Confirm New Password" error={errors.confirmPassword}>
        <Input type="password" autoComplete="new-password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
      </Field>
      {hasPasskeys ? <p className="m-ay-0 text-ay-base text-ay-t2">{passkeysStayText()}</p> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? "Changing..." : "Change Password"}
        </Button>
      </DialogFooter>
    </form>
  );
}
