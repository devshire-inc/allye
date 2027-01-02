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

import { PASSKEY_ELSEWHERE_TEXT, passkeysStayText } from "@/lib/passkeys";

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
  /** Called once the code is verified (the card toasts, reloads the status and, without passkeys, closes). */
  onEnabled: () => void;
  /** The account has passkeys: the dialog ends with their reminder, because a passkey signs in without the code. */
  hasPasskeys: boolean;
  /** One of them can confirm in this browser. */
  offerPasskey: boolean;
  /** A passkey is the only proof that the person must give: a password starts nothing. */
  passkeyOnly: boolean;
}

/**
 * Enable two-factor authentication (S18, AC-08, AC-10, BR-06). The password, the TOTP secret and the QR URI live
 * only in `SetupFlow`, which mounts with the dialog content and drops them on close. The dialog is locked
 * (Esc and outside click ignored) while a request is pending and while the secret is shown; Cancel closes it.
 */
export function MfaSetupDialog({ open, onOpenChange, ...flow }: MfaSetupDialogProps) {
  const [locked, setLocked] = useState(false);
  const close = () => {
    setLocked(false);
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : !locked && close())}>
      <DialogContent size="md" modalRequired={locked}>
        <SetupFlow onClose={close} onLockedChange={setLocked} {...flow} />
      </DialogContent>
    </Dialog>
  );
}

function SetupFlow({
  onClose,
  onEnabled,
  onLockedChange,
  hasPasskeys,
  offerPasskey,
  passkeyOnly,
}: Omit<MfaSetupDialogProps, "open" | "onOpenChange"> & {
  onClose: () => void;
  onLockedChange: (locked: boolean) => void;
}) {
  const [reminding, setReminding] = useState(false);
  const flow = useMfaEnrollment({
    onEnabled: () => {
      setReminding(hasPasskeys);
      onEnabled();
    },
  });
  const [password, setPassword] = useState("");
  const { step, pending } = flow;
  const cancel = () => {
    flow.cleanup();
    onClose();
  };

  const locked = !reminding && (pending || step !== "password");
  useEffect(() => {
    onLockedChange(locked);
  }, [locked, onLockedChange]);

  const start = async () => {
    if (await flow.start(password)) setPassword("");
  };

  if (reminding) {
    return (
      <div className="flex flex-col gap-ay-14">
        <DialogHeader>
          <DialogTitle>Two-Factor Authentication is on</DialogTitle>
          <DialogDescription>A passkey signs in without the code of this app. {passkeysStayText()}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" autoFocus onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </div>
    );
  }

  if (passkeyOnly && !offerPasskey) {
    return (
      <div className="flex flex-col gap-ay-14">
        <DialogHeader>
          <DialogTitle>Enable Two-Factor Authentication</DialogTitle>
          <DialogDescription>{PASSKEY_ELSEWHERE_TEXT}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="secondary" autoFocus onClick={cancel}>
            Close
          </Button>
        </DialogFooter>
      </div>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Enable Two-Factor Authentication</DialogTitle>
        <DialogDescription>{step === "password" && passkeyOnly ? "Use your passkey to continue." : DESCRIPTION[step]}</DialogDescription>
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
          {passkeyOnly ? null : (
            <Field label="Password">
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          )}
          {offerPasskey ? (
            <Button
              type="button"
              variant={passkeyOnly ? "primary" : "secondary"}
              autoFocus={passkeyOnly}
              disabled={pending && !flow.passkeyPending}
              loading={flow.passkeyPending}
              onClick={() => void flow.startWithPasskey()}
            >
              Use your passkey
            </Button>
          ) : null}
          {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={pending} onClick={cancel}>
              Cancel
            </Button>
            {passkeyOnly ? null : (
              <Button type="submit" loading={pending && !flow.passkeyPending} disabled={!password || pending}>
                {pending && !flow.passkeyPending ? "Verifying..." : "Continue"}
              </Button>
            )}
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
