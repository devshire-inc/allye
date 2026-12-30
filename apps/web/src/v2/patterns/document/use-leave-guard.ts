import { useCallback, useEffect, useRef } from "react";

import { registerLeaveGuard } from "./leave-registry";

// Router-agnostic leave guard of the editing patterns (ALY-133.2; AC-07, BR-06, D-07), extracted from the
// memories discard guard (ALY-127.8). While `dirty`:
//  - Back / Forward: a CAPTURE `popstate` listener swallows the first popstate so the router and the form never
//    see it, then `history.go(+-n)` restores the draft's entry (never a raw pushState); the restoring popstate
//    reaches the router, which resyncs. On Discard the user's navigation is repeated once the restore landed.
//    No `useBlocker` (it needs a data router): works with BrowserRouter and HashRouter alike.
//  - A CAPTURE click listener on same-origin in-app anchors prevents the click, asks, and on Discard repeats it
//    once (`anchor.click()` with a bypass flag) so the router's own link handling performs the navigation.
//    Ignored: modified / auxiliary clicks, target other than _self, download, non-http(s), cross-origin,
//    hash-only links on the same page and clicks already defaultPrevented.
//  - `beforeunload` (reload, tab close) shows the browser prompt.
// `onDiscard` MUST make the caller's `dirty` false (the guard also clears its own flag at once so the repeated
// navigation is not guarded again, but a parent that stays dirty would re-arm on the next render).
// Replay caveats: other onClick handlers of the anchor run twice (once prevented, once for real); if the draft
// turned clean while the prompt was open, Discard still calls onDiscard and repeats the navigation.
// Nothing is registered while clean. One prompt at a time (a trigger arriving while one is open is dropped).
// Index tracking: the draft's history entry is `history.state.idx` (written by react-router), read when the
// guard turns on and again whenever `locationKey` changes (pass the router location so unguarded pushes while
// dirty, such as filters, keep the restore distance exact); without an idx a Back restores with go(1).
// BROWSER FLOOR: the swallow needs a capture listener on `window` to fire before the router's bubble listener
// (Chrome >= 89, Firefox >= 91, Safari >= 14, jsdom).
// Programmatic navigation (navigate(), the Cmd+K palette, a notification tap) asks through `runGuarded` /
// `confirmProgrammaticLeave` of ./leave-registry: while dirty this guard registers there, with the same discard.

const RESTORE_TIMEOUT_MS = 1000;

export interface LeaveGuardOptions {
  /** Ask "Discard / Keep editing"; resolves true to leave. */
  confirm: () => Promise<boolean>;
  /** Runs when the user chooses Discard, before the navigation is repeated. */
  onDiscard?: () => void;
  /** Opaque value that changes when the router lands on a new entry (re-reads the history index). */
  locationKey?: unknown;
}

export interface LeaveGuard {
  /** Ask once: null when a prompt is already open. Does not call `onDiscard`. */
  confirmLeave: () => Promise<boolean> | null;
}

function historyIndex(): number | null {
  const idx = (window.history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === "number" ? idx : null;
}

interface Latch {
  settled: Promise<void>;
  settle: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The in-app anchor a click would navigate away through, or null when the click is not a leave. */
function leavingAnchor(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const target = event.target instanceof Element ? event.target : null;
  // HTML anchors only: an SVG <a> has no click() and an SVGAnimatedString href.
  const anchor = target?.closest("a[href]") ?? null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute("download")) return null;
  const frame = anchor.getAttribute("target");
  if (frame && frame !== "_self") return null;
  const raw = anchor.getAttribute("href") ?? "";
  if (raw === "#") return null;
  let url: URL;
  try {
    url = new URL(raw, window.location.href);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.origin !== window.location.origin) return null;
  // Hash-only: "#section" is an in-page jump (ignored), but "#/route" and "#!/route" are HashRouter paths (a leave).
  if (raw.startsWith("#") && !raw.startsWith("#/") && !raw.startsWith("#!/")) return null;
  if (!raw.startsWith("#") && url.hash && url.pathname === window.location.pathname && url.search === window.location.search) {
    return null;
  }
  return anchor;
}

export function useLeaveGuard(dirty: boolean, options: LeaveGuardOptions): LeaveGuard {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const pending = useRef<Promise<boolean> | null>(null);
  const indexRef = useRef<number | null>(null);
  const { locationKey } = options;

  const confirmLeave = useCallback((): Promise<boolean> | null => {
    if (pending.current) return null;
    const asked = optionsRef.current.confirm().finally(() => {
      pending.current = null;
    });
    pending.current = asked;
    return asked;
  }, []);

  useEffect(() => {
    if (dirty) indexRef.current = historyIndex();
  }, [dirty, locationKey]);

  useEffect(() => {
    if (!dirty) return;
    let disposed = false;
    let bypass = false;
    let latch: Latch | null = null;
    let settledLast: Promise<void> = Promise.resolve();
    let userDelta = -1;

    const discard = () => {
      dirtyRef.current = false; // synchronous: the repeated navigation must not be guarded again
      optionsRef.current.onDiscard?.();
    };

    const arm = (): Latch => {
      let settle = () => undefined as void;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const armed: Latch = {
        settled,
        settle,
        timer: setTimeout(() => {
          if (latch === armed) latch = null;
          settle();
        }, RESTORE_TIMEOUT_MS),
      };
      settledLast = settled;
      return armed;
    };

    const onPopState = (event: PopStateEvent) => {
      const index = indexRef.current;
      const now = historyIndex();
      if (latch && (index === null || now === index)) {
        clearTimeout(latch.timer);
        latch.settle();
        latch = null;
        return;
      }
      if (!dirtyRef.current) return;
      event.stopImmediatePropagation();
      const known = index !== null && now !== null && index !== now;
      const restore = known ? index - now : 1;
      userDelta = -restore;
      if (latch) clearTimeout(latch.timer);
      latch = arm();
      window.history.go(restore);
      const asked = confirmLeave();
      if (!asked) return;
      void asked.then(async (ok) => {
        if (!ok) return;
        await settledLast;
        if (disposed) return;
        discard();
        window.history.go(userDelta);
      });
    };

    const onClick = (event: MouseEvent) => {
      if (bypass || !dirtyRef.current) return;
      const anchor = leavingAnchor(event);
      if (!anchor) return;
      event.preventDefault();
      const asked = confirmLeave();
      if (!asked) return;
      void asked.then((ok) => {
        if (!ok || disposed) return;
        // The anchor may have been unmounted while the prompt was open (a re-render): then the router already
        // moved or the link is gone, and replaying a detached click is a no-op; never fall back to a native load.
        if (!anchor.isConnected) {
          discard();
          return;
        }
        discard();
        bypass = true;
        try {
          anchor.click();
        } finally {
          bypass = false;
        }
      });
    };

    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };

    const unregister = registerLeaveGuard({ isDirty: () => dirtyRef.current, confirmLeave, discard });

    window.addEventListener("popstate", onPopState, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      disposed = true;
      unregister();
      if (latch) clearTimeout(latch.timer);
      latch = null;
      window.removeEventListener("popstate", onPopState, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [dirty, confirmLeave]);

  return { confirmLeave };
}
