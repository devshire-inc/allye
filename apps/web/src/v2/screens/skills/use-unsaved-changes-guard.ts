import { useCallback, useContext, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { UNSAFE_NavigationContext } from "react-router-dom";
import type { To } from "react-router-dom";

import { useLeaveGuard } from "@v2/patterns";
import { useConfirm } from "@v2/ui";

// Unsaved-changes guard of the Skills workspace (ALY-75.6; ALY-133.5, AC-07, BR-06). The
// router's navigator (push, replace, go) is patched while the hook is mounted, so a programmatic or `Link`
// navigation to a target outside the workspace asks first, and a pending mutation swallows every navigation without
// a dialog. Browser Back / Forward, in-app link clicks and `beforeunload` while dirty are the router-agnostic
// `useLeaveGuard` of the Document pattern (one prompt at a time, shared with the navigator patch); the only popstate
// and beforeunload code kept here is for a pending mutation that is not dirty (restore, trash), which the leave guard
// does not know. Targets for which `isInternalTarget` is true (the workspace's own routes) are never blocked.

export interface UnsavedChangesGuardOptions {
  /** True when leaving would lose edits. Read at call time (a ref-backed getter is fine). */
  isDirty: () => boolean;
  /** True while a save, restore or trash runs: navigation is swallowed without a dialog. */
  isMutating: () => boolean;
  /** True for a target inside the workspace (never blocked). `basename` is the router's. Default: none. */
  isInternalTarget?: (to: To, basename: string) => boolean;
  /** Runs after the user confirmed, before the blocked action proceeds: drop the draft here. */
  onDiscard: () => void;
  /** The same dirtiness as `isDirty`, read at render: it arms the leave guard (Back / Forward, link clicks, beforeunload). */
  dirty: boolean;
  /** A save, restore or trash is pending (read at render): the leave guard is disarmed, the mutation swallow below owns Back and links. */
  mutating?: boolean;
  /** Changes when the router lands on a new entry (the leave guard re-reads the history index). */
  locationKey?: unknown;
}

export interface UnsavedChangesGuard {
  /** Asks "Discard changes?"; on confirm runs `onDiscard`, then `proceed`. */
  requestDiscard: (proceed: () => void) => void;
  /** Nothing would be lost by leaving right now. */
  canDiscard: () => boolean;
}

export const DISCARD_CHANGES_CONFIRM = {
  title: "Discard changes?",
  description: "You have unsaved changes. If you leave now they will be lost.",
  confirmLabel: "Discard changes",
  cancelLabel: "Keep editing",
  tone: "danger",
} as const;

/** True when `to` is `<basename>/skills` or below (the Skills workspace routes). */
export function targetsSkillsWorkspace(to: To, basename: string): boolean {
  const pathname = typeof to === "string" ? to.split(/[?#]/, 1)[0] : to.pathname;
  const workspacePath = `${basename.replace(/\/$/, "")}/skills`;
  return pathname === workspacePath || pathname?.startsWith(`${workspacePath}/`) === true;
}

function browserHistoryIndex(): number | null {
  if (typeof window === "undefined") return null;
  const state = window.history.state as unknown;
  if (!state || typeof state !== "object" || !("idx" in state)) return null;
  const index = (state as Record<string, unknown>).idx;
  return typeof index === "number" ? index : null;
}

export function useUnsavedChangesGuard(options: UnsavedChangesGuardOptions): UnsavedChangesGuard {
  const confirm = useConfirm();
  const { navigator, basename } = useContext(UNSAFE_NavigationContext);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  const mountedRef = useRef(true);
  const historyIndexRef = useRef<number | null>(browserHistoryIndex());
  const permittedPopRef = useRef(false);

  // Declared BEFORE the leave guard: its mutation listeners register first at mount, so a pending mutation
  // swallows a Back before the leave guard (which re-registers whenever `dirty` flips) can ask.
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const nextIndex = browserHistoryIndex();
      if (permittedPopRef.current) {
        permittedPopRef.current = false;
        historyIndexRef.current = nextIndex;
        return;
      }
      if (!optionsRef.current.isMutating()) {
        historyIndexRef.current = nextIndex;
        return;
      }
      // Undo the browser navigation without a dialog while a mutation is pending.
      event.stopImmediatePropagation();
      const currentIndex = historyIndexRef.current;
      const reversal = currentIndex !== null && nextIndex !== null ? currentIndex - nextIndex : 1;
      permittedPopRef.current = true;
      window.history.go(reversal === 0 ? 1 : reversal);
    };
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!optionsRef.current.isMutating()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("popstate", handlePopState, true);
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("popstate", handlePopState, true);
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, []);

  const leave = useLeaveGuard(options.dirty && !options.mutating, {
    confirm: () => confirmRef.current(DISCARD_CHANGES_CONFIRM),
    // Synchronous re-render: the leave guard must see `dirty` false before the repeated navigation lands.
    onDiscard: () => flushSync(() => optionsRef.current.onDiscard()),
    locationKey: options.locationKey,
  });
  const confirmLeaveRef = useRef(leave.confirmLeave);
  confirmLeaveRef.current = leave.confirmLeave;

  const canDiscard = useCallback(() => !optionsRef.current.isDirty(), []);
  const requestDiscard = useCallback((proceed: () => void) => {
    const asked = confirmLeaveRef.current();
    if (!asked) return;
    void asked.then((ok) => {
      if (!ok || !mountedRef.current) return;
      flushSync(() => optionsRef.current.onDiscard());
      proceed();
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const originalPush = navigator.push;
    const originalReplace = navigator.replace;
    const originalGo = navigator.go;
    const internal = (to: To) => optionsRef.current.isInternalTarget?.(to, basename) === true;

    navigator.push = (to, state, opts) => {
      if (!internal(to)) {
        if (optionsRef.current.isMutating()) return;
        if (!canDiscard()) {
          requestDiscard(() => navigator.push(to, state, opts));
          return;
        }
      }
      originalPush(to, state, opts);
      historyIndexRef.current = browserHistoryIndex();
    };
    navigator.replace = (to, state, opts) => {
      if (!internal(to)) {
        if (optionsRef.current.isMutating()) return;
        if (!canDiscard()) {
          requestDiscard(() => navigator.replace(to, state, opts));
          return;
        }
      }
      originalReplace(to, state, opts);
      historyIndexRef.current = browserHistoryIndex();
    };
    navigator.go = (delta) => {
      if (optionsRef.current.isMutating()) return;
      if (!canDiscard()) {
        requestDiscard(() => navigator.go(delta));
        return;
      }
      permittedPopRef.current = true;
      originalGo(delta);
    };
    return () => {
      navigator.push = originalPush;
      navigator.replace = originalReplace;
      navigator.go = originalGo;
    };
  }, [basename, canDiscard, navigator, requestDiscard]);

  return { requestDiscard, canDiscard };
}
