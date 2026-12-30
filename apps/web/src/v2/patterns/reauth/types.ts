export type ReauthStep = "loading" | "password" | "code" | "provider";
export type ReauthProvider = "google" | "github";

/** Props in, intents out (D-03): the wiring that answers the intents is `useReauth` in `@/hooks`. */
export interface ReauthPromptProps {
  open: boolean;
  step: ReauthStep;
  /** Providers offered on the provider step when `offerProviderRedirect` is true. */
  providers: readonly ReauthProvider[];
  /** False shows the guidance text with Cancel only (desktop, or a surface without a provider redirect). */
  offerProviderRedirect: boolean;
  busy: boolean;
  /** The raw failure of the last attempt; the prompt maps it with `toUserError`. */
  error?: unknown;
  submitPassword: (password: string) => Promise<void> | void;
  submitCode: (code: string) => Promise<void> | void;
  signInWithProvider: (provider: ReauthProvider) => Promise<void> | void;
  /** `false` when the user cancels or closes the dialog. */
  onClose: (confirmed: boolean) => void;
}
