import { isAxiosError } from "axios";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { runWithReauthRetry, runWithSudoRetry, toUserError, type UserError } from "@v2/ui";

import { useAuth } from "@/contexts/auth.context";
import { useSudo } from "@/contexts/sudo.context";
import { getAuthBridgeCode, mfaEnroll, mfaSetupSession, mfaUnenroll, mfaVerifyEnrollment } from "@/lib/api/auth-bridge";
import { accountService } from "@/services/account.service";
import { holdSignInRedirect, setAuthRecoverySuspended } from "@/services/api";
import { mfaService } from "@/services/mfa.service";
import type { MfaStatus } from "@/types/auth";

import { useReauth } from "./use-reauth";

const CODE_LENGTH = 6;

/** MFA status (S18, SE7): local state, no query cache; a failed read falls back to "not enrolled" as v1 does. */
export function useMfaStatus() {
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    let next: MfaStatus;
    try {
      next = await mfaService.getStatus();
    } catch {
      next = { enrolled: false };
    }
    if (!mounted.current) return;
    setStatus(next);
    setLoading(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  return { status, loading, reload };
}

/** Confirms with a passkey of the person, while the component that asked is there. */
function usePasskeyConfirmation(): () => Promise<unknown> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(() => accountService.passkeyReauth(() => mounted.current), []);
}

/**
 * Disable MFA (S19, SE8, SE9): the password is an argument only, never stored; sudo retry once. With a passkey the confirmation comes
 * first and no password is sent.
 */
export function useMfaDisable() {
  const { requestSudo } = useSudo();
  const confirmWithPasskey = usePasskeyConfirmation();
  return {
    disable: (password: string): Promise<void> => runWithSudoRetry(() => mfaService.disable(password), requestSudo),
    disableWithPasskey: async (): Promise<void> => {
      await confirmWithPasskey();
      await runWithSudoRetry(() => mfaService.disable(), requestSudo);
    },
  };
}

/** The sign-in page then reminds of the passkeys, which stay. */
const SIGN_IN_AFTER_END_ALL = "/login?reason=signed_out_everywhere";

const NOT_EVERYTHING_ENDED: UserError = {
  title: "Not everything was signed out",
  message: "Sign in again and repeat it.",
  status: 503,
  isUnexpected: false,
};

export interface SignOutEverywhere {
  pending: boolean;
  error: UserError | null;
  /** Set when only a part ended: this session is over by then, so the person signs in again to repeat it. */
  signInAgain: (() => void) | null;
  /** Ends every sign-in, token and connection of the account, then signs out here too. */
  run: () => Promise<void>;
  /** The re-authentication prompt: render it once next to the button. */
  dialog: ReactNode;
}

/** "Sign out everywhere": one request, repeated once after the confirmation the API asks for. A failure stays here. */
export function useSignOutEverywhere(): SignOutEverywhere {
  const { logout } = useAuth();
  const { requestReauth, dialog } = useReauth({ tab: "security", action: "end-all" });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<UserError | null>(null);
  const [unfinished, setUnfinished] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  const holding = useRef(false);
  const hold = (on: boolean) => {
    holding.current = on;
    holdSignInRedirect(on);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (holding.current) hold(false);
    };
  }, []);

  const run = async () => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    // The sign-ins end first, this one too: another request must not open sign-in over the answer
    hold(true);
    try {
      await runWithReauthRetry(() => accountService.endAllSessions(), requestReauth);
      // This session is over on the server: no refresh of it and no second redirect while the sign-out runs
      setAuthRecoverySuspended(true);
      logout(SIGN_IN_AFTER_END_ALL);
    } catch (cause) {
      const partly = isAxiosError(cause) && cause.response?.status === 503;
      // Held while the message is on screen
      if (!partly || !mounted.current) hold(false);
      setUnfinished(partly);
      setError(partly ? NOT_EVERYTHING_ENDED : toUserError(cause, { operation: "settings.end-all-sessions" }));
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  return { pending, error, signInAgain: unfinished ? () => logout(SIGN_IN_AFTER_END_ALL) : null, run, dialog };
}

export type EnrollStep = "password" | "scan" | "verify";

export interface MfaEnrollment {
  step: EnrollStep;
  /** Secret and otpauth URI: state of this hook only (AC-10, BR-06); dropped when the dialog content unmounts. */
  qrUri: string | null;
  secret: string | null;
  code: string;
  setCode: (code: string) => void;
  pending: boolean;
  error: UserError | null;
  /** Exchanges the password for a setup session and enrolls a TOTP factor. Resolves true when the QR is shown. */
  start: (password: string) => Promise<boolean>;
  /** The same after a confirmation with a passkey, without a password. */
  startWithPasskey: () => Promise<boolean>;
  /** The call on its way began with the passkey. */
  passkeyPending: boolean;
  showVerify: () => void;
  backToScan: () => void;
  verify: (value?: string) => Promise<void>;
  /** Best-effort removal of an enrolled but unverified factor (Cancel, dismiss). Never throws, never logs. */
  cleanup: () => void;
}

/**
 * Enable MFA (S18, SE7, SE9, SE11; ALY-228.2). The setup session request goes through the sudo retry and returns
 * an opaque `setup` ticket that stays in this hook (a ref, never storage); enroll and verify-enrollment reuse it.
 * No mutation or query is used, so nothing lands in a cache; errors are mapped to a `UserError` and the secret
 * never reaches a toast or a log.
 */
export function useMfaEnrollment({ onEnabled }: { onEnabled: () => void }): MfaEnrollment {
  const { requestSudo } = useSudo();
  const [step, setStep] = useState<EnrollStep>("password");
  const [qrUri, setQrUri] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<UserError | null>(null);
  const factorId = useRef<string | null>(null);
  const ticket = useRef<string | null>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const completed = useRef(false);
  const [passkeyPending, setPasskeyPending] = useState(false);
  const confirmWithPasskey = usePasskeyConfirmation();

  const cleanup = useCallback(() => {
    const id = factorId.current;
    const held = ticket.current;
    factorId.current = null;
    ticket.current = null;
    if (!id || !held || completed.current) return;
    // An unverified factor would make the next enroll fail (duplicate friendly name). Errors are
    // swallowed on purpose: nothing about the factor goes to a toast, a log or the console.
    void (async () => {
      try {
        await mfaUnenroll(held, id);
      } catch {
        // best effort
      }
    })();
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cleanup();
    };
  }, [cleanup]);

  const begin = useCallback(
    async (openSession: () => Promise<string>): Promise<boolean> => {
      if (busy.current) return false;
      busy.current = true;
      setPending(true);
      setError(null);
      try {
        const setupTicket = await openSession();
        ticket.current = setupTicket;
        const enrolled = await mfaEnroll(setupTicket);
        factorId.current = enrolled.factorId;
        if (!mounted.current) {
          cleanup();
          return false;
        }
        setQrUri(enrolled.uri);
        setSecret(enrolled.secret);
        setStep("scan");
        return true;
      } catch (cause) {
        if (getAuthBridgeCode(cause) === "MFA_TICKET_INVALID") ticket.current = null;
        if (mounted.current) setError(toUserError(cause, { operation: "settings.mfa.enroll" }));
        return false;
      } finally {
        busy.current = false;
        if (mounted.current) setPending(false);
      }
    },
    [cleanup],
  );

  const start = useCallback(
    async (password: string) => Boolean(password) && begin(() => runWithSudoRetry(() => mfaSetupSession(password), requestSudo)),
    [begin, requestSudo],
  );

  const startWithPasskey = useCallback(async () => {
    setPasskeyPending(true);
    try {
      return await begin(async () => {
        await confirmWithPasskey();
        return runWithSudoRetry(() => mfaSetupSession(), requestSudo);
      });
    } finally {
      if (mounted.current) setPasskeyPending(false);
    }
  }, [begin, confirmWithPasskey, requestSudo]);

  const verify = useCallback(
    async (value?: string) => {
      const submitted = value ?? code;
      if (submitted.length !== CODE_LENGTH || busy.current || !factorId.current || !ticket.current) return;
      busy.current = true;
      setPending(true);
      setError(null);
      try {
        // A wrong code keeps the same ticket and factor; the API invalidates the ticket after 5 wrong codes.
        await mfaVerifyEnrollment(ticket.current, factorId.current, submitted);
        completed.current = true;
        onEnabled();
      } catch (cause) {
        if (getAuthBridgeCode(cause) === "MFA_TICKET_INVALID") {
          // The ticket (and so the pending factor) is gone: start again from the password step.
          ticket.current = null;
          factorId.current = null;
          if (mounted.current) {
            setStep("password");
            setQrUri(null);
            setSecret(null);
          }
        }
        if (mounted.current) {
          setError(toUserError(cause, { operation: "settings.mfa.verify" }));
          setCode("");
        }
      } finally {
        busy.current = false;
        if (mounted.current) setPending(false);
      }
    },
    [code, onEnabled],
  );

  const showVerify = useCallback(() => setStep((current) => (current === "scan" ? "verify" : current)), []);
  const backToScan = useCallback(() => {
    setCode("");
    setError(null);
    setStep((current) => (current === "verify" ? "scan" : current));
  }, []);

  return { step, qrUri, secret, code, setCode, pending, error, start, startWithPasskey, passkeyPending, showVerify, backToScan, verify, cleanup };
}
