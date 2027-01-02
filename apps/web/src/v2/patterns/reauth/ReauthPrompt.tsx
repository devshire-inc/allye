import { useEffect, useRef, useState } from "react";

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

import { PASSKEY_ELSEWHERE_TEXT } from "@/lib/passkeys";

import { CodeInput } from "../code-input";
import type { ReauthPromptProps, ReauthProvider, ReauthStep } from "./types";

const CODE_LENGTH = 6;
const MAIL_CODE_LENGTH = 8;
const ASK_AGAIN_SECONDS = 60;
const SENT_ID = "reauth-mail-code-sent";
const HINT_ID = "reauth-mail-code-hint";
const PROVIDER_GUIDANCE =
  "Signed up with Google or GitHub and have no password? Sign in again with your provider, then retry within 5 minutes.";

const DESCRIPTIONS: Record<ReauthStep, string> = {
  loading: "Confirm that it is you to continue.",
  failed: "We could not check how your account confirms this.",
  password: "Enter your password to continue.",
  code: "Enter the code from your authenticator app to continue.",
  "mail-code": "Confirm with a code by e-mail to continue.",
  provider: "Sign in again with your provider to continue.",
  passkey: "Use your passkey to continue.",
  elsewhere: PASSKEY_ELSEWHERE_TEXT,
};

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

function secondsUntil(time: number): number {
  return Math.min(Math.max(Math.ceil((time - Date.now()) / 1000), 0), ASK_AGAIN_SECONDS);
}

function useSecondsUntil(time: number): number {
  const [, tick] = useState(0);
  const left = secondsUntil(time);
  const waiting = left > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => tick((count) => count + 1), 1000);
    return () => clearInterval(timer);
  }, [waiting, time]);
  return left;
}

type MailCodeStepProps = Pick<ReauthPromptProps, "email" | "askAgainAt" | "busy" | "offerPassword" | "askMailCode" | "choosePassword"> & {
  value: string;
  onChange: (value: string) => void;
  onComplete: (value: string) => void;
  message?: string;
};

function MailCodeStep({ email, askAgainAt = 0, busy, offerPassword, askMailCode, choosePassword, value, onChange, onComplete, message }: MailCodeStepProps) {
  const field = useRef<HTMLInputElement>(null);
  const wait = useSecondsUntil(askAgainAt);
  // Also after each try and each new request: the field is off meanwhile and loses the focus
  useEffect(() => {
    if (!busy) field.current?.focus();
  }, [busy]);
  return (
    <>
      <p id={SENT_ID} className="m-ay-0 break-words text-ay-base text-ay-t2">
        We sent a code to <strong className="text-ay-t">{email || "your e-mail"}</strong>
      </p>
      <CodeInput
        ref={field}
        id="reauth-mail-code"
        length={MAIL_CODE_LENGTH}
        value={value}
        onChange={onChange}
        onComplete={onComplete}
        disabled={busy}
        error={message}
        describedBy={`${SENT_ID} ${HINT_ID}`}
      />
      <p id={HINT_ID} className="m-ay-0 text-ay-sm text-ay-m">
        No code? Check your spam folder. Codes can be limited for a while{offerPassword ? ": your password still works." : "."}
      </p>
      <div className="flex flex-wrap justify-center gap-ay-8">
        <Button type="button" variant="ghost" disabled={busy || wait > 0} onClick={() => void askMailCode?.()}>
          {wait > 0 ? `Send again in ${wait} s` : "Send again"}
        </Button>
        {offerPassword ? (
          <Button type="button" variant="ghost" disabled={busy} onClick={() => choosePassword?.()}>
            Use password instead
          </Button>
        ) : null}
      </div>
    </>
  );
}

function ReauthForm({
  step,
  providers,
  offerProviderRedirect,
  offerMailCode,
  offerPassword,
  offerPasskey,
  email,
  askAgainAt,
  busy,
  error,
  mailCodeFailed,
  passkeyFailed,
  passkeyBusy,
  submitPassword,
  submitCode,
  signInWithProvider,
  askMailCode,
  submitMailCode,
  submitPasskey,
  choosePassword,
  retry,
  onClose,
}: ReauthPromptProps) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [mailCode, setMailCode] = useState("");
  // A code by e-mail has the same texts here as at sign-in
  const operation = mailCodeFailed ? "enter-sign-in-code" : "account-reauth";
  const failure = error === undefined ? undefined : toUserError(error, { operation });
  // Of the field or the buttons of this step; a failed passkey has its own place
  const message = passkeyFailed ? undefined : failure?.title;
  // A code that was wrong is gone; after any other failure the same one can be sent again
  const wrongCode = failure?.code === "CODE_INVALID";
  useEffect(() => {
    if (wrongCode) setMailCode("");
  }, [error, wrongCode]);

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
    } else if (step === "mail-code") {
      void submitMailCode?.(mailCode);
    }
  };

  const ready =
    step === "password"
      ? password.length > 0
      : step === "mail-code"
        ? mailCode.length === MAIL_CODE_LENGTH
        : step === "code" && code.length === CODE_LENGTH;
  const mailCodeButton = offerMailCode ? (
    <Button type="button" variant="secondary" disabled={busy} onClick={() => void askMailCode?.()}>
      {step === "password" ? "E-mail me a code instead" : "E-mail me a code"}
    </Button>
  ) : null;
  const providerButtons = offerProviderRedirect
    ? providers.map((provider: ReauthProvider) => (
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
      ))
    : null;
  const alertOf = (text: string | undefined) =>
    text ? (
      <p role="alert" className="text-ay-sm text-ay-red">
        {text}
      </p>
    ) : null;
  const alert = alertOf(message);
  const passkeyAlert = passkeyFailed ? alertOf(failure?.title) : null;
  // While the device asks it stays focusable, so the focus is still in the dialog after a cancelled passkey
  const passkeyButton = (
    <Button
      type="button"
      variant={step === "passkey" ? "primary" : "secondary"}
      autoFocus={step === "passkey"}
      disabled={busy && !passkeyBusy}
      loading={passkeyBusy}
      onClick={() => void submitPasskey?.()}
    >
      Use your passkey
    </Button>
  );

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
          {DESCRIPTIONS[step === "provider" && offerMailCode ? "mail-code" : step]}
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
          {mailCodeButton ?? <p className="text-ay-sm text-ay-t2">{PROVIDER_GUIDANCE}</p>}
        </>
      ) : null}
      {step === "provider" ? (
        providerButtons || mailCodeButton ? (
          <div className="flex flex-col gap-ay-10">
            {mailCodeButton}
            {providerButtons}
            {alert}
          </div>
        ) : (
          <p className="text-ay-sm text-ay-t2">{PROVIDER_GUIDANCE}</p>
        )
      ) : null}
      {step === "failed" ? alert : null}
      {step === "mail-code" ? (
        <>
          <MailCodeStep
            email={email}
            askAgainAt={askAgainAt}
            busy={busy}
            offerPassword={offerPassword}
            askMailCode={askMailCode}
            choosePassword={choosePassword}
            value={mailCode}
            onChange={setMailCode}
            onComplete={(value) => void submitMailCode?.(value)}
            message={message}
          />
          {providerButtons ? <div className="flex flex-col gap-ay-10">{providerButtons}</div> : null}
        </>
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
      {offerPasskey && step !== "passkey" && step !== "elsewhere" && step !== "loading" ? (
        <div className="flex flex-col gap-ay-10">
          {passkeyButton}
          {passkeyAlert}
        </div>
      ) : null}
      {step === "passkey" ? (passkeyAlert ?? alert) : null}
      <DialogFooter>
        <Button type="button" variant="secondary" autoFocus={step === "elsewhere"} onClick={() => onClose(false)}>
          {step === "elsewhere" ? "Close" : "Cancel"}
        </Button>
        {step === "passkey" ? (
          passkeyButton
        ) : step === "elsewhere" ? null : step === "failed" ? (
          <Button type="button" autoFocus onClick={() => retry?.()}>
            Try again
          </Button>
        ) : step === "provider" ? null : (
          <Button type="submit" disabled={!ready || passkeyBusy} loading={busy && !passkeyBusy}>
            Confirm
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}
