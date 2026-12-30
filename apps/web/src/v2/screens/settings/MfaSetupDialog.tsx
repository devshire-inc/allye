import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState } from "react";

import { PixelIcon } from "@v2/assets";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Field,
  Input,
} from "@v2/ui";

import { useMfaEnrollment } from "./hooks/use-security";
import { ICON_INLINE } from "./icon-sizes";

const QR_SIZE = 160 as const;
const CODE_LENGTH = 6;

const DESCRIPTION = {
  password: "Confirm your password to continue.",
  scan: "Scan the QR code with your authenticator app.",
  verify: "Enter the 6-digit code from your app.",
} as const;

interface MfaSetupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called once the code is verified (the card toasts, reloads the status and closes). */
  onEnabled: () => void;
}

/**
 * Enable two-factor authentication (S18, AC-08, AC-10, BR-06). The password, the TOTP secret and the QR URI live
 * only in `SetupFlow`, which mounts with the dialog content and drops them on close. The dialog is locked
 * (Esc and outside click ignored) while a request is pending and while the secret is shown; Cancel closes it.
 */
export function MfaSetupDialog({ open, onOpenChange, onEnabled }: MfaSetupDialogProps) {
  const [locked, setLocked] = useState(false);
  const close = () => {
    setLocked(false);
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : !locked && close())}>
      <DialogContent size="md" modalRequired={locked}>
        <SetupFlow onClose={close} onEnabled={onEnabled} onLockedChange={setLocked} />
      </DialogContent>
    </Dialog>
  );
}

function SetupFlow({
  onClose,
  onEnabled,
  onLockedChange,
}: {
  onClose: () => void;
  onEnabled: () => void;
  onLockedChange: (locked: boolean) => void;
}) {
  const flow = useMfaEnrollment({ onEnabled });
  const [password, setPassword] = useState("");
  const { step, pending } = flow;
  const cancel = () => {
    flow.cleanup();
    onClose();
  };

  const locked = pending || step !== "password";
  useEffect(() => {
    onLockedChange(locked);
  }, [locked, onLockedChange]);

  const start = async () => {
    if (await flow.start(password)) setPassword("");
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Enable Two-Factor Authentication</DialogTitle>
        <DialogDescription>{DESCRIPTION[step]}</DialogDescription>
      </DialogHeader>

      {step === "password" ? (
        <form
          className="flex flex-col gap-ay-14"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <Field label="Password">
            <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={pending} onClick={cancel}>
              Cancel
            </Button>
            <Button type="submit" loading={pending} disabled={!password || pending}>
              {pending ? "Verifying..." : "Continue"}
            </Button>
          </DialogFooter>
        </form>
      ) : null}

      {step === "scan" ? (
        <>
          <div className="flex flex-col items-center gap-ay-14">
            {flow.qrUri ? (
              <span role="img" aria-label="QR code" className="rounded-ay-8 bg-ay-t p-ay-8 text-ay-bg">
                <QRCodeSVG value={flow.qrUri} size={QR_SIZE} bgColor="transparent" fgColor="currentColor" />
              </span>
            ) : null}
            <div className="flex w-full min-w-0 flex-col gap-ay-6 text-ay-sm text-ay-m">
              <span>Manual entry code:</span>
              <code
                data-testid="mfa-secret"
                className="select-all break-all rounded-ay-8 border border-ay-b bg-ay-bg px-ay-8 py-ay-6 font-mono text-ay-md text-ay-t"
              >
                {flow.secret}
              </code>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={cancel}>
              Cancel
            </Button>
            <Button type="button" onClick={flow.showVerify}>
              I&apos;ve scanned the QR code
            </Button>
          </DialogFooter>
        </>
      ) : null}

      {step === "verify" ? (
        <form
          className="flex flex-col gap-ay-14"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void flow.verify();
          }}
        >
          <Field label="6-digit code">
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              disabled={pending}
              value={flow.code}
              onChange={(event) => {
                const next = event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH);
                flow.setCode(next);
                if (next.length === CODE_LENGTH && flow.code.length < CODE_LENGTH) void flow.verify(next);
              }}
            />
          </Field>
          {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={flow.backToScan}>
              <PixelIcon name="arrowleft" size={ICON_INLINE} />
              Back to QR code
            </Button>
            <Button type="button" variant="secondary" disabled={pending} onClick={cancel}>
              Cancel
            </Button>
            <Button type="submit" loading={pending} disabled={flow.code.length !== CODE_LENGTH || pending}>
              {pending ? "Verifying..." : "Verify & Enable"}
            </Button>
          </DialogFooter>
        </form>
      ) : null}
    </>
  );
}
