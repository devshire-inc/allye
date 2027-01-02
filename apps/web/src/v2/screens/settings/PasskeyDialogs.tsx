import { useState, type FormEvent, type ReactNode } from "react";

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
  toUserError,
  type UserError,
} from "@v2/ui";

import { MAX_PASSKEY_NAME } from "./hooks/use-passkeys";

/** One call at a time; a failure stays in the dialog. Resolves true once the call worked. */
function useCall(operation: string, onBusyChange: (busy: boolean) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UserError | null>(null);
  const change = (next: boolean) => {
    setBusy(next);
    onBusyChange(next);
  };
  const run = async (call: () => Promise<void>): Promise<boolean> => {
    if (busy) return false;
    change(true);
    setError(null);
    try {
      await call();
      return true;
    } catch (cause) {
      setError(toUserError(cause, { operation }));
      return false;
    } finally {
      change(false);
    }
  };
  return { busy, error, run };
}

interface FrameProps {
  open: boolean;
  onClose: () => void;
  children: (onBusyChange: (busy: boolean) => void) => ReactNode;
}

/** Esc and a click outside close it, but not while a call or the device is on its way. */
function Frame({ open, onClose, children }: FrameProps) {
  const [locked, setLocked] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !locked && onClose()}>
      <DialogContent modalRequired={locked}>{children(setLocked)}</DialogContent>
    </Dialog>
  );
}

interface AddPasskeyDialogProps {
  open: boolean;
  onClose: () => void;
  /** Opens the registration, with the confirmation that it needs. */
  onStart: () => Promise<void>;
  /** Asks the device and stores the passkey. */
  onAdd: (name: string) => Promise<void>;
  onAdded: () => void;
}

/** Add a passkey: what it does, then its name, then the device. */
export function AddPasskeyDialog({ open, onClose, ...actions }: AddPasskeyDialogProps) {
  return (
    <Frame open={open} onClose={onClose}>
      {(onBusyChange) => <AddPasskey onClose={onClose} onBusyChange={onBusyChange} {...actions} />}
    </Frame>
  );
}

type AddPasskeyProps = Omit<AddPasskeyDialogProps, "open"> & { onBusyChange: (busy: boolean) => void };

function AddPasskey({ onClose, onStart, onAdd, onAdded, onBusyChange }: AddPasskeyProps) {
  const [started, setStarted] = useState(false);
  const { busy, error, run } = useCall("settings.passkeys.add", onBusyChange);
  const failure = error ? <ErrorState variant="inline" error={error} /> : null;

  if (started) {
    return (
      <NameForm
        title="Add a passkey"
        description="Give it a name that tells you where it is. Then your device asks for your fingerprint, face or PIN."
        submitLabel="Create passkey"
        busy={busy}
        failure={failure}
        onCancel={onClose}
        onSubmit={async (name) => {
          if (await run(() => onAdd(name))) onAdded();
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-ay-14">
      <DialogHeader>
        <DialogTitle>Add a passkey</DialogTitle>
        <DialogDescription>
          With a passkey you sign in and confirm actions with your fingerprint, face or device PIN, without a password or a code.
        </DialogDescription>
      </DialogHeader>
      <p className="m-ay-0 text-ay-base text-ay-t2">
        Your fingerprint and face data stay on your device and never reach Allye. Whoever can unlock the device can use the passkey, so add one
        only on a device that is yours.
      </p>
      {failure}
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          autoFocus
          loading={busy}
          onClick={async () => {
            if (await run(onStart)) setStarted(true);
          }}
        >
          Continue
        </Button>
      </DialogFooter>
    </div>
  );
}

interface RenamePasskeyDialogProps {
  /** The current name; null while the dialog is closed. */
  name: string | null;
  onClose: () => void;
  onRename: (name: string) => Promise<void>;
  onRenamed: () => void;
}

export function RenamePasskeyDialog({ name, onClose, ...actions }: RenamePasskeyDialogProps) {
  return (
    <Frame open={name !== null} onClose={onClose}>
      {(onBusyChange) => <RenamePasskey name={name ?? ""} onClose={onClose} onBusyChange={onBusyChange} {...actions} />}
    </Frame>
  );
}

type RenamePasskeyProps = Omit<RenamePasskeyDialogProps, "name"> & { name: string; onBusyChange: (busy: boolean) => void };

function RenamePasskey({ name, onClose, onRename, onRenamed, onBusyChange }: RenamePasskeyProps) {
  const { busy, error, run } = useCall("settings.passkeys.rename", onBusyChange);
  return (
    <NameForm
      title="Rename this passkey"
      description="The name is only for you, to tell your passkeys apart."
      submitLabel="Save"
      initial={name}
      busy={busy}
      failure={error ? <ErrorState variant="inline" error={error} /> : null}
      onCancel={onClose}
      onSubmit={async (next) => {
        if (await run(() => onRename(next))) onRenamed();
      }}
    />
  );
}

interface NameFormProps {
  title: string;
  description: string;
  submitLabel: string;
  initial?: string;
  busy: boolean;
  failure: ReactNode;
  onCancel: () => void;
  onSubmit: (name: string) => Promise<void>;
}

function NameForm({ title, description, submitLabel, initial = "", busy, failure, onCancel, onSubmit }: NameFormProps) {
  const [value, setValue] = useState(initial);
  const name = value.trim();
  const ready = name.length > 0 && name !== initial;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && !busy) void onSubmit(name);
  };
  return (
    <form className="flex flex-col gap-ay-14" noValidate onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <Field label="Name">
        <Input autoFocus autoComplete="off" maxLength={MAX_PASSKEY_NAME} placeholder="My phone" value={value} onChange={(event) => setValue(event.target.value)} />
      </Field>
      {failure}
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={busy} disabled={!ready}>
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}
