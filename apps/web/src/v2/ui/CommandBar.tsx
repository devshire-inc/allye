import { forwardRef, useCallback, useEffect, useRef, type InputHTMLAttributes } from "react";

import { Input } from "./Input";

// CommandBar (ALY-69.1, AC-01). Prototype (AppNav.dc.html search button): 34px high, radius 10, mono 12px,
// bg r + b border, accent `>` prompt, muted "search…", "⌘K" hint (10px, b2 border, radius 4).
// Normalized: height 34 -> 32 (Input sm), radius 10 -> 8, hint padding 1px 5px -> 2px 4px.
// Built on Input; this file only adds the open/submit keyboard logic.

export interface CommandBarProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "size" | "type" | "value" | "defaultValue" | "onChange" | "onSubmit" | "dangerouslySetInnerHTML"
> {
  /** Fired once on a click on the bar or on Ctrl/Cmd+K. Never on programmatic focus. */
  onOpen?: () => void;
  /** Fired with the trimmed value on Enter (non-empty, not during IME composition). */
  onSubmit?: (value: string) => void;
  /** Text of the shortcut hint (decorative). */
  shortcutHint?: string;
}

// Shortcut ownership: with several bars mounted only the most recently mounted enabled one reacts
// (a disabled/readOnly bar never takes the shortcut from an earlier enabled bar).
interface Owner {
  field: () => HTMLInputElement | null;
}
const owners: Owner[] = [];
const usable = (o: Owner) => {
  const f = o.field();
  return !!f && !f.disabled && !f.readOnly;
};

const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

export const CommandBar = forwardRef<HTMLInputElement, CommandBarProps>(function CommandBar(
  { onOpen, onSubmit, placeholder = "search…", shortcutHint = "⌘K", className, onKeyDown, ...props },
  ref,
) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const openRef = useRef(onOpen);
  useEffect(() => {
    openRef.current = onOpen;
  });

  useEffect(() => {
    const me: Owner = { field: () => inputRef.current };
    owners.push(me);
    const onKey = (event: KeyboardEvent) => {
      if ([...owners].reverse().find(usable) !== me) return;
      if (event.defaultPrevented || event.repeat || event.shiftKey || event.altKey) return;
      const field = inputRef.current;
      if (!field || field.disabled || field.readOnly) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k") return;
      const target = event.target as Element | null;
      if (target instanceof Element && target !== inputRef.current && target.closest(EDITABLE)) return;
      event.preventDefault();
      inputRef.current?.focus();
      openRef.current?.();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const at = owners.indexOf(me);
      if (at >= 0) owners.splice(at, 1);
    };
  }, []);

  const setRef = useCallback(
    (node: HTMLInputElement | null) => {
      inputRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  return (
    <Input
      ref={setRef}
      type="text"
      size="sm"
      aria-label="Search"
      aria-keyshortcuts="Control+K Meta+K"
      placeholder={placeholder}
      {...props}
      wrapperClassName={["font-mono bg-ay-r border-ay-b text-ay-mr", className].filter(Boolean).join(" ")}
      leading={
        <span aria-hidden="true" className="text-ay-a">
          &gt;
        </span>
      }
      trailing={
        <span aria-hidden="true" className="rounded-ay-4 border border-ay-b2 px-ay-4 py-ay-2 text-ay-2xs">
          {shortcutHint}
        </span>
      }
      onWrapperClick={() => {
        const field = inputRef.current;
        if (field && !field.disabled && !field.readOnly) onOpen?.();
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key !== "Enter" || event.defaultPrevented || event.repeat) return;
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        const value = event.currentTarget.value.trim();
        if (value) onSubmit?.(value);
      }}
    />
  );
});
