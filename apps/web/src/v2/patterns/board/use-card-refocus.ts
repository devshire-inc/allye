import { useCallback, useLayoutEffect, useRef, useState } from "react";

// Focus return of the desktop Board (ALY-70.3, ALY-70.11). Internal. A card that moved (keyboard drop) or
// came back (rejected move) is a new element in its list: it gets the keyboard focus back when it had it.
// The card normally mounts in the same commit (a virtualized list keeps it pinned meanwhile: `target`);
// if it is not there yet, it is tried once more, at the next change of `version` (the shown columns), then
// dropped; it is dropped at once when the card is gone from the board. It only takes a free focus: on
// the body (the card's old element left the document, so the browser parked the focus there) or already
// on the card. A focus the user moved elsewhere meanwhile is never taken back by a late refocus:
// a pending refocus also ends on any pointerdown after the request (the user clicked somewhere, the
// background included), when the document does not have the focus (another window is active) and when
// the board unmounts, so no pin lingers.

/** Attempts after the first one (at the next columns change) before the refocus is dropped. */
const RETRIES = 1;

export interface CardRefocus {
  /** The card waiting for its focus (pin it in a virtualized list), or null. */
  target: string | null;
  /** Asks to give the focus back to `cardId` once its element is mounted. */
  request: (cardId: string) => void;
}

export function useCardRefocus(
  find: (cardId: string) => HTMLElement | null,
  exists: (cardId: string) => boolean,
  version: unknown,
): CardRefocus {
  const [target, setTarget] = useState<string | null>(null);
  const findRef = useRef(find);
  const existsRef = useRef(exists);
  useLayoutEffect(() => {
    findRef.current = find;
    existsRef.current = exists;
  });
  const retries = useRef(0);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const request = useCallback((cardId: string) => {
    if (!mounted.current) return;
    retries.current = 0;
    setTarget(cardId);
  }, []);
  // A press anywhere after the request means the user moved on: the pending refocus ends.
  useLayoutEffect(() => {
    if (target === null) return undefined;
    const drop = () => setTarget(null);
    document.addEventListener("pointerdown", drop, true);
    return () => document.removeEventListener("pointerdown", drop, true);
  }, [target]);
  useLayoutEffect(() => {
    if (target === null) return;
    const node = findRef.current(target);
    const active = document.activeElement;
    const free = document.hasFocus() && (active === null || active === document.body || active === node);
    if (node && free) {
      if (active !== node) node.focus();
    } else if (!node && free && existsRef.current(target) && retries.current < RETRIES) {
      retries.current += 1;
      return;
    }
    setTarget(null);
  }, [target, version]);
  return { target, request };
}
