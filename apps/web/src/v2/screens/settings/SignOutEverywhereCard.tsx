import { useCallback, useEffect, useRef } from "react";

import { Button, Card, ErrorState, useConfirm } from "@v2/ui";

import { passkeysStayText } from "@/lib/passkeys";
import { takeReauthReturn } from "@/lib/reauth-return";

import { useSignOutEverywhere } from "./hooks/use-security";
import { PanelLabel } from "./settings-ui";

interface SignOutEverywhereCardProps {
  mobile: boolean;
  /** Then the question reminds of them, because they stay. Null while it is not known yet. */
  hasPasskeys?: boolean | null;
}

/** Ends every sign-in of the account at once, this one included. */
export function SignOutEverywhereCard({ mobile, hasPasskeys = false }: SignOutEverywhereCardProps) {
  const { pending, error, signInAgain, run, dialog } = useSignOutEverywhere();
  const confirm = useConfirm();
  const latest = useRef(run);
  latest.current = run;

  const reminder = hasPasskeys ? ` ${passkeysStayText()}` : "";
  const ask = useCallback(async () => {
    const agreed = await confirm({
      title: "Sign out everywhere?",
      description: `This ends every sign-in on every device, every personal token and every AI-tool connection of your account. This device is signed out too.${reminder}`,
      confirmLabel: "Sign out everywhere",
      tone: "danger",
    });
    if (agreed) await latest.current();
  }, [confirm, reminder]);

  // Back from a provider sign-in: the question is asked again and nothing is repeated without an answer.
  const known = hasPasskeys !== null;
  useEffect(() => {
    if (known && takeReauthReturn({ tab: "security", action: "end-all" })) void ask();
  }, [ask, known]);

  return (
    <Card padding="24" gap="12" aria-label="Sign out everywhere">
      <PanelLabel>SIGN-INS</PanelLabel>
      <div className={mobile ? "flex flex-col gap-ay-12" : "flex items-center gap-ay-14"}>
        <p className="m-ay-0 min-w-ay-0 flex-1 text-ay-base text-ay-m">
          End every sign-in, personal token and AI-tool connection of your account, this one included.
        </p>
        <Button variant="secondary" className={mobile ? "w-full" : undefined} loading={pending} onClick={signInAgain ?? (() => void ask())}>
          {signInAgain ? "Sign in again" : "Sign out everywhere"}
        </Button>
      </div>
      {error ? <ErrorState variant="inline" error={error} /> : null}
      {dialog}
    </Card>
  );
}
