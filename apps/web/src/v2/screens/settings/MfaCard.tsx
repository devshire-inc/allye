import { useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Field,
  Input,
  Pill,
  toast,
  toUserError,
  type UserError,
} from "@v2/ui";

import { useAuth } from "@/contexts/auth.context";

import { useMfaDisable, useMfaStatus } from "./hooks/use-security";
import { ICON_INLINE } from "./icon-sizes";
import { MfaSetupDialog } from "./MfaSetupDialog";
import { PanelLabel, SectionSkeleton } from "./settings-ui";

const ICON_STATUS = 20 as const;

/** Two-Factor Authentication card (S18, S19, BR-05): status, enable and disable. */
export function MfaCard({ mobile }: { mobile: boolean }) {
  const { tenant, refreshUser } = useAuth();
  const { status, loading, reload } = useMfaStatus();
  const [enableOpen, setEnableOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);

  if (loading) return <SectionSkeleton />;

  const enrolled = Boolean(status?.enrolled);
  const required = Boolean(tenant?.mfaRequired);

  const refresh = async () => {
    await reload();
    try {
      await refreshUser();
    } catch {
      // the factor change succeeded; a failed profile refresh must not hide it
    }
  };

  return (
    <Card padding="24" gap="12">
      <PanelLabel>TWO-FACTOR AUTHENTICATION</PanelLabel>
      <p className="m-ay-0 text-ay-base text-ay-m">Add an extra layer of security to your account using an authenticator app.</p>
      <div className={mobile ? "flex flex-col gap-ay-12" : "flex items-center gap-ay-14"}>
        <span className={enrolled ? "text-ay-green" : "text-ay-m"}>
          <PixelIcon name={enrolled ? "shieldcheck" : "shield"} size={ICON_STATUS} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-ay-4">
          <div className="flex items-center gap-ay-8">
            <span className="text-ay-md font-semibold text-ay-t">Authenticator App (TOTP)</span>
            <Pill size="sm" tone={enrolled ? "green" : "neutral"}>
              {enrolled ? "Active" : "Not configured"}
            </Pill>
          </div>
          <span className="text-ay-sm text-ay-m">
            {enrolled ? "Your account is protected with two-factor authentication." : "Use Google Authenticator, Authy, or similar apps."}
          </span>
        </div>
        {enrolled ? (
          <Button
            variant="secondary"
            className={mobile ? "w-full" : undefined}
            disabled={required}
            disabledReason={required ? "Required by your organization" : undefined}
            leadingIcon={<PixelIcon name="shieldoff" size={ICON_INLINE} />}
            onClick={() => setDisableOpen(true)}
          >
            Disable
          </Button>
        ) : (
          <Button
            className={mobile ? "w-full" : undefined}
            leadingIcon={<PixelIcon name="shieldcheck" size={ICON_INLINE} />}
            onClick={() => setEnableOpen(true)}
          >
            Enable
          </Button>
        )}
      </div>
      {required ? (
        <p className="m-ay-0 flex items-center gap-ay-6 text-ay-sm text-ay-m">
          <PixelIcon name="shield" size={ICON_INLINE} />
          Two-factor authentication is required by your organization.
        </p>
      ) : null}

      <MfaSetupDialog
        open={enableOpen}
        onOpenChange={setEnableOpen}
        onEnabled={() => {
          toast.success("Two-factor authentication enabled!");
          setEnableOpen(false);
          void refresh();
        }}
      />
      <DisableDialog
        open={disableOpen}
        onOpenChange={setDisableOpen}
        onDisabled={() => {
          toast.success("Two-factor authentication disabled");
          setDisableOpen(false);
          void refresh();
        }}
      />
    </Card>
  );
}

interface DisableDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDisabled: () => void;
}

function DisableDialog({ open, onOpenChange, onDisabled }: DisableDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DisableForm onClose={() => onOpenChange(false)} onDisabled={onDisabled} />
      </DialogContent>
    </Dialog>
  );
}

/** The password is state of this form, which unmounts with the dialog; a failure keeps the dialog open (SE8). */
function DisableForm({ onClose, onDisabled }: { onClose: () => void; onDisabled: () => void }) {
  const disable = useMfaDisable();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UserError | null>(null);

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await disable(password);
      onDisabled();
    } catch (cause) {
      setError(toUserError(cause, { operation: "settings.mfa.disable" }));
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
        <DialogTitle>Disable Two-Factor Authentication?</DialogTitle>
        <DialogDescription>
          This will remove the extra security layer from your account. Enter your password to confirm.
        </DialogDescription>
      </DialogHeader>
      <Field label="Password">
        <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      {error ? <ErrorState variant="inline" error={error} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="danger" loading={busy} disabled={!password || busy}>
          {busy ? "Disabling..." : "Disable"}
        </Button>
      </DialogFooter>
    </form>
  );
}
