import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import type { GraphPoint } from "./types";
import { PAN_THRESHOLD, TOUCH_PAN_THRESHOLD, wheelFactor } from "./zoom";

// Pointer and wheel gestures of GraphViewport (ALY-70.5, AC-07, BR-05). Internal. The viewport owns them, so the
// engine never double-handles (its own zoom/pan/drag is switched off by its adapter, and):
// - Wheel: a native non-passive listener in the capture phase on the root zooms around the pointer and stops the
//   event, so neither the page scrolls nor the engine sees it. ctrl+wheel is the trackpad pinch (zoom.ts).
// - Press (left button, touch or pen; not on the chrome) and move: a pan once the pointer moved PAN_THRESHOLD
//   (mouse, P-Tasks `panStart`) or TOUCH_PAN_THRESHOLD (touch, pen); two pointers pinch-zoom around their midpoint
//   and pan with it (M-Memories); when one finger lifts, the other keeps panning. Moves and releases are read on
//   window (the pointer may leave the viewport); the release listener runs in the capture phase so that, after a
//   drag released inside the viewport, the release never reaches the engine (force-graph fires its node click
//   from pointerup) and the click that follows is swallowed (capture listener on the root). Every press clears
//   that flag first (R-1: a touch pan emits no click, so a flag must never outlive the next press), and keyboard
//   clicks (`detail` 0) always pass. A drag released outside leaves the page its release.
// - A gesture whose release never arrives (released over another window, an alert, a lost capture) ends on a
//   mouse move with no button pressed, on window blur, and when the viewport disables gestures.
// Every listener is removed when the gesture ends and on unmount, mid-gesture included.

interface GestureHandlers {
  /** Zoom (clamped by the viewport) keeping `anchor` (surface pixels) in place; instant. */
  zoomAt: (k: number, anchor: GraphPoint) => void;
  panBy: (dx: number, dy: number) => void;
  getZoom: () => number;
}

interface Session {
  pointers: Map<number, GraphPoint>;
  /** Movement before the first pointer's press becomes a pan (its pointer type's threshold). */
  threshold: number;
  /** Pan: where the press started and the last applied position. */
  start: GraphPoint;
  last: GraphPoint;
  /** Pinch: distance and zoom at its start, last applied midpoint. */
  pinch: { distance: number; zoom: number; mid: GraphPoint } | null;
  moved: boolean;
  stop: () => void;
}

const midpoint = (a: GraphPoint, b: GraphPoint): GraphPoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: GraphPoint, b: GraphPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const clientPoint = (event: { clientX: number; clientY: number }): GraphPoint => ({ x: event.clientX, y: event.clientY });
/** A client point in the pixels of `surface` (the engine's box). */
function toSurface(surface: HTMLElement | null, point: GraphPoint): GraphPoint {
  const rect = surface?.getBoundingClientRect();
  return { x: point.x - (rect?.left ?? 0), y: point.y - (rect?.top ?? 0) };
}

export function useGraphGestures({
  rootRef,
  surfaceRef,
  enabled,
  handlers,
}: {
  rootRef: RefObject<HTMLElement | null>;
  surfaceRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  handlers: GestureHandlers;
}) {
  const [dragging, setDragging] = useState(false);
  const latest = useRef(handlers);
  useLayoutEffect(() => {
    latest.current = handlers;
  });
  const session = useRef<Session | null>(null);
  const swallowClick = useRef(false);

  // A layout effect: the listeners are on the root in the same commit that shows the engine (a passive effect
  // could leave a gap where the wheel scrolls the page, or the first wheel goes unhandled).
  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!enabled || !element) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const height = surfaceRef.current?.getBoundingClientRect().height ?? 0;
      const { zoomAt, getZoom } = latest.current;
      zoomAt(getZoom() * wheelFactor(event, height), toSurface(surfaceRef.current, clientPoint(event)));
    };
    const onClick = (event: MouseEvent) => {
      if (!swallowClick.current || event.detail === 0) return;
      swallowClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    };
    const wheelOptions = { capture: true, passive: false } as const;
    element.addEventListener("wheel", onWheel, wheelOptions);
    element.addEventListener("click", onClick, true);
    return () => {
      element.removeEventListener("wheel", onWheel, wheelOptions);
      element.removeEventListener("click", onClick, true);
    };
  }, [enabled, rootRef, surfaceRef]);

  // A gesture in progress at unmount, or when gestures are disabled: its window listeners go with it.
  useEffect(() => () => session.current?.stop(), []);
  useEffect(() => {
    if (!enabled) session.current?.stop();
  }, [enabled]);

  const onMove = (event: PointerEvent) => {
    const current = session.current;
    if (!current?.pointers.has(event.pointerId)) return;
    // A mouse moving with no button pressed: its release was never delivered here.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      current.stop();
      return;
    }
    current.pointers.set(event.pointerId, clientPoint(event));
    const { panBy, zoomAt } = latest.current;
    if (current.pinch && current.pointers.size >= 2) {
      const [a, b] = [...current.pointers.values()];
      const mid = midpoint(a, b);
      if (!current.moved) {
        current.moved = true;
        setDragging(true);
      }
      panBy(mid.x - current.pinch.mid.x, mid.y - current.pinch.mid.y);
      zoomAt((current.pinch.zoom * distance(a, b)) / Math.max(1, current.pinch.distance), toSurface(surfaceRef.current, mid));
      current.pinch.mid = mid;
      return;
    }
    const point = current.pointers.get(event.pointerId) as GraphPoint;
    if (!current.moved) {
      if (Math.abs(point.x - current.start.x) + Math.abs(point.y - current.start.y) < current.threshold) return;
      current.moved = true;
      setDragging(true);
    }
    panBy(point.x - current.last.x, point.y - current.last.y);
    current.last = point;
  };

  const onRelease = (event: PointerEvent) => {
    const current = session.current;
    if (!current?.pointers.has(event.pointerId)) return;
    current.pointers.delete(event.pointerId);
    const inside = event.target instanceof Node && !!rootRef.current?.contains(event.target);
    // The engine never sees the release of a drag (no click after drag), nor the click that follows.
    if (current.moved && inside) {
      event.stopPropagation();
      swallowClick.current = true;
    }
    if (current.pointers.size === 1) {
      const [rest] = [...current.pointers.values()];
      current.pinch = null;
      current.start = rest;
      current.last = rest;
      return;
    }
    if (current.pointers.size === 0) current.stop();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    // Any press starts a new click: a drag's own release and click always follow its own press, so a flag left
    // by an earlier drag (a touch pan emits no click) must never swallow this one (R-1).
    swallowClick.current = false;
    if (!enabled || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("[data-graph-chrome]")) return;
    const point = clientPoint(event);
    const current = session.current;
    if (current) {
      // A second finger: pinch (a third one is ignored).
      if (current.pointers.size >= 2) return;
      current.pointers.set(event.pointerId, point);
      const [a, b] = [...current.pointers.values()];
      current.pinch = { distance: distance(a, b), zoom: latest.current.getZoom(), mid: midpoint(a, b) };
      return;
    }
    const bubbleOptions = { capture: false } as const;
    const releaseOptions = { capture: true } as const;
    const onBlur = () => next.stop();
    const next: Session = {
      pointers: new Map([[event.pointerId, point]]),
      threshold: event.pointerType === "touch" || event.pointerType === "pen" ? TOUCH_PAN_THRESHOLD : PAN_THRESHOLD,
      start: point,
      last: point,
      pinch: null,
      moved: false,
      stop: () => {
        window.removeEventListener("pointermove", onMove, bubbleOptions);
        window.removeEventListener("pointerup", onRelease, releaseOptions);
        window.removeEventListener("pointercancel", onRelease, releaseOptions);
        window.removeEventListener("blur", onBlur, bubbleOptions);
        if (session.current === next) session.current = null;
        setDragging(false);
      },
    };
    session.current = next;
    window.addEventListener("pointermove", onMove, bubbleOptions);
    window.addEventListener("pointerup", onRelease, releaseOptions);
    window.addEventListener("pointercancel", onRelease, releaseOptions);
    window.addEventListener("blur", onBlur, bubbleOptions);
  };

  return { dragging, onPointerDown };
}
