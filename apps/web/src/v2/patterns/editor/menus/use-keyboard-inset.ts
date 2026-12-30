import { useEffect, useState } from "react";

// Bottom inset of the on-screen keyboard (ALY-136.4; AC-07, D-07), measured from `window.visualViewport`:
// inset = innerHeight - (offsetTop + height). The offsetTop term matters on iOS Safari, where the page scrolls when the
// keyboard opens: ignoring it would over-report the inset by the scroll offset. Self-contained on purpose (the v1
// `useKeyboardHeight` ignores anything below 150px, which is right for a spacer but wrong for a bar that must sit
// exactly on the keyboard; here every pixel counts and a browser bar change of a few pixels just moves the bar).
// No `visualViewport` (old browsers, jsdom, SSR) -> 0. Updates are coalesced into one animation frame.
// `visibleViewport()` (ALY-137.3) is the same measure as a box, for popups that must stay out from under the keyboard.

export interface VisibleBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const finite = (value: number | undefined, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/**
 * The part of the layout viewport the person sees, in the coordinates of `position: fixed` and `getBoundingClientRect`:
 * the visual viewport (`offsetTop`/`offsetLeft` and its size: an on-screen keyboard or a scrolled iOS page shrink it),
 * else the window.
 */
export function visibleViewport(): VisibleBox {
  const vv = window.visualViewport;
  const top = finite(vv?.offsetTop, 0);
  const left = finite(vv?.offsetLeft, 0);
  return { top, left, bottom: top + finite(vv?.height, window.innerHeight), right: left + finite(vv?.width, window.innerWidth) };
}

function readInset(): number {
  const vv = typeof window === "undefined" ? undefined : window.visualViewport;
  if (!vv) return 0;
  // Pinch-zoomed: the visual viewport is smaller than the layout viewport without any keyboard.
  if (vv.scale > 1) return 0;
  const bottom = window.innerHeight - visibleViewport().bottom;
  return bottom > 0 ? Math.round(bottom) : 0;
}

export function useKeyboardInset(enabled = true): number {
  const [inset, setInset] = useState(0);

  useEffect(() => {
    const vv = typeof window === "undefined" ? undefined : window.visualViewport;
    if (!enabled || !vv) {
      setInset(0);
      return undefined;
    }
    let frame = 0;
    const update = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setInset(readInset());
      });
    };
    setInset(readInset());
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [enabled]);

  return inset;
}
