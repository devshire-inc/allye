import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GraphViewport, type GraphViewportProps } from "@v2/patterns";

import { FAKE_MARKER, fakeEngine, installLayout } from "./harness";

// GraphViewport chrome and controls (ALY-70.5, AC-07, BR-05, BR-07, D-06): the viewport owns the zoom state,
// the controls call the adapter, and the copy comes from the caller with neutral defaults. Desktop is
// P-Tasks.dc.html's graph (info pill top-left, a column of 32 controls bottom-left); mobile is
// M-Memories.dc.html's graph (hint pill bottom-left, one Fit control bottom-right).

let restoreLayout: () => void = () => {};
afterEach(() => restoreLayout());

async function renderViewport(props: Partial<GraphViewportProps<string>> = {}) {
  const fake = fakeEngine();
  const view = render(<GraphViewport adapter={fake.adapter} data="graph data" count="20 tasks" {...props} />);
  await screen.findByTestId("engine");
  return { fake, view, region: screen.getByRole("region") };
}

const pill = () => document.querySelector<HTMLElement>('[data-part="info"]')!;

describe("GraphViewport ref (D-07: forwardRef on the root)", () => {
  it("forwards an object ref and a callback ref to the region element, and clears them on unmount", async () => {
    restoreLayout = installLayout("desktop");
    const objectRef = createRef<HTMLDivElement>();
    const first = await renderViewport({ ref: objectRef } as Partial<GraphViewportProps<string>>);
    expect(objectRef.current).toBe(first.region);
    first.view.unmount();
    expect(objectRef.current).toBeNull();
    const callbackRef = vi.fn();
    const second = await renderViewport({ ref: callbackRef } as Partial<GraphViewportProps<string>>);
    expect(callbackRef).toHaveBeenCalledWith(second.region);
    second.view.unmount();
    expect(callbackRef).toHaveBeenLastCalledWith(null);
  });
});

describe("GraphViewport desktop chrome", () => {
  it("renders the engine with the caller's data, the info pill and the four controls", async () => {
    restoreLayout = installLayout("desktop");
    const { region, fake } = await renderViewport();
    expect(region).toHaveAccessibleName("Graph");
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveAttribute("data-layout", "desktop");
    expect(region).toHaveAttribute("data-engine-chunk", FAKE_MARKER);
    expect(within(region).getByTestId("engine")).toHaveTextContent("graph data");
    expect(fake.renders.at(-1)?.data).toBe("graph data");
    expect(pill()).toHaveTextContent("20 tasks · scroll to zoom · drag to pan · 100%");
    const controls = within(region).getAllByRole("button").filter((button) => button.closest("[data-part='controls']"));
    expect(controls.map((button) => button.getAttribute("aria-label"))).toEqual(["Zoom in", "Zoom out", "Fit", "Reset view"]);
    for (const control of controls) expect(control.className).toContain("size-ay-32");
  });

  it("zooms in and out by 1.2 around the centre (animated) and clamps to 0.35..2.5; the label follows", async () => {
    restoreLayout = installLayout("desktop");
    const user = userEvent.setup();
    const { fake } = await renderViewport();
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    const zoomOut = screen.getByRole("button", { name: "Zoom out" });
    await user.click(zoomIn);
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1.2, { animate: true });
    expect(pill()).toHaveTextContent("120%");
    await user.click(zoomOut);
    await user.click(zoomOut);
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(0.833, { animate: true });
    expect(pill()).toHaveTextContent("83%");
    for (let i = 0; i < 12; i += 1) await user.click(zoomIn);
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(2.5, { animate: true });
    expect(pill()).toHaveTextContent("250%");
    // At the bound a press changes nothing, so the engine is not asked again.
    const calls = fake.adapter.zoomTo.mock.calls.length;
    await user.click(zoomIn);
    expect(fake.adapter.zoomTo).toHaveBeenCalledTimes(calls);
    for (let i = 0; i < 12; i += 1) await user.click(zoomOut);
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(0.35, { animate: true });
    expect(pill()).toHaveTextContent("35%");
  });

  it("Fit asks the engine to fit; the label shows the zoom the engine reports", async () => {
    restoreLayout = installLayout("desktop");
    const user = userEvent.setup();
    const { fake } = await renderViewport();
    await user.click(screen.getByRole("button", { name: "Fit" }));
    expect(fake.adapter.fit).toHaveBeenCalledTimes(1);
    fake.report(0.76);
    expect(pill()).toHaveTextContent("76%");
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(0.912, { animate: true });
    // A report that is not a usable zoom is ignored.
    fake.report(Number.NaN);
    fake.report(-1);
    expect(pill()).toHaveTextContent("91%");
  });

  it("Reset view goes back to 100% and centres the graph", async () => {
    restoreLayout = installLayout("desktop");
    const user = userEvent.setup();
    const { fake } = await renderViewport();
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    await user.click(screen.getByRole("button", { name: "Reset view" }));
    expect(fake.adapter.zoomTo).toHaveBeenLastCalledWith(1, { animate: true });
    expect(fake.adapter.center).toHaveBeenCalledTimes(1);
    expect(fake.adapter.zoomTo.mock.invocationCallOrder.at(-1)).toBeLessThan(fake.adapter.center.mock.invocationCallOrder[0]);
    expect(pill()).toHaveTextContent("100%");
  });

  it("takes every string from the caller; non-strings fall back to the defaults", async () => {
    restoreLayout = installLayout("desktop");
    await renderViewport({
      count: undefined,
      labels: {
        region: "Task dependencies",
        zoomIn: "Bigger",
        zoomOut: 42 as unknown as string,
        fit: "Show all",
        reset: "Actual size",
        hint: "wheel · drag",
      },
    });
    expect(screen.getByRole("region", { name: "Task dependencies" })).toBeInTheDocument();
    expect(pill()).toHaveTextContent(/^wheel · drag · 100%$/);
    for (const name of ["Bigger", "Zoom out", "Show all", "Actual size"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });
});

describe("GraphViewport mobile chrome (jsdom's default matchMedia: below md)", () => {
  it("shows the pinch hint without the count and one Fit control", async () => {
    restoreLayout = installLayout("mobile");
    const user = userEvent.setup();
    const { region, fake } = await renderViewport({ labels: { mobileHint: "pinch · drag" } });
    expect(region).toHaveAttribute("data-layout", "mobile");
    expect(pill()).toHaveTextContent(/^pinch · drag · 100%$/);
    expect(pill().className).toContain("bottom-ay-10");
    const buttons = within(region).getAllByRole("button").filter((button) => button.closest("[data-part='controls']"));
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Fit"]);
    expect(buttons[0].className).toContain("size-ay-control");
    await user.click(buttons[0]);
    expect(fake.adapter.fit).toHaveBeenCalledTimes(1);
  });

  it("defaults to the neutral mobile hint", async () => {
    restoreLayout = installLayout("mobile");
    await renderViewport();
    expect(pill()).toHaveTextContent(/^pinch to zoom · drag to pan · 100%$/);
  });
});
