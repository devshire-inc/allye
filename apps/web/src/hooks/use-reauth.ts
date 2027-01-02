import { isAxiosError } from "axios";
import { useCallback, useEffect, useRef, useState } from "react";

import { useAuth } from "@/contexts/auth.context";
import { getAuthBridgeCode } from "@/lib/api/auth-bridge";
import { clearReauthReturn, storeReauthReturn, type ReauthIntent } from "@/lib/reauth-return";
import type { MfaStatus } from "@/types/auth";

// Headless fresh re-authentication (ALY-246.1, BR-03; shared by Settings and Live, ALY-291.6, D-38 as amended).
// It keeps the step machine and the wiring and returns `promptProps` for the lazy `ReauthPrompt` of
// `@v2/patterns/reauth`, which each consuming area renders with one createElement. The account and MFA services,
// `oauth-pkce` and `desktop` load through dynamic import only when the prompt opens, so a consumer's chunk gains
// nothing until then. A password or code is only the argument of one call: never stored, logged or kept here.

/**
 * `code` is the second factor, `mail-code` a code by e-mail. `passkey`: nothing else confirms; `elsewhere`: nothing else does, and
 * none can be used here.
 */
export type ReauthStep = "loading" | "failed" | "password" | "code" | "mail-code" | "provider" | "passkey" | "elsewhere";
export type ReauthProvider = "google" | "github";

/** Plain data and intents; structurally the props of the `ReauthPrompt` pattern. */
export interface ReauthPromptData {
  open: boolean;
  step: ReauthStep;
  providers: readonly ReauthProvider[];
  offerProviderRedirect: boolean;
  offerMailCode: boolean;
  offerPassword: boolean;
  /** The person has a passkey, and this browser can use one. */
  offerPasskey: boolean;
  email: string;
  askAgainAt: number;
  busy: boolean;
  error?: unknown;
  mailCodeFailed: boolean;
  /** Whether `error` is about the passkey. */
  passkeyFailed: boolean;
  /** The call on its way is the one with the passkey. */
  passkeyBusy: boolean;
  submitPassword: (password: string) => Promise<void>;
  submitCode: (code: string) => Promise<void>;
  signInWithProvider: (provider: ReauthProvider) => Promise<void>;
  askMailCode: () => Promise<void>;
  submitMailCode: (code: string) => Promise<void>;
  submitPasskey: () => Promise<void>;
  choosePassword: () => void;
  retry: () => void;
  onClose: (confirmed: boolean) => void;
}

export interface UseReauthOptions {
  /** False (Live): never redirect to a provider; a social-only account gets the code by e-mail only. */
  providerRedirect?: boolean;
}

export interface UseReauthResult {
  /** Resolves true once the session carries a fresh confirmation, false on cancel, close or a failed load. Never rejects. */
  requestReauth: () => Promise<boolean>;
  /** Resolves a pending prompt with false. */
  cancelReauth: () => void;
  promptProps: ReauthPromptData;
}

interface Loaded {
  accountService: typeof import("@/services/account.service").accountService;
  pkce?: typeof import("@/lib/oauth-pkce");
  /** Absent in the desktop build: no code by e-mail there. */
  codes?: typeof import("@/lib/api/confirm-code");
}

/**
 * A rejected call carries the request body (the password or code) in `config.data`, and `error.response.config` is
 * the same object. The error is kept in state and handed to the prompt, so the body is removed first
 * (as `liveService.decide` does); `toUserError` reads status, code and response data only.
 */
function scrubbed(cause: unknown): unknown {
  if (isAxiosError(cause)) {
    if (cause.config) cause.config.data = undefined;
    if (cause.response?.config) cause.response.config.data = undefined;
  }
  return cause;
}

export function useReauth(intent?: ReauthIntent, options?: UseReauthOptions): UseReauthResult {
  const auth = useAuth();
  const authRef = useRef(auth);
  authRef.current = auth;
  const intentRef = useRef(intent);
  intentRef.current = intent;
  const providerRedirect = options?.providerRedirect ?? true;
  const redirectRef = useRef(providerRedirect);
  redirectRef.current = providerRedirect;

  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<ReauthStep>("loading");
  const [offer, setOffer] = useState(false);
  const [offerMailCode, setOfferMailCode] = useState(false);
  const [askAgainAt, setAskAgainAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const [mailCodeFailed, setMailCodeFailed] = useState(false);
  const [offerPasskey, setOfferPasskey] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyFailed, setPasskeyFailed] = useState(false);

  const pending = useRef<Promise<boolean> | null>(null);
  const settle = useRef<((confirmed: boolean) => void) | null>(null);
  const session = useRef(0);
  const mounted = useRef(true);
  const ticket = useRef<string | undefined>(undefined);
  const loaded = useRef<Loaded | null>(null);
  /** The prompt that has a call about a code by e-mail on its way: one entry is sent once. */
  const mailing = useRef(0);

  const alive = (id: number) => mounted.current && session.current === id;

  const close = useCallback((confirmed: boolean) => {
    session.current += 1;
    ticket.current = undefined;
    loaded.current = null;
    const resolve = settle.current;
    settle.current = null;
    pending.current = null;
    if (mounted.current) {
      setOpen(false);
      setBusy(false);
      setPasskeyBusy(false);
      setError(undefined);
    }
    resolve?.(confirmed);
  }, []);

  const begin = async (id: number) => {
    try {
      const [{ isElectron }, { canUsePasskeys }, { accountService }] = await Promise.all([
        import("@/lib/desktop"),
        import("@/lib/passkeys"),
        import("@/services/account.service"),
      ]);
      const { mfaService } = await import("@/services/mfa.service");
      let status: MfaStatus;
      try {
        status = await mfaService.getStatus();
        if (typeof status.enrolled !== "boolean") throw new Error("Malformed second-factor status");
      } catch (cause) {
        // Never taken for "no second factor"
        if (!alive(id)) return;
        setError(cause);
        setStep("failed");
        return;
      }
      if (!alive(id)) return;
      const usable = canUsePasskeys();
      setOfferPasskey(usable && (status.passkeys ?? 0) > 0);
      if (status.passkeyOnly === true || status.enrolled) {
        loaded.current = { accountService };
        setStep(status.enrolled ? "code" : usable ? "passkey" : "elsewhere");
        return;
      }
      const socialOnly = authRef.current.hasPassword === false;
      const redirect = socialOnly && redirectRef.current && intentRef.current !== undefined && !isElectron();
      const [pkce, codes] = await Promise.all([
        redirect ? import("@/lib/oauth-pkce") : undefined,
        isElectron() ? undefined : import("@/lib/api/confirm-code"),
      ]);
      if (!alive(id)) return;
      loaded.current = { accountService, pkce, codes };
      setOffer(redirect);
      setOfferMailCode(codes !== undefined);
      setStep(socialOnly ? "provider" : "password");
    } catch {
      if (alive(id)) close(false);
    }
  };

  const start = () => {
    setStep("loading");
    setOffer(false);
    setOfferMailCode(false);
    setBusy(false);
    setError(undefined);
    setMailCodeFailed(false);
    setOfferPasskey(false);
    setPasskeyBusy(false);
    setPasskeyFailed(false);
  };

  const retry = () => {
    if (step !== "failed") return;
    start();
    void begin(session.current);
  };

  const requestReauth = useCallback((): Promise<boolean> => {
    if (!mounted.current) return Promise.resolve(false);
    if (pending.current) return pending.current;
    const prompt = new Promise<boolean>((resolve) => {
      settle.current = resolve;
    });
    pending.current = prompt;
    session.current += 1;
    start();
    setOpen(true);
    void begin(session.current);
    return prompt;
    // `start` and `begin` only read refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [close]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      close(false);
    };
  }, [close]);

  const fail = (id: number, cause: unknown) => {
    if (!alive(id)) return;
    setMailCodeFailed(false);
    setPasskeyFailed(false);
    setError(scrubbed(cause));
    setBusy(false);
  };

  /**
   * The person must prove the second step by now, so a password or a code by e-mail confirms nothing any more: the prompt goes on
   * with the proof that they have.
   */
  const goOnWithSecondStep = async (id: number, passkeyOnly?: boolean) => {
    const [{ canUsePasskeys }, { mfaService }] = await Promise.all([import("@/lib/passkeys"), import("@/services/mfa.service")]);
    const usable = canUsePasskeys();
    const status = passkeyOnly ? undefined : await mfaService.getStatus().catch(() => undefined);
    if (!alive(id)) return;
    setOffer(false);
    setOfferMailCode(false);
    if (passkeyOnly) setOfferPasskey(usable);
    setStep(passkeyOnly || status?.passkeyOnly === true ? (usable ? "passkey" : "elsewhere") : "code");
  };

  const submitPassword = async (password: string) => {
    const id = session.current;
    const service = loaded.current?.accountService;
    if (!service || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await service.passwordReauth(authRef.current.user?.email ?? "", password);
      if (!alive(id)) return;
      if ("mfaTicket" in result) {
        ticket.current = result.mfaTicket;
        setStep("code");
        setBusy(false);
        return;
      }
      close(true);
    } catch (cause) {
      if (isAxiosError(cause) && getAuthBridgeCode(cause) === "PASSKEY_REQUIRED") {
        await goOnWithSecondStep(id, true);
        if (alive(id)) setBusy(false);
      } else {
        fail(id, cause);
      }
    }
  };

  /** One press asks the device once. After a failure every other way still works. */
  const submitPasskey = async () => {
    const id = session.current;
    const service = loaded.current?.accountService;
    if (!service || busy) return;
    setBusy(true);
    setPasskeyBusy(true);
    setError(undefined);
    try {
      await service.passkeyReauth(() => alive(id));
      if (alive(id)) close(true);
    } catch (cause) {
      if (!alive(id)) return;
      fail(id, cause);
      setPasskeyFailed(true);
      setPasskeyBusy(false);
    }
  };

  const submitCode = async (code: string) => {
    const id = session.current;
    const service = loaded.current?.accountService;
    if (!service || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await service.totpReauth(code, ticket.current);
      if (!alive(id)) return;
      close(true);
    } catch (cause) {
      fail(id, cause);
    }
  };

  const person = () => authRef.current.user?.id ?? "";

  /** One call about a code by e-mail. An account that has a second factor by now goes on with that one. */
  const withMailCode = async (run: (id: number, service: Loaded) => Promise<void>) => {
    const id = session.current;
    const service = loaded.current;
    if (!service?.codes || busy || mailing.current === id) return;
    mailing.current = id;
    setBusy(true);
    setError(undefined);
    try {
      await run(id, service);
    } catch (cause) {
      if (!alive(id)) return;
      if (isAxiosError(cause) && getAuthBridgeCode(cause) === "SECOND_FACTOR_REQUIRED") {
        await goOnWithSecondStep(id);
      } else {
        setMailCodeFailed(true);
        setPasskeyFailed(false);
        setError(scrubbed(cause));
      }
    } finally {
      if (mailing.current === id) mailing.current = 0;
      if (alive(id)) setBusy(false);
    }
  };

  const askMailCode = () =>
    withMailCode(async (id, { codes }) => {
      if (!codes) return;
      const who = person();
      try {
        await codes.askConfirmCode(who);
      } finally {
        // Also after a refused request: a code that came earlier still works
        if (alive(id) && codes.hasConfirmCode(who)) {
          setAskAgainAt(codes.confirmCodeAskAgainAt(who));
          setStep("mail-code");
        }
      }
    });

  const submitMailCode = (code: string) =>
    withMailCode(async (id, { accountService }) => {
      await accountService.mailCodeReauth(person(), code, () => alive(id));
      if (alive(id)) close(true);
    });

  const choosePassword = () => {
    if (busy || authRef.current.hasPassword === false) return;
    setError(undefined);
    setStep("password");
  };

  const signInWithProvider = async (provider: ReauthProvider) => {
    const id = session.current;
    const pkce = loaded.current?.pkce;
    const where = intentRef.current;
    if (busy || !where || !pkce || !offer) return;
    setBusy(true);
    setError(undefined);
    try {
      if (!storeReauthReturn(where)) throw new Error("Session storage is unavailable");
      const url = await pkce.prepareWebSocialLogin(provider, `/settings?tab=${where.tab}`);
      window.location.assign(url);
    } catch (cause) {
      pkce.takeVerifier();
      pkce.takeReturnPath();
      clearReauthReturn();
      fail(id, cause);
    }
  };

  const providers: readonly ReauthProvider[] =
    auth.authProviders && auth.authProviders.length > 0 ? auth.authProviders : ["google", "github"];

  return {
    requestReauth,
    cancelReauth: () => close(false),
    promptProps: {
      open,
      step,
      providers,
      offerProviderRedirect: offer,
      offerMailCode,
      offerPassword: auth.hasPassword !== false,
      offerPasskey,
      email: auth.user?.email ?? "",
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
      onClose: close,
    },
  };
}
