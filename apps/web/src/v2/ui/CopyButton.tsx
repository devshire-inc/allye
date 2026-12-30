import { forwardRef, useCallback, useEffect, useRef, useState } from "react";

import { PixelIcon } from "@v2/assets";

import { cn } from "./cn";
import { notifyError } from "./errors/notify-error";
import { FOCUS_RING } from "./focus";

// CopyButton (ALY-254.1, AC-15, AC-30, D-13): writes `text` verbatim to the clipboard. The "text" variant
// shows the copy glyph and "copy" (or `visibleLabel` with the link glyph, the phone copy link) and, for
// COPY_FEEDBACK_MS after a successful write, the check glyph and "copied ✓" in the accent colour; the
// "icon" variant swaps its glyph for a check. Each button owns one polite live region that announces
// "Copied" (the visible label is not enough for a screen reader once it changes). A failed write goes
// through notifyError (operation "copy"), keeps the label and does not fire onCopied.
// Canvas (CaA-Desk / CaA-Phone): 26 high, px 9, radius 7, bg p, border b2, mono 11, glyph 11, gap 6. Normalized: glyph 11 -> 12 (PixelIconSize), px 9 ->
// px-ay-8, radius 7 -> rounded-ay-8 (spacing and radius scales).

export const COPY_FEEDBACK_MS = 2000;

const GLYPH = 12 as const; // canvas 11 -> nearest PixelIcon size

export interface CopyButtonProps {
  /** Written verbatim to navigator.clipboard.writeText. */
  text: string;
  /** Accessible name ("Copy command", "Copy link"); default "Copy". */
  label?: string;
  /** text: glyph + visible label, "copied ✓" with the check glyph while copied; icon: glyph only. */
  variant?: "text" | "icon";
  /** Visible label of the text variant (default "copy"); the accessible name stays `label`. */
  visibleLabel?: string;
  /** Glyph shown before the label and in the icon variant (default copy; the phone link button uses link). */
  icon?: "copy" | "link";
  /** Fired once per successful write. */
  onCopied?: () => void;
  className?: string;
}

export const CopyButton = forwardRef<HTMLButtonElement, CopyButtonProps>(function CopyButton(
  { text, label = "Copy", variant = "text", visibleLabel = "copy", icon = "copy", onCopied, className },
  ref,
) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (cause) {
      if (mounted.current) notifyError(cause, { operation: "copy" });
      return;
    }
    // A write that settles after unmount changes nothing: no state, no timer, no onCopied.
    if (!mounted.current) return;
    clearTimeout(timer.current);
    setCopied(true);
    timer.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    onCopied?.();
  }, [text, onCopied]);

  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        onClick={() => void copy()}
        className={cn(
          "inline-flex h-ay-connect-copy shrink-0 cursor-pointer items-center justify-center gap-ay-6 rounded-ay-8 border border-ay-b2 bg-ay-p font-mono text-ay-xs",
          variant === "icon" ? "w-ay-connect-copy px-ay-0" : "px-ay-8",
          copied ? "text-ay-a" : "text-ay-t2 hover:text-ay-t",
          FOCUS_RING,
          className,
        )}
      >
        <PixelIcon name={copied ? "check" : icon} size={GLYPH} />
        {variant === "icon" ? null : copied ? "copied ✓" : visibleLabel}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
});
