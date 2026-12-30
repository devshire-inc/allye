import { useState } from "react";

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

import { useAuth } from "@/contexts/auth.context";

import type { DeleteAccount } from "./hooks/use-delete-account";

/**
 * The confirmation for account deletion (ALY-246.3, AC-08, AC-10): the typed account email is the confirm.
 * It cannot be dismissed while deleting; once deleted, every way out is the same Close that signs the user out.
 */
export function DeleteAccountDialog({ flow }: { flow: DeleteAccount }) {
  const { state, close } = flow;
  const modalRequired = state === "deleting" || state === "unconfirmed";
  return (
    <Dialog open={state !== "closed"} onOpenChange={(next) => !next && close()}>
      <DialogContent modalRequired={modalRequired}>
        {state === "deleted" ? (
          <DeletedBody flow={flow} />
        ) : state === "unconfirmed" ? (
          <UnconfirmedBody flow={flow} />
        ) : (
          <ConfirmForm flow={flow} />
        )}
        {flow.dialog}
      </DialogContent>
    </Dialog>
  );
}

function ConfirmForm({ flow }: { flow: DeleteAccount }) {
  const accountEmail = useAuth().user?.email ?? "";
  const [typed, setTyped] = useState("");
  const deleting = flow.state === "deleting";
  const matches = accountEmail !== "" && typed === accountEmail;

  return (
    <form
      className="flex flex-col gap-ay-14"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (matches) void flow.submit(typed);
      }}
    >
      <DialogHeader>
        <DialogTitle>Delete your account?</DialogTitle>
        <DialogDescription>
          This permanently deletes your account and its data. It cannot be undone.
        </DialogDescription>
      </DialogHeader>
      <span className="text-ay-md text-ay-t2">
        Account: <strong className="font-semibold text-ay-t">{accountEmail}</strong>
      </span>
      <Field
        label="Type your account email to confirm"
        hint={matches ? undefined : "The Delete account button stays disabled until the text matches your email exactly."}
      >
        <Input
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={typed}
          disabled={deleting}
          onChange={(event) => setTyped(event.target.value)}
        />
      </Field>
      {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={deleting} onClick={flow.close}>
          Cancel
        </Button>
        <Button type="submit" variant="danger" loading={deleting} disabled={!matches || deleting}>
          {deleting ? "Deleting..." : "Delete account"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function DeletedBody({ flow }: { flow: DeleteAccount }) {
  return (
    <div className="flex flex-col gap-ay-14">
      <DialogHeader>
        <DialogTitle>Your account was deleted</DialogTitle>
        <DialogDescription>
          {flow.pendingCleanup
            ? "Your data is gone. Removing your sign-in details is still finishing and will complete shortly."
            : "Your data is gone. Close this message to sign out."}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="primary" onClick={flow.close}>
          Close
        </Button>
      </DialogFooter>
    </div>
  );
}

function UnconfirmedBody({ flow }: { flow: DeleteAccount }) {
  return (
    <div className="flex flex-col gap-ay-14">
      <DialogHeader>
        <DialogTitle>We couldn't confirm the deletion — sign in again to check</DialogTitle>
        <DialogDescription>Sign in with your account. If it no longer exists, the deletion went through.</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="primary" onClick={flow.signInAgain}>
          Sign in again
        </Button>
      </DialogFooter>
    </div>
  );
}
