import { useCallback, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

import { useLeaveGuard } from "@v2/patterns";

import { useAskDiscard } from "./MemoryDetail/draft";

// Unsaved-draft guard of the memories reader (ALY-127.8; AC-16, BR-05, D-25).
//  - The draft state lives HERE, above the URL-driven reader: the form reports `setDirty(dirty)` and the guard
//    keeps the flag in a ref (read synchronously) plus state (to register the listeners only while dirty).
//  - `guard(action)` runs `action` at once when clean; when dirty it asks Discard / Keep editing through
//    `useAskDiscard` and runs it only on Discard. Triggers arriving while a prompt is open are dropped (ask once).
//  - The leave mechanics (ALY-133.2) moved to the router-agnostic pattern hook `useLeaveGuard` (@v2/patterns);
//    this hook keeps the memories API and passes the router location as `locationKey`. As it was:
//  - Browser Back / Forward (popstate, BrowserRouter and HashRouter alike; no `useBlocker`, which needs a data
//    router): a CAPTURE listener swallows the first popstate so the router (and the form) never sees it, then
//    `history.go(+-1)` restores the draft's entry (never a raw pushState); that second popstate reaches the
//    router, which resyncs. Discard waits for the restore and then repeats the user's navigation.
//  - `beforeunload` (reload, tab close) is registered only while dirty; the browser shows its own prompt.
//  - `discardEpoch` increments on every Discard so the reader drops its draft state.
//  - Restore distance is exact (`index - now`, history.state.idx of the router): a multi-step Back restores with
//    go(n). The restoring popstate is recognised by landing on the draft's index; a latch timer (armed when the
//    popstate is swallowed, cleared on cleanup) means a restore that never arrives cannot swallow a later Back.
//    The draft's index follows the router location, so unguarded pushes while dirty (filters, search) stay right.
// BROWSER FLOOR: the swallow relies on a capture listener on `window` firing BEFORE the router's bubble listener
// on the same target (at-target ordering of the DOM spec: Chrome >= 89, Firefox >= 91, Safari >= 14, jsdom). On an
// older engine the router would see the first popstate; the draft (edit) survives but a create form could unmount.
// Known gap (spec): shell links and the palette leave without asking.

export interface DiscardGuard {
  /** Report the draft state (idempotent). */
  setDirty: (dirty: boolean) => void;
  /** Run `action` now when clean; else ask first and run it on Discard only. */
  guard: (action: () => void) => void;
  /** Changes on every Discard. */
  discardEpoch: number;
}

export function useDiscardGuard(): DiscardGuard {
  const ask = useAskDiscard();
  const location = useLocation();
  const dirtyRef = useRef(false);
  const [dirty, setDirtyState] = useState(false);
  const [discardEpoch, setEpoch] = useState(0);

  const setDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirtyState(next);
  }, []);

  const discard = useCallback(() => {
    dirtyRef.current = false;
    setDirtyState(false);
    setEpoch((n) => n + 1);
  }, []);

  // Back / Forward, in-app link clicks and beforeunload live in the pattern hook; the router location
  // keeps its history index current across unguarded pushes (filters, search) while dirty.
  const { confirmLeave } = useLeaveGuard(dirty, { confirm: ask, onDiscard: discard, locationKey: location });

  const guard = useCallback(
    (action: () => void) => {
      if (!dirtyRef.current) {
        action();
        return;
      }
      void confirmLeave()?.then((ok) => {
        if (!ok) return;
        discard();
        action();
      });
    },
    [confirmLeave, discard],
  );

  return { setDirty, guard, discardEpoch };
}
