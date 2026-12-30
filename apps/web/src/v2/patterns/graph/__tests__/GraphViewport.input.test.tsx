import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GraphViewport } from "@v2/patterns";

import { fakeEngine, installGeometry, installLayout, pointer, surfacePoint, wheel } from "./harness";

// GraphViewport input (ALY-70.5, AC-07, BR-05): the viewport owns wheel / ctrl-wheel (trackpad pinch) zoom around
// the pointer, drag pan past 3px, two-finger pinch, and the `+` `-` `0` keys while it (or something inside it) has
// focus. The engine never double-handles: wheel events stop at the viewport (capture phase), and the release and
// the click that end a drag never reach the engine. jsdom has no layout: every element is an 800 x 600 box at
// (40, 30), so anchors are client points minus that offset (surface pixels).

let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [installLayout("desktop"), installGeometry()];
});
afterEach(() => {
  for (const undo of restore) undo();
  vi.restoreAllMocks();
});

async function renderViewport() {
  const fake = fakeEngine();
  const view = render(
    <>
      <button type="button">outside</button>
      <GraphViewport adapter={fake.adapter} data="graph" />
    </>,
  );
  await screen.findByTestId("engine");
  return { fake, view, region: screen.getByRole("region"), node: screen.getByTestId("node") };
}

const pill = () => document.querySelector<HTMLElement>('[data-part="info"]')!;

describe("GraphViewport keyboard", () => {
  it("zooms with + / = and -, resets with 0, only while focus is inside the viewport", async () => {
    const { fake, region, node } = await renderViewport();
    fireEvent.keyDown(screen.getByRole("button", { name: "outside" }), { key: "+" });
    fireEvent.keyDown(document.body, { key: "+" });
    expect(fake.adapter.zoomTo).not.toHaveBeenCalled();

    region.focus();
    expect(fireEvent.keyDown(region, { key: "+" })).toBe(false);
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1.2, { animate: true });
    fireEvent.keyDown(region, { key: "=" });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1.44, { animate: true });
    // From a focused element inside the viewport (an engine node) too.
    node.focus();
    fireEvent.keyDown(node, { key: "-" });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1.2, { animate: true });
    fireEvent.keyDown(region, { key: "0" });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1, { animate: true });
    expect(fake.adapter.center).toHaveBeenCalledTimes(1);
    expect(pill()).toHaveTextContent("100%");
  });

  it("leaves browser shortcuts, other keys and typing alone", async () => {
    const { fake, region } = await renderViewport();
    region.focus();
    for (const init of [{ key: "+", ctrlKey: true }, { key: "-", metaKey: true }, { key: "0", altKey: true }, { key: "a" }, { key: "Enter" }]) {
      expect(fireEvent.keyDown(region, init), JSON.stringify(init)).toBe(true);
    }
    const input = document.createElement("input");
    region.appendChild(input);
    fireEvent.keyDown(input, { key: "+" });
    expect(fake.adapter.zoomTo).not.toHaveBeenCalled();
    expect(fake.adapter.center).not.toHaveBeenCalled();
    input.remove();
  });
});

describe("GraphViewport wheel", () => {
  it("zooms around the pointer, instantly, and keeps the page and the engine from handling the wheel", async () => {
    const { fake, node } = await renderViewport();
    const engineWheel = vi.fn();
    node.addEventListener("wheel", engineWheel);
    const event = wheel(node, { x: 100, y: 50 }, { deltaY: -100 });
    expect(event.defaultPrevented).toBe(true);
    expect(engineWheel).not.toHaveBeenCalled();
    const k = Math.round(Math.exp(100 * 0.0015) * 1000) / 1000;
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(k, { anchor: { x: 60, y: 20 } });
    expect(surfacePoint({ x: 100, y: 50 })).toEqual({ x: 60, y: 20 });
    expect(pill()).toHaveTextContent(`${Math.round(k * 100)}%`);
    wheel(node, { x: 10, y: 10 }, { deltaY: 100 });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1, { anchor: surfacePoint({ x: 10, y: 10 }) });
  });

  it("treats ctrl+wheel as the trackpad pinch (10x) and converts line deltas to pixels", async () => {
    const { fake, node } = await renderViewport();
    wheel(node, { x: 0, y: 0 }, { deltaY: -10, ctrlKey: true });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(Math.round(Math.exp(10 * 0.0015 * 10) * 1000) / 1000, {
      anchor: surfacePoint({ x: 0, y: 0 }),
    });
    wheel(node, { x: 0, y: 0 }, { deltaY: 3, deltaMode: 1 });
    const before = Math.round(Math.exp(10 * 0.0015 * 10) * 1000) / 1000;
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(Math.round(before * Math.exp(-3 * 16 * 0.0015) * 1000) / 1000, {
      anchor: surfacePoint({ x: 0, y: 0 }),
    });
  });

  it("clamps the wheel zoom and asks nothing at the bound", async () => {
    const { fake, node } = await renderViewport();
    wheel(node, { x: 0, y: 0 }, { deltaY: -5000 });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(2.5, { anchor: surfacePoint({ x: 0, y: 0 }) });
    wheel(node, { x: 0, y: 0 }, { deltaY: -5000 });
    expect(fake.adapter.zoomTo).toHaveBeenCalledTimes(1);
  });
});

describe("GraphViewport drag pan", () => {
  it("pans past 3px with the pointer's movement, from the press point", async () => {
    const { fake, node, region } = await renderViewport();
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 101, y: 101 });
    expect(fake.adapter.panBy).not.toHaveBeenCalled();
    expect(region.className).not.toContain("cursor-grabbing");
    pointer("pointermove", window, { x: 102, y: 101 });
    expect(fake.adapter.panBy).toHaveBeenLastCalledWith(2, 1);
    expect(region.className).toContain("cursor-grabbing");
    pointer("pointermove", window, { x: 112, y: 96 });
    expect(fake.adapter.panBy).toHaveBeenLastCalledWith(10, -5);
    pointer("pointerup", node, { x: 112, y: 96 });
    pointer("pointermove", window, { x: 200, y: 200 });
    expect(fake.adapter.panBy).toHaveBeenCalledTimes(2);
    expect(region.className).toContain("cursor-grab");
    expect(region.className).not.toContain("cursor-grabbing");
  });

  it("never lets the engine see the release or the click that end a drag; a plain press stays a click", async () => {
    const { fake, node } = await renderViewport();
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 140, y: 100 });
    pointer("pointerup", node, { x: 140, y: 100 });
    fireEvent.click(node, { detail: 1 });
    expect(fake.releases).not.toHaveBeenCalled();
    expect(fake.clicks).not.toHaveBeenCalled();
    // A press without movement reaches the engine (its release and its click).
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 101, y: 101 });
    pointer("pointerup", node, { x: 101, y: 101 });
    fireEvent.click(node, { detail: 1 });
    expect(fake.releases).toHaveBeenCalledTimes(1);
    expect(fake.clicks).toHaveBeenCalledTimes(1);
  });

  it("a touch pan (no click follows it) swallows nothing: the next tap on a control works (R-1)", async () => {
    const { fake, node } = await renderViewport();
    const touch = { pointerType: "touch" };
    pointer("pointerdown", node, { x: 100, y: 100 }, touch);
    pointer("pointermove", window, { x: 160, y: 100 }, touch);
    pointer("pointerup", node, { x: 160, y: 100 }, touch);
    expect(fake.adapter.panBy).toHaveBeenCalled();
    // Touch pans emit no click; the next tap is on the Fit control (chrome: no pan starts there).
    const fit = screen.getByRole("button", { name: "Fit" });
    pointer("pointerdown", fit, { x: 20, y: 500 }, touch);
    pointer("pointerup", fit, { x: 20, y: 500 }, touch);
    fireEvent.click(fit, { detail: 1 });
    expect(fake.adapter.fit).toHaveBeenCalledTimes(1);
  });

  it("a touch pan inside, then a keyboard click (detail 0) on a node: the click goes through", async () => {
    const { fake, node } = await renderViewport();
    const touch = { pointerType: "touch" };
    pointer("pointerdown", node, { x: 100, y: 100 }, touch);
    pointer("pointermove", window, { x: 160, y: 100 }, touch);
    pointer("pointerup", node, { x: 160, y: 100 }, touch);
    fireEvent.click(node, { detail: 0 });
    expect(fake.clicks).toHaveBeenCalledTimes(1);
  });

  it("a mouse drag released outside leaves the page its release and swallows nothing: a later tap on a control works", async () => {
    const { fake, node } = await renderViewport();
    const outside = vi.fn();
    document.body.addEventListener("pointerup", outside);
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 160, y: 100 });
    pointer("pointerup", document.body, { x: 900, y: 100 });
    expect(outside).toHaveBeenCalledTimes(1);
    document.body.removeEventListener("pointerup", outside);
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    pointer("pointerdown", zoomIn, { x: 20, y: 400 });
    pointer("pointerup", zoomIn, { x: 20, y: 400 });
    fireEvent.click(zoomIn, { detail: 1 });
    expect(fake.adapter.zoomTo).toHaveBeenCalledTimes(1);
  });

  it("touch and pen need 10px before a press becomes a pan (a finger wobbles); the mouse needs 3px", async () => {
    const { fake, node } = await renderViewport();
    for (const pointerType of ["touch", "pen"]) {
      fake.adapter.panBy.mockClear();
      pointer("pointerdown", node, { x: 100, y: 100 }, { pointerType });
      pointer("pointermove", window, { x: 105, y: 104 }, { pointerType });
      expect(fake.adapter.panBy, pointerType).not.toHaveBeenCalled();
      pointer("pointermove", window, { x: 106, y: 104 }, { pointerType });
      expect(fake.adapter.panBy, pointerType).toHaveBeenLastCalledWith(6, 4);
      pointer("pointerup", node, { x: 106, y: 104 }, { pointerType });
    }
    // A touch press that wobbles under 10px stays a tap: its release and click reach the engine.
    fake.releases.mockClear();
    pointer("pointerdown", node, { x: 100, y: 100 }, { pointerType: "touch" });
    pointer("pointermove", window, { x: 106, y: 102 }, { pointerType: "touch" });
    pointer("pointerup", node, { x: 106, y: 102 }, { pointerType: "touch" });
    fireEvent.click(node, { detail: 1 });
    expect(fake.releases).toHaveBeenCalledTimes(1);
    expect(fake.clicks).toHaveBeenCalledTimes(1);
  });

  it("ends a pan whose release never arrives: on a mouse move without buttons", async () => {
    const { fake, node, region } = await renderViewport();
    const removed = vi.spyOn(window, "removeEventListener");
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 160, y: 100 });
    expect(region.className).toContain("cursor-grabbing");
    // The pointerup went to another window (or an alert stole it): the next move has no button pressed.
    pointer("pointermove", window, { x: 170, y: 100 }, { buttons: 0 });
    expect(fake.adapter.panBy).toHaveBeenCalledTimes(1);
    expect(region.className).not.toContain("cursor-grabbing");
    expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel", "blur"]));
    pointer("pointermove", window, { x: 200, y: 100 });
    expect(fake.adapter.panBy).toHaveBeenCalledTimes(1);
    // A new press pans again.
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 120, y: 100 });
    expect(fake.adapter.panBy).toHaveBeenCalledTimes(2);
  });

  it("ends a pan when the window loses focus", async () => {
    const { fake, node, region } = await renderViewport();
    pointer("pointerdown", node, { x: 100, y: 100 }, { pointerType: "touch" });
    pointer("pointermove", window, { x: 160, y: 100 }, { pointerType: "touch" });
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(region.className).not.toContain("cursor-grabbing");
    pointer("pointermove", window, { x: 200, y: 100 }, { pointerType: "touch" });
    expect(fake.adapter.panBy).toHaveBeenCalledTimes(1);
  });

  it("ends a pan on the window's own blur only: an element losing focus mid-pan does not end it (bubble phase)", async () => {
    const { fake, node, region } = await renderViewport();
    const field = document.createElement("input");
    document.body.appendChild(field);
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 160, y: 100 });
    // A focused element blurs (its blur does not bubble): a capture-phase window listener would see it.
    act(() => {
      field.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    });
    expect(region.className).toContain("cursor-grabbing");
    pointer("pointermove", window, { x: 180, y: 100 });
    expect(fake.adapter.panBy).toHaveBeenCalledTimes(2);
    pointer("pointerup", node, { x: 180, y: 100 });
    field.remove();
  });

  it("ignores other mouse buttons and presses on the controls", async () => {
    const { fake, node } = await renderViewport();
    pointer("pointerdown", node, { x: 100, y: 100 }, { button: 2 });
    pointer("pointermove", window, { x: 160, y: 100 });
    pointer("pointerup", node, { x: 160, y: 100 });
    const fit = screen.getByRole("button", { name: "Fit" });
    pointer("pointerdown", fit, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 160, y: 100 });
    pointer("pointerup", fit, { x: 160, y: 100 });
    expect(fake.adapter.panBy).not.toHaveBeenCalled();
  });

  it("pinches with two pointers around their midpoint, then pans with the finger left", async () => {
    const { fake, node } = await renderViewport();
    const touch = { pointerType: "touch" };
    pointer("pointerdown", node, { x: 100, y: 100 }, { id: 1, ...touch });
    pointer("pointerdown", node, { x: 200, y: 100 }, { id: 2, ...touch });
    // The fingers move apart to twice their distance and their midpoint moves by (10, 0).
    pointer("pointermove", window, { x: 60, y: 100 }, { id: 1, ...touch });
    pointer("pointermove", window, { x: 260, y: 100 }, { id: 2, ...touch });
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(2, { anchor: surfacePoint({ x: 160, y: 100 }) });
    expect(fake.adapter.panBy).toHaveBeenCalledWith(-20, 0);
    expect(fake.adapter.panBy).toHaveBeenLastCalledWith(30, 0);
    expect(pill()).toHaveTextContent("200%");
    pointer("pointerup", node, { x: 60, y: 100 }, { id: 1, ...touch });
    pointer("pointermove", window, { x: 270, y: 110 }, { id: 2, ...touch });
    expect(fake.adapter.panBy).toHaveBeenLastCalledWith(10, 10);
    pointer("pointerup", node, { x: 270, y: 110 }, { id: 2, ...touch });
    expect(fake.releases).not.toHaveBeenCalled();
  });

  it("without the optional panBy a drag moves nothing and breaks nothing", async () => {
    const fake = fakeEngine();
    const { panBy: _unused, ...withoutPan } = fake.adapter;
    render(<GraphViewport adapter={withoutPan} data="graph" />);
    const node = await screen.findByTestId("node");
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 160, y: 100 });
    pointer("pointerup", node, { x: 160, y: 100 });
    // Still a drag (the engine does not see its release), and the viewport keeps working.
    expect(fake.releases).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1.2, { animate: true });
  });
});

describe("GraphViewport listener cleanup", () => {
  it("removes the wheel and click listeners and a drag's window listeners on unmount", async () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const { view, region, node, fake } = await renderViewport();
    const rootAdded = vi.spyOn(region, "addEventListener");
    const rootRemoved = vi.spyOn(region, "removeEventListener");
    pointer("pointerdown", node, { x: 100, y: 100 });
    const windowListeners = added.mock.calls.filter(([type]) => ["blur", "pointercancel", "pointermove", "pointerup"].includes(String(type)));
    expect(windowListeners.map(([type]) => type).sort()).toEqual(["blur", "pointercancel", "pointermove", "pointerup"]);
    view.unmount();
    for (const [type, listener, options] of windowListeners) {
      expect(removed).toHaveBeenCalledWith(type, listener, options);
    }
    expect(rootAdded).not.toHaveBeenCalled();
    expect(rootRemoved.mock.calls.map(([type]) => type).sort()).toEqual(["click", "wheel"]);
    pointer("pointermove", window, { x: 160, y: 100 });
    expect(fake.adapter.panBy).not.toHaveBeenCalled();
  });
});
