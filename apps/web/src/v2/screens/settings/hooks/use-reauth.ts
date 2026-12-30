import { createElement, type ReactNode } from "react";

import { LazyReauthPrompt } from "@v2/patterns/reauth";

import { useReauth as useHeadlessReauth } from "@/hooks/use-reauth";
import type { ReauthIntent } from "@/lib/reauth-return";

/**
 * The re-authentication prompt for `runWithReauthRetry` (ALY-246.1, BR-03). `requestReauth` opens the dialog and
 * resolves true once the user confirmed, false when they cancel; concurrent calls share the one open prompt.
 * Render `dialog` inside the screen that calls this hook. Leaving the screen resolves a pending prompt with false.
 * `intent` (ALY-250.2) is where a provider sign-in returns to: the Settings tab and the interrupted action.
 * The wiring is the headless `useReauth` in `@/hooks`; the prompt is the lazy `@v2/patterns/reauth` component
 * (ALY-291.6, D-38 as amended).
 */
export function useReauth(intent?: ReauthIntent): { requestReauth: () => Promise<boolean>; dialog: ReactNode } {
  const { requestReauth, promptProps } = useHeadlessReauth(intent);
  return { requestReauth, dialog: createElement(LazyReauthPrompt, promptProps) };
}
