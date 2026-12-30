import { useState, type CompositionEvent, type KeyboardEvent } from "react";

// Keyboard helpers of the Composer (ALY-70.11). Internal; no component here (Fast Refresh).
// An Enter belongs to an IME composition when the browser says so (isComposing), or when it reports
// keyCode 229 while a composition is open or right after one ended: Safari ends the composition first and
// then sends the Enter that commits the candidate with isComposing false. A keyCode 229 Enter with no
// composition seen (Android virtual keyboards report 229 for most keys) is a real Enter.

/** keyCode of a key the IME processes. */
const IME_KEY_CODE = 229;
/** How long after a compositionend a keyCode 229 Enter still commits that composition (Safari). */
export const IME_COMMIT_WINDOW_MS = 100;

export interface ImeGuard {
  /** Handlers for the element whose compositions this guard follows (they bubble: a form sees its fields'). */
  onCompositionStart: () => void;
  onCompositionEnd: (event: CompositionEvent<HTMLElement>) => void;
  /** Whether this Enter keydown belongs to an IME composition (leave it to the input method). */
  isImeEnter: (event: KeyboardEvent<HTMLElement>) => boolean;
}

/** One guard per element (stable across renders). */
export function useImeGuard(): ImeGuard {
  const [guard] = useState<ImeGuard>(() => {
    let composing = false;
    let endedAt = Number.NEGATIVE_INFINITY;
    return {
      onCompositionStart: () => {
        composing = true;
      },
      onCompositionEnd: (event) => {
        composing = false;
        endedAt = event.timeStamp;
      },
      isImeEnter: (event) => {
        if (event.nativeEvent.isComposing) return true;
        if (event.keyCode !== IME_KEY_CODE) return false;
        return composing || event.timeStamp - endedAt <= IME_COMMIT_WINDOW_MS;
      },
    };
  });
  return guard;
}
