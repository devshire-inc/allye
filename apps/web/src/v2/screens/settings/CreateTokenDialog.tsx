import { addDays, endOfDay, format } from "date-fns";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { useDirtyWork } from "@v2/patterns/shared/dirty-work";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  IconButton,
  ErrorState,
  Input,
  notifyError,
  toast,
  toUserError,
  useConfirm,
  type UserError,
} from "@v2/ui";

import { PAT_RESOURCES, togglePatScope } from "@/types/pat.types";

import { useCreateToken } from "./hooks/use-tokens";
import { ICON_NOTE } from "./icon-sizes";

const DEFAULT_DAYS = 90;
// The API rejects an expiry more than 365 days ahead; the chosen day is sent as its end, so the last
// selectable day is 364 days ahead and the sent value always stays under the limit.
const LAST_DAY_OFFSET = 364;
const DATE_FORMAT = "yyyy-MM-dd";
const DISCARD = { title: "Discard changes?", confirmLabel: "Discard", cancelLabel: "Keep editing" } as const;

interface CreateTokenDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Create dialog and one-time reveal (S5 to S7, S10, AC-06, AC-10, BR-06). The form and the reveal live in
 * `CreateTokenForm`, which mounts with the dialog content: the token is state of that component only and is
 * dropped when the dialog closes. It never goes to a toast, a confirm, the console, a query key or storage.
 */
export function CreateTokenDialog({ open, onOpenChange }: CreateTokenDialogProps) {
  // Locked while the request is pending and while the token is revealed: Esc and outside click do nothing,
  // the only exit of the reveal is its explicit button (the secret must not be lost unseen).
  const [locked, setLocked] = useState(false);
  const close = () => {
    setLocked(false);
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : !locked && close())}>
      <DialogContent size="lg" modalRequired={locked}>
        <CreateTokenForm onClose={close} onLockedChange={setLocked} />
      </DialogContent>
    </Dialog>
  );
}

function CreateTokenForm({ onClose, onLockedChange }: { onClose: () => void; onLockedChange: (locked: boolean) => void }) {
  const { create, pending } = useCreateToken();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [expires, setExpires] = useState(() => format(addDays(new Date(), DEFAULT_DAYS), DATE_FORMAT));
  const [scopes, setScopes] = useState<string[]>([]);
  const [errors, setErrors] = useState<{ name?: string; expires?: string }>({});
  const [createdToken, setCreatedToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [createError, setCreateError] = useState<UserError | null>(null);
  // A typed name or source holds the stale-chunk reload back; the form unmounts on close (ALY-292.2, AC-04).
  useDirtyWork(name !== "" || source !== "");

  const locked = pending || createdToken !== "";
  useEffect(() => {
    onLockedChange(locked);
  }, [locked, onLockedChange]);

  const validate = () => {
    const next: { name?: string; expires?: string } = {};
    if (!name.trim()) next.name = "Name is required";
    if (!expires) next.expires = "Pick an expiration date";
    else if (expires > format(addDays(new Date(), LAST_DAY_OFFSET), DATE_FORMAT)) next.expires = "Maximum 365 days";
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const submit = async () => {
    if (!validate() || scopes.length === 0) return;
    setCreateError(null);
    try {
      const result = await create({
        name: name.trim(),
        expiresAt: endOfDay(new Date(`${expires}T00:00:00`)).toISOString(),
        source: source.trim() || undefined,
        scopes,
      });
      setCreatedToken(result.token);
      toast.success("Token created successfully");
    } catch (error) {
      // A plan limit is shown inline in the dialog (AC-07), once, with the form kept; the rest stays a toast.
      const mapped = toUserError(error, { operation: "settings.pat.create" });
      if (mapped?.code === "PLAN_LIMIT_REACHED") setCreateError(mapped);
      else notifyError(error, { operation: "settings.pat.create" });
    }
  };

  // The refusal's link leaves the form: ask before the typed values are lost (ALY-343, BR-06).
  const leave = async (path: string) => {
    if (!(await confirm(DISCARD))) return;
    onClose();
    navigate(path);
  };

  const copyToken = async () => {
    try {
      await navigator.clipboard.writeText(createdToken);
      setCopied(true);
    } catch (error) {
      notifyError(error, { operation: "settings.pat.copy" });
    }
  };

  if (createdToken) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Token Created</DialogTitle>
          <DialogDescription>
            Copy your personal access token now. You won&apos;t be able to see it again.
          </DialogDescription>
        </DialogHeader>
        <p
          role="note"
          className="m-ay-0 flex items-center gap-ay-8 rounded-ay-12 border border-ay-b2 bg-ay-ws p-ay-12 text-ay-sm text-ay-warn"
        >
          <PixelIcon name="warning" size={ICON_NOTE} />
          This token will not be shown again. Please copy it now.
        </p>
        <div className="flex flex-col gap-ay-6">
          <span className="font-mono text-ay-sm font-semibold text-ay-t2">Your Token</span>
          <div className="flex items-start gap-ay-8">
            <code
              data-testid="created-token"
              className="min-w-0 flex-1 break-all rounded-ay-12 border border-ay-b bg-ay-bg p-ay-12 font-mono text-ay-sm text-ay-t2"
            >
              {createdToken}
            </code>
            <IconButton
              label={copied ? "Token copied" : "Copy token"}
              variant="secondary"
              icon={<PixelIcon name={copied ? "check" : "copy"} />}
              onClick={() => void copyToken()}
            />
          </div>
        </div>
        <DialogFooter>
          <Button className="w-full" onClick={onClose}>
            {copied ? "Done" : "I have copied the token"}
          </Button>
        </DialogFooter>
      </>
    );
  }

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
        <DialogTitle>Create Personal Access Token</DialogTitle>
        <DialogDescription>Generate a token for API access and integrations</DialogDescription>
      </DialogHeader>
      <p
        role="note"
        className="m-ay-0 flex items-center gap-ay-8 rounded-ay-12 border border-ay-b2 bg-ay-ws p-ay-12 text-ay-sm text-ay-warn"
      >
        <PixelIcon name="warning" size={ICON_NOTE} />
        The token will only be shown once after creation. Make sure to copy it.
      </p>
      <Field label="Name *" error={errors.name}>
        <Input placeholder="e.g., CLI Integration" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Source (optional)">
        <Input
          placeholder="e.g., Terminal, GitHub Actions, Zapier"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        />
      </Field>
      <fieldset className="m-ay-0 flex min-w-0 flex-col gap-ay-8 border-0 p-ay-0">
        <legend className="mb-ay-6 font-mono text-ay-sm font-semibold text-ay-t2">Scopes *</legend>
        <div className="flex flex-col gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-bg p-ay-12">
          {PAT_RESOURCES.map((resource) => (
            <div key={resource.id} className="flex items-center gap-ay-12">
              <span className="min-w-0 flex-1 truncate text-ay-base text-ay-t" title={resource.description}>
                {resource.label}
              </span>
              {(["read", "write"] as const).map((action) => {
                const scope = `${action}:${resource.id}`;
                const label = `${action === "read" ? "Read" : "Write"} ${resource.label}`;
                if (action === "write" && !resource.writable) return <span key={action} className="w-ay-52" />;
                return (
                  <span key={action} className="flex w-ay-52 items-center gap-ay-6">
                    <Checkbox
                      id={`scope-${scope}`}
                      aria-label={label}
                      checked={scopes.includes(scope)}
                      onCheckedChange={(checked) => setScopes((current) => togglePatScope(current, scope, checked === true))}
                    />
                    <span aria-hidden="true" className="text-ay-sm text-ay-t2">
                      {action}
                    </span>
                  </span>
                );
              })}
            </div>
          ))}
        </div>
        <p className="m-ay-0 text-ay-sm text-ay-m">
          {scopes.length === 0 ? "Select at least one scope" : "Write access includes read access to the same resource"}
        </p>
      </fieldset>
      <div className="flex flex-wrap items-end gap-ay-12">
        <Field label="Expiration date" error={errors.expires} className="flex-1">
          <Input
            type="date"
            value={expires}
            min={format(new Date(), DATE_FORMAT)}
            max={format(addDays(new Date(), LAST_DAY_OFFSET), DATE_FORMAT)}
            onChange={(e) => setExpires(e.target.value)}
          />
        </Field>
      </div>
      <p className="m-ay-0 text-ay-sm text-ay-m">Tokens expire after 90 days by default; maximum 365 days</p>
      {createError ? <ErrorState variant="inline" error={createError} onNavigate={(path) => void leave(path)} /> : null}
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={pending} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending || scopes.length === 0}>
          {pending ? "Creating..." : "Create Token"}
        </Button>
      </DialogFooter>
    </form>
  );
}
