import { act, renderHook } from "@testing-library/react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { describe, expect, it, vi } from "vitest";

import { useGraphGestures } from "../use-graph-gestures";

// The gesture hook (internal) on its own (ALY-70.5): a pan in progress ends when the viewport stops
// accepting gestures (`enabled` turns false), so no listener outlives it. GraphViewport only disables gestures
// before its engine is ready, which cannot happen mid-gesture through its public props, hence this direct test.

function press(target: Element, x: number, y: number) {
  return { button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: y, target } as unknown as ReactPointerEvent<HTMLElement>;
}

function move(x: number, y: number) {
  const event = new MouseEvent("pointermove", { bubbles: true, clientX: x, clientY: y, buttons: 1 });
  Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "mouse" } });
  act(() => {
    window.dispatchEvent(event);
  });
}

describe("useGraphGestures", () => {
  it("ends the gesture in progress when it is disabled", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const handlers = { zoomAt: vi.fn(), panBy: vi.fn(), getZoom: () => 1 };
    const removed = vi.spyOn(window, "removeEventListener");
    const { result, rerender } = renderHook(({ enabled }) => useGraphGestures({ rootRef: { current: root }, surfaceRef: { current: root }, enabled, handlers }), {
      initialProps: { enabled: true },
    });
    act(() => result.current.onPointerDown(press(root, 100, 100)));
    move(140, 100);
    expect(handlers.panBy).toHaveBeenCalledTimes(1);
    expect(result.current.dragging).toBe(true);
    rerender({ enabled: false });
    expect(result.current.dragging).toBe(false);
    expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel", "blur"]));
    move(180, 100);
    expect(handlers.panBy).toHaveBeenCalledTimes(1);
    // Disabled: a press starts nothing.
    act(() => result.current.onPointerDown(press(root, 100, 100)));
    move(140, 100);
    expect(handlers.panBy).toHaveBeenCalledTimes(1);
    removed.mockRestore();
    root.remove();
  });
});
