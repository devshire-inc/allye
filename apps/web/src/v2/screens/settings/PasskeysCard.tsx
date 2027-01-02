import { format } from "date-fns";
import { useEffect, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { Button, Card, ErrorState, Pill, toast, toUserError, useConfirm, type UserError } from "@v2/ui";

import type { Passkey } from "@/lib/api/passkeys";
import { takeReauthReturn } from "@/lib/reauth-return";

import { MAX_PASSKEYS, usePasskeys } from "./hooks/use-passkeys";
import { ICON_INLINE } from "./icon-sizes";
import { AddPasskeyDialog, RenamePasskeyDialog } from "./PasskeyDialogs";
import { PanelLabel, SectionSkeleton } from "./settings-ui";

const day = (value: string) => <time dateTime={value}>{format(new Date(value), "MMM d, yyyy")}</time>;

interface PasskeysCardProps {
  mobile: boolean;
  /** Called after a passkey was added or removed. */
  onChanged: () => void;
}

/** The passkeys of the person: list, add, rename and remove. Nothing where the server has none, and nothing in the desktop app. */
export function PasskeysCard({ mobile, onChanged }: PasskeysCardProps) {
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<Passkey | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; error: UserError | null } | null>(null);
  const passkeys = usePasskeys(adding ? "passkey-add" : "passkey");
  const confirm = useConfirm();

  // Back from a provider sign-in: the explanation opens again. After any other action the person presses again.
  useEffect(() => {
    if (takeReauthReturn({ tab: "security", action: "passkey-add" })) setAdding(true);
    else takeReauthReturn({ tab: "security", action: "passkey" });
  }, []);

  if (!passkeys.available) return null;

  const remove = async ({ id, name }: Passkey) => {
    const agreed = await confirm({
      title: "Remove this passkey?",
      description: `"${name}" stops working at once for sign-in and confirmation. Devices that are signed in now stay signed in: to end those sign-ins too, use "Sign out everywhere".`,
      confirmLabel: "Remove passkey",
      tone: "danger",
    });
    if (!agreed) return;
    setRemoving(id);
    setFailed(null);
    try {
      await passkeys.remove(id);
      toast.success("Passkey removed");
      onChanged();
    } catch (cause) {
      setFailed({ id, error: toUserError(cause, { operation: "settings.passkeys.remove" }) });
    } finally {
      setRemoving(null);
    }
  };

  // The passkey of a failed removal may have left the list; the reason still shows.
  const failedGone = failed?.error && !passkeys.passkeys.some(({ id }) => id === failed.id) ? failed.error : null;
  const full = passkeys.passkeys.length >= MAX_PASSKEYS;
  let list;
  if (passkeys.isLoading) {
    list = <SectionSkeleton />;
  } else if (passkeys.error) {
    list = <ErrorState variant="inline" error={toUserError(passkeys.error, { operation: "settings.passkeys.list" })} onRetry={passkeys.refetch} />;
  } else if (passkeys.passkeys.length === 0) {
    list = <p className="m-ay-0 text-ay-md text-ay-m">No passkeys yet.</p>;
  } else {
    list = (
      <ul aria-label="Your passkeys" className="m-ay-0 flex list-none flex-col gap-ay-12 p-ay-0">
        {passkeys.passkeys.map((passkey) => (
          <li key={passkey.id} data-testid={`passkey-${passkey.id}`} className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-b px-ay-14 py-ay-12">
            <div className={mobile ? "flex flex-col gap-ay-12" : "flex items-center gap-ay-14"}>
              <div className="flex min-w-0 flex-1 flex-col gap-ay-4">
                <div className="flex min-w-0 flex-wrap items-center gap-ay-8">
                  <span className="min-w-0 break-words text-ay-md font-semibold text-ay-t">{passkey.name}</span>
                  {passkey.synced ? <Pill size="sm">Synced</Pill> : null}
                </div>
                <span className="text-ay-sm text-ay-m">
                  Added {day(passkey.createdAt)} · {passkey.lastUsedAt ? <>Last used {day(passkey.lastUsedAt)}</> : "Never used"}
                </span>
              </div>
              <div className="flex flex-wrap gap-ay-8">
                <Button size="sm" variant="secondary" aria-label={`Rename ${passkey.name}`} onClick={() => setRenaming(passkey)}>
                  Rename
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Remove ${passkey.name}`}
                  loading={removing === passkey.id}
                  leadingIcon={<PixelIcon name="trash" size={ICON_INLINE} />}
                  onClick={() => void remove(passkey)}
                >
                  Remove
                </Button>
              </div>
            </div>
            {failed?.id === passkey.id && failed.error ? <ErrorState variant="inline" error={failed.error} /> : null}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <Card padding="24" gap="12" aria-label="Passkeys">
      <PanelLabel>PASSKEYS</PanelLabel>
      <p className="m-ay-0 text-ay-base text-ay-m">
        Sign in and confirm actions with your fingerprint, face or device PIN. Your fingerprint and face data stay on your device and never reach Allye.
      </p>
      {list}
      {failedGone ? <ErrorState variant="inline" error={failedGone} /> : null}
      {passkeys.canAdd ? (
        <Button
          className={mobile ? "w-full" : "self-start"}
          disabled={full}
          disabledReason={full ? `You can have up to ${MAX_PASSKEYS} passkeys. Remove one first.` : undefined}
          leadingIcon={<PixelIcon name="key" size={ICON_INLINE} />}
          onClick={() => setAdding(true)}
        >
          Add a passkey
        </Button>
      ) : (
        <p className="m-ay-0 text-ay-sm text-ay-m">This browser cannot use passkeys. Add one in another browser or on another device.</p>
      )}

      <AddPasskeyDialog
        open={adding}
        onClose={() => setAdding(false)}
        onStart={passkeys.open}
        onAdd={passkeys.add}
        onAdded={() => {
          toast.success("Passkey added");
          setAdding(false);
          onChanged();
        }}
      />
      <RenamePasskeyDialog
        name={renaming?.name ?? null}
        onClose={() => setRenaming(null)}
        onRename={(name) => (renaming ? passkeys.rename(renaming.id, name) : Promise.resolve())}
        onRenamed={() => {
          toast.success("Passkey renamed");
          setRenaming(null);
        }}
      />
      {passkeys.dialog}
    </Card>
  );
}
