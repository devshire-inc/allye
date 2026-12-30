import { cva } from "class-variance-authority";
import { useEffect, useRef, useState } from "react";

import { Button } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import type { SaveState } from "./autosave";

// Save-state chip of the editing patterns (ALY-134.4; BR-02, AC-02, NFR-02, NFR-03). One quiet polite live
// region with a reserved width (an invisible sizer holds the longest text, so the layout never jumps):
//  - Saving… stays at least ~600 ms once shown (a flicker-free pulse), then gives way to Saved;
//  - Saved auto-hides after ~2.5 s and is announced once (the live region changes text once);
//  - Offline, Could not save, Conflict, Not kept on this device and You no longer have access stay until the
//    state changes; "Not kept" keeps the dirty marker (the text exists only in the editor);
//  - nothing for idle, dirty (typing) or read-only.
// Presentational: the screen passes the engine's `state` (and `dirty`, `retryable`, `onRetry`).

export const SAVING_MIN_MS = 600;
export const SAVED_VISIBLE_MS = 2500;

export const SAVE_STATUS_TEXT: Readonly<Record<SaveState, string>> = {
  idle: "",
  dirty: "",
  "read-only": "",
  saving: "Saving…",
  saved: "Saved",
  offline: "Offline, changes kept",
  failed: "Could not save your changes.",
  conflict: "Conflict",
  "not-kept": "Not kept on this device",
  "lost-access": "You no longer have access",
  deleted: "This item was deleted",
};

// The longest string reserves the width.
const SIZER = "Could not save your changes.";

const chip = cva("inline-grid items-center gap-ay-6 text-ay-xs", {
  variants: {
    tone: {
      quiet: "text-ay-m",
      ok: "text-ay-g",
      warn: "text-ay-warn",
      error: "text-ay-red",
    },
  },
  defaultVariants: { tone: "quiet" },
});

const TONE: Readonly<Record<SaveState, "quiet" | "ok" | "warn" | "error">> = {
  idle: "quiet",
  dirty: "quiet",
  "read-only": "quiet",
  saving: "quiet",
  saved: "ok",
  offline: "warn",
  failed: "error",
  conflict: "error",
  "not-kept": "warn",
  "lost-access": "error",
  deleted: "error",
};

/** What the chip shows for `state`: typing and idle show nothing. */
function visible(state: SaveState): SaveState {
  return state === "idle" || state === "dirty" || state === "read-only" ? "idle" : state;
}

/** The state to draw: Saving… is held for SAVING_MIN_MS and Saved leaves after SAVED_VISIBLE_MS. */
function useShownState(state: SaveState): SaveState {
  const [shown, setShown] = useState<SaveState>(visible(state));
  const shownRef = useRef(shown);
  const savingSince = useRef<number | null>(state === "saving" ? Date.now() : null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (next: SaveState) => {
      shownRef.current = next;
      setShown(next);
      if (next === "saving") savingSince.current = Date.now();
      if (next === "saved") {
        timer = setTimeout(() => {
          shownRef.current = "idle";
          setShown("idle");
        }, SAVED_VISIBLE_MS);
      }
    };
    const next = visible(state);
    const held = shownRef.current === "saving" && next !== "saving" && savingSince.current !== null;
    const remaining = held ? SAVING_MIN_MS - (Date.now() - (savingSince.current ?? 0)) : 0;
    // Only a calm outcome waits for the minimum; a failure is shown at once.
    const calm = next === "saved" || next === "idle";
    if (held && calm && remaining > 0) timer = setTimeout(() => show(next), remaining);
    else show(next);
    return () => clearTimeout(timer);
  }, [state]);

  return shown;
}

export interface SaveStatusProps {
  state: SaveState;
  /** The field differs from the saved text: a small marker stays next to a "kept"/"not kept" message. */
  dirty?: boolean;
  /** Show a Retry action next to "Could not save your changes." */
  retryable?: boolean;
  onRetry?: () => void;
  className?: string;
}

export function SaveStatus({ state, dirty = false, retryable = false, onRetry, className }: SaveStatusProps) {
  const shown = useShownState(state);
  const text = SAVE_STATUS_TEXT[shown];
  const showRetry = shown === "failed" && retryable && onRetry;
  const marker = dirty && (shown === "not-kept" || shown === "offline" || shown === "failed");
  return (
    <span className={cn("inline-flex items-center gap-ay-8", className)} data-save-state={shown}>
      <span className={chip({ tone: TONE[shown] })}>
        <span aria-hidden="true" className="invisible col-start-1 row-start-1 select-none whitespace-nowrap">
          {SIZER}
        </span>
        <span
          role="status"
          aria-live="polite"
          className="col-start-1 row-start-1 inline-flex items-center gap-ay-6 whitespace-nowrap"
        >
          {marker ? <span aria-hidden="true" data-dirty-marker className="h-ay-6 w-ay-6 rounded-ay-pill bg-ay-warn" /> : null}
          {text}
        </span>
      </span>
      {showRetry ? (
        <Button variant="ghost" size="sm" onClick={onRetry} aria-label="Retry saving">
          Retry
        </Button>
      ) : null}
    </span>
  );
}
