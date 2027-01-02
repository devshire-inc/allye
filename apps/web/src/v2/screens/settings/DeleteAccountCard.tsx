import { useEffect } from "react";

import { Button, Card } from "@v2/ui";

import { DeleteAccountDialog } from "./DeleteAccountDialog";
import { useDeleteAccount } from "./hooks/use-delete-account";
import { takeReauthReturn } from "@/lib/reauth-return";

/** Security danger card (ALY-246.3, AC-07): what deleting removes, that it cannot be undone, and the entry to the dialog. */
export function DeleteAccountCard() {
  const flow = useDeleteAccount();
  const { open } = flow;
  // Back from a provider sign-in (ALY-250.2, D-103): the stored intent is read once (a stale one is dropped) and the
  // confirmation reopens with an empty email; nothing is replayed.
  useEffect(() => {
    if (takeReauthReturn({ tab: "security", action: "delete" })) open();
  }, [open]);
  return (
    <Card padding="24" gap="12" className="border-ay-red" aria-label="Delete account" data-testid="delete-account-card">
      <div className="flex flex-wrap items-center gap-ay-16">
        <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
          <span className="font-mono text-ay-sm text-ay-red">{"// DANGER ZONE"}</span>
          <span className="font-semibold text-ay-t">Delete account</span>
          <span className="text-ay-md text-ay-t2">
            Permanently deletes your account, your profile, your personal data and your workspace. This cannot be undone.
          </span>
        </div>
        <Button variant="secondary" className="border-ay-red text-ay-red" onClick={flow.open}>
          Delete account
        </Button>
      </div>
      <DeleteAccountDialog flow={flow} />
    </Card>
  );
}
