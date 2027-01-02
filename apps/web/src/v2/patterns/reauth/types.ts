/**
 * `code` is the second factor, `mail-code` a code by e-mail; `failed`: nobody knows yet how this account confirms. `passkey`: nothing
 * else confirms; `elsewhere`: nothing else does, and none can be used here.
 */
export type ReauthStep = "loading" | "failed" | "password" | "code" | "mail-code" | "provider" | "passkey" | "elsewhere";
export type ReauthProvider = "google" | "github";

/** Props in, intents out (D-03): the wiring that answers the intents is `useReauth` in `@/hooks`. */
export interface ReauthPromptProps {
  open: boolean;
  step: ReauthStep;
  /** Providers offered when `offerProviderRedirect` is true. */
  providers: readonly ReauthProvider[];
  /** False: no provider buttons (desktop, or a surface without a provider redirect). */
  offerProviderRedirect: boolean;
  /** False (desktop, or an account with a second factor): no code by e-mail; the guidance text shows instead. */
  offerMailCode?: boolean;
  /** Whether "Use password instead" leads somewhere. */
  offerPassword?: boolean;
  /** The person has a passkey, and this browser can use one. */
  offerPasskey?: boolean;
  /** Where the code by e-mail goes, for the text only. */
  email?: string;
  /** Time in ms from which another code can be asked for; 0 is now. */
  askAgainAt?: number;
  busy: boolean;
  /** The raw failure of the last attempt; the prompt maps it with `toUserError`. */
  error?: unknown;
  /** Whether `error` is about a code by e-mail. */
  mailCodeFailed?: boolean;
  /** Whether `error` is about the passkey. */
  passkeyFailed?: boolean;
  /** The call on its way is the one with the passkey. */
  passkeyBusy?: boolean;
  submitPassword: (password: string) => Promise<void> | void;
  submitCode: (code: string) => Promise<void> | void;
  signInWithProvider: (provider: ReauthProvider) => Promise<void> | void;
  /** Opens the code by e-mail, and asks for one unless the last request is younger than a minute. */
  askMailCode?: () => Promise<void> | void;
  submitMailCode?: (code: string) => Promise<void> | void;
  submitPasskey?: () => Promise<void> | void;
  choosePassword?: () => void;
  /** Step `failed`: looks again. */
  retry?: () => void;
  /** `false` when the user cancels or closes the dialog. */
  onClose: (confirmed: boolean) => void;
}
