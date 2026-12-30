import { act } from "@testing-library/react";
import { useEffect } from "react";
import { vi } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import type { GraphAdapter, GraphEngine, GraphSurfaceProps } from "../types";

// Test helpers of the graph pattern (not a test file): a fake adapter whose engine is a plain DOM surface
// (jsdom has no canvas and no layout), the md answer of matchMedia, and a fixed surface geometry.

export interface FakeEngine {
  adapter: GraphAdapter<string> & {
    load: ReturnType<typeof vi.fn>;
    fit: ReturnType<typeof vi.fn>;
    zoomTo: ReturnType<typeof vi.fn>;
    center: ReturnType<typeof vi.fn>;
    panBy: ReturnType<typeof vi.fn>;
  };
  /** Rendered surfaces, in render order (their props). */
  renders: GraphSurfaceProps<string>[];
  /** Times the surface mounted (a remount would reset the engine). */
  mounts: () => number;
  /** The engine reports a zoom it picked itself (fit, initial view). */
  report(k: number): void;
  /** A native `pointerup` reached the engine's node (it would fire an engine click). */
  releases: ReturnType<typeof vi.fn>;
  /** A click reached the node's own handler. */
  clicks: ReturnType<typeof vi.fn>;
}

export const FAKE_MARKER = "fake-engine-marker";

/** A fake adapter; `load` resolves to the engine unless `loadImpl` is given. */
export function fakeEngine(loadImpl?: () => Promise<GraphEngine<string>>): FakeEngine {
  const renders: GraphSurfaceProps<string>[] = [];
  let mounts = 0;
  const releases = vi.fn();
  const clicks = vi.fn();
  function Surface(props: GraphSurfaceProps<string>) {
    renders.push(props);
    useEffect(() => {
      mounts += 1;
    }, []);
    return (
      <div data-testid="engine">
        <span>{props.data}</span>
        <button
          type="button"
          data-testid="node"
          ref={(node) => {
            if (!node) return undefined;
            // A native listener, as an engine registers on its own element (jsdom has no onpointerup handler).
            node.addEventListener("pointerup", releases);
            return () => node.removeEventListener("pointerup", releases);
          }}
          onClick={clicks}
        >
          node
        </button>
      </div>
    );
  }
  const engine: GraphEngine<string> = { Surface, marker: FAKE_MARKER };
  const adapter = {
    load: vi.fn(loadImpl ?? (() => Promise.resolve(engine))),
    fit: vi.fn(),
    zoomTo: vi.fn(),
    center: vi.fn(),
    panBy: vi.fn(),
  };
  return {
    adapter,
    renders,
    mounts: () => mounts,
    releases,
    clicks,
    report(k) {
      act(() => renders[renders.length - 1].onZoomChange(k));
    },
  };
}

/** Answers the md breakpoint for `layout` (jsdom's default matchMedia matches nothing: mobile). */
export function installLayout(layout: "desktop" | "mobile"): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? layout === "desktop" : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

/** Where installGeometry puts every element: surface pixels are client pixels minus this offset. */
export const SURFACE_OFFSET = { x: 40, y: 30 };

/** Every element is an 800 x 600 box at SURFACE_OFFSET (so anchors must be converted to surface pixels). */
export function installGeometry(): () => void {
  const { x, y } = SURFACE_OFFSET;
  const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x,
    y,
    left: x,
    top: y,
    right: x + 800,
    bottom: y + 600,
    width: 800,
    height: 600,
    toJSON: () => ({}),
  } as DOMRect);
  return () => spy.mockRestore();
}

/** A client point as surface pixels under installGeometry. */
export const surfacePoint = (client: { x: number; y: number }) => ({ x: client.x - SURFACE_OFFSET.x, y: client.y - SURFACE_OFFSET.y });

/** jsdom has no PointerEvent: a MouseEvent carrying the pointer fields the viewport reads. */
export function pointer(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  target: EventTarget,
  at: { x: number; y: number },
  {
    id = 1,
    button = 0,
    pointerType = "mouse",
    // Pressed while down and moving (a mouse move with buttons 0 means the release was never delivered).
    buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0,
  }: { id?: number; button?: number; pointerType?: string; buttons?: number } = {},
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button, buttons });
  Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: pointerType }, isPrimary: { value: id === 1 } });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** A wheel event at `at` (client coordinates); returns it, so callers can read `defaultPrevented`. */
export function wheel(target: EventTarget, at: { x: number; y: number }, init: WheelEventInit) {
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
