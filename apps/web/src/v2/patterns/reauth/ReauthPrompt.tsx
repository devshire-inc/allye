import { useState } from "react";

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
  toUserError,
} from "@v2/ui";

import type { ReauthPromptProps, ReauthProvider } from "./types";

const CODE_LENGTH = 6;
const PROVIDER_GUIDANCE =
  "Signed up with Google or GitHub and have no password? Sign in again with your provider, then retry within 5 minutes.";

function GithubMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="size-ay-16 shrink-0">
      <path d="M12 0a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 0z" />
    </svg>
  );
}

/**
 * Fresh re-authentication prompt (ALY-246.1, BR-03; shared with Live by ALY-291.6): props in, intents out. The
 * fields live in the content, which unmounts (clears them) on close; a password or code is local state that
 * leaves only as the argument of one submit intent. The wiring is `useReauth` in `@/hooks`.
 */
export function ReauthPrompt(props: ReauthPromptProps) {
  const { open, onClose } = props;
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose(false)}>
      <DialogContent>
        <ReauthForm {...props} />
      </DialogContent>
    </Dialog>
  );
}

function ReauthForm({
  step,
  providers,
  offerProviderRedirect,
  busy,
  error,
  submitPassword,
  submitCode,
  signInWithProvider,
  onClose,
}: ReauthPromptProps) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const message = error === undefined ? undefined : toUserError(error, { operation: "account-reauth" })?.title;

  const submit = () => {
    if (busy) return;
    if (step === "password") {
      const value = password;
      setPassword("");
      void submitPassword(value);
    } else if (step === "code") {
      const value = code;
      setCode("");
      void submitCode(value);
    }
  };

  const ready = step === "password" ? password.length > 0 : step === "code" && code.length === CODE_LENGTH;

  return (
    <form
      className="flex flex-col gap-ay-14"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>Confirm it is you</DialogTitle>
        <DialogDescription>
          {step === "provider"
            ? "Sign in again with your provider to continue."
            : step === "code"
              ? "Confirm your password or MFA code again to continue. Enter the code from your authenticator app."
              : "Confirm your password or MFA code again to continue."}
        </DialogDescription>
      </DialogHeader>
      {step === "password" ? (
        <>
          <Field label="Password" error={message}>
            <Input
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <p className="text-ay-sm text-ay-t2">{PROVIDER_GUIDANCE}</p>
        </>
      ) : null}
      {step === "provider" ? (
        offerProviderRedirect ? (
          <div className="flex flex-col gap-ay-10">
            {providers.map((provider: ReauthProvider) => (
              <Button
                key={provider}
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => void signInWithProvider(provider)}
                leadingIcon={provider === "google" ? <span className="font-mono font-bold">G</span> : <GithubMark />}
              >
                {provider === "google" ? "Continue with Google" : "Continue with GitHub"}
              </Button>
            ))}
            {message ? (
              <p role="alert" className="text-ay-sm text-ay-red">
                {message}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-ay-sm text-ay-t2">{PROVIDER_GUIDANCE}</p>
        )
      ) : null}
      {step === "code" ? (
        <Field label="Authentication code" error={message}>
          <Input
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            maxLength={CODE_LENGTH}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
          />
        </Field>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="secondary" onClick={() => onClose(false)}>
          Cancel
        </Button>
        {step === "provider" ? null : (
          <Button type="submit" disabled={!ready} loading={busy}>
            Confirm
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}
