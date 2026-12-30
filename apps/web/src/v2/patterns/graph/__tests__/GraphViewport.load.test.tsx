import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Logger } from "@/services/logger.service";
import { GraphViewport, type GraphAdapter, type GraphEngine } from "@v2/patterns";

import { fakeEngine, installGeometry, installLayout, pointer, wheel } from "./harness";

// GraphViewport engine loading (ALY-70.5, AC-07, BR-05, BR-08, NFR-01): the adapter's engine is loaded when the
// viewport mounts, once; a failed load shows the raw rejection through ErrorState (toUserError builds the copy,
// not the pattern) with Retry, and after a failed re-import the action is Reload (DocumentBody / ChunkErrorState
// precedent). Adapter calls go through the caller seam (patterns/shared/caller.ts): nothing an adapter does
// breaks the render.

let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [installLayout("desktop"), installGeometry()];
  // The unexpected-error path of toUserError logs once by design.
  vi.spyOn(Logger, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  for (const undo of restore) undo();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const chunkError = () => new TypeError("Failed to fetch dynamically imported module");

describe("GraphViewport load", () => {
  it("loads the engine when it mounts, once, and not again on rerender", async () => {
    const fake = fakeEngine();
    expect(fake.adapter.load).not.toHaveBeenCalled();
    const { rerender } = render(<GraphViewport adapter={fake.adapter} data="first" />);
    const region = screen.getByRole("region");
    // While loading: busy, no chrome, the engine not rendered yet.
    expect(region).toHaveAttribute("aria-busy", "true");
    expect(region).toHaveAttribute("data-state", "loading");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(await screen.findByTestId("engine")).toHaveTextContent("first");
    expect(region).toHaveAttribute("aria-busy", "false");
    expect(fake.adapter.load).toHaveBeenCalledTimes(1);
    // A rerender (new data, even a new adapter object) keeps the loaded engine: the adapter is read at mount.
    const other = fakeEngine();
    rerender(<GraphViewport adapter={other.adapter} data="second" />);
    expect(screen.getByTestId("engine")).toHaveTextContent("second");
    expect(fake.adapter.load).toHaveBeenCalledTimes(1);
    // The same surface instance re-rendered: never remounted (an engine would lose its layout and zoom).
    expect(fake.mounts()).toBe(1);
    expect(fake.renders.length).toBeGreaterThan(1);
    expect(other.adapter.load).not.toHaveBeenCalled();
  });

  it("shows ErrorState for a failed load; Retry loads again and the engine renders", async () => {
    const user = userEvent.setup();
    const ok = fakeEngine();
    const engine = (await ok.adapter.load()) as GraphEngine<string>;
    const fake = fakeEngine();
    fake.adapter.load.mockRejectedValueOnce(chunkError()).mockResolvedValueOnce(engine);
    render(<GraphViewport adapter={fake.adapter} data="graph" />);
    const alert = await screen.findByRole("alert");
    // The copy is toUserError's for an unexpected error, never the raw message nor a pattern string.
    expect(alert).toHaveTextContent("Something went wrong.");
    expect(alert).not.toHaveTextContent("dynamically imported");
    expect(screen.getByRole("region")).toHaveAttribute("data-state", "failed");
    expect(screen.queryByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("engine")).toHaveTextContent("graph");
    expect(fake.adapter.load).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeInTheDocument();
  });

  it("offers Reload once a re-import has failed too, blurring the focused element first", async () => {
    const user = userEvent.setup();
    let activeAtReload: Element | null = null;
    const reload = vi.fn(() => {
      activeAtReload = document.activeElement;
    });
    vi.stubGlobal("location", { ...window.location, reload });
    const fake = fakeEngine(() => Promise.reject(chunkError()));
    render(<GraphViewport adapter={fake.adapter} data="graph" />);
    await user.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" }));
    const reloadButton = await screen.findByRole("button", { name: "Reload" });
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(fake.adapter.load).toHaveBeenCalledTimes(2);
    await user.click(reloadButton);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(activeAtReload).toBe(document.body);
  });
});

describe("GraphViewport safe seam", () => {
  it.each([
    ["load throws", { load: () => { throw chunkError(); } }],
    ["load is not a function", { load: 42 }],
    ["no adapter at all", null],
    ["the engine has no Surface", { load: () => Promise.resolve({ marker: "x" }) }],
    ["the Surface is not a component", { load: () => Promise.resolve({ Surface: {} }) }],
    ["load resolves to nothing", { load: () => Promise.resolve(undefined) }],
    ["the engine getter throws", { load: () => Promise.resolve(Object.defineProperty({}, "Surface", { get: () => { throw new Error("boom"); } })) }],
  ])("%s: ErrorState instead of a crash", async (_name, adapter) => {
    render(<GraphViewport adapter={adapter as unknown as GraphAdapter<string>} data="graph" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong.");
  });

  it("throwing adapter methods never break the viewport; the zoom label still follows", async () => {
    const user = userEvent.setup();
    const fake = fakeEngine();
    const boom = () => {
      throw new Error("engine failure");
    };
    fake.adapter.zoomTo.mockImplementation(boom);
    fake.adapter.fit.mockImplementation(boom);
    fake.adapter.center.mockImplementation(boom);
    fake.adapter.panBy.mockImplementation(boom);
    render(<GraphViewport adapter={fake.adapter} data="graph" />);
    const node = await screen.findByTestId("node");
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    await user.click(screen.getByRole("button", { name: "Fit" }));
    await user.click(screen.getByRole("button", { name: "Reset view" }));
    wheel(node, { x: 10, y: 10 }, { deltaY: -100 });
    pointer("pointerdown", node, { x: 100, y: 100 });
    pointer("pointermove", window, { x: 160, y: 100 });
    pointer("pointerup", node, { x: 160, y: 100 });
    expect(fake.adapter.panBy).toHaveBeenCalled();
    expect(document.querySelector('[data-part="info"]')).toHaveTextContent("116%");
    expect(screen.getByTestId("engine")).toBeInTheDocument();
  });

  it("keeps only a string marker", async () => {
    const ok = fakeEngine();
    const engine = (await ok.adapter.load()) as GraphEngine<string>;
    const fake = fakeEngine(() => Promise.resolve({ ...engine, marker: 7 as unknown as string }));
    render(<GraphViewport adapter={fake.adapter} data="graph" />);
    await screen.findByTestId("engine");
    expect(screen.getByRole("region")).not.toHaveAttribute("data-engine-chunk");
  });
});
