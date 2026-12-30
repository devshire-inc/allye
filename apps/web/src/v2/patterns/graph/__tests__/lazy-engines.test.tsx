import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Logger } from "@/services/logger.service";
import { GraphViewport, forceGraphAdapter, xyflowAdapter } from "@v2/patterns";

import type { GraphEngineHandle, GraphEngineSurfaceProps } from "../types";

// Engine chunks (ALY-70.5, AC-07, BR-05, D-04, NFR-01): adapters/xyflow.tsx and adapters/force-graph.tsx (the only
// modules that import @xyflow/react and react-force-graph-2d) are evaluated only when a GraphViewport mounts with
// their adapter, never by importing the @v2/patterns barrel or by creating the adapter. The descriptors share one
// import per adapter, forget a failed one (Retry imports again) and forward fit / zoomTo / center / panBy to the
// mounted surface. Own file: the module registry starts fresh, so the load counters start at zero.

const engines = vi.hoisted(() => ({
  loads: { xyflow: 0, forceGraph: 0 },
  /** The xyflow engine fails to build (the load rejects) while true; counted per attempt. */
  failXyflow: false,
  xyflowBuilds: 0,
  handles: [] as { name: string; handle: GraphEngineHandle }[],
}));

vi.mock("../adapters/xyflow", () => {
  engines.loads.xyflow += 1;
  return {
    XYFLOW_CHUNK_MARKER: "mock-xyflow-marker",
    get XyflowSurface() {
      // Read by the loader once per load attempt.
      engines.xyflowBuilds += 1;
      if (engines.failXyflow) throw new TypeError("Failed to fetch dynamically imported module");
      return mockSurface("xyflow");
    },
  };
});
vi.mock("../adapters/force-graph", () => {
  engines.loads.forceGraph += 1;
  return {
    FORCE_GRAPH_CHUNK_MARKER: "mock-force-graph-marker",
    ForceGraphSurface: mockSurface("force-graph"),
  };
});

/** A surface that connects a spy handle while mounted, as the real engines do. */
function mockSurface(name: string) {
  return function MockSurface({ data, connect }: GraphEngineSurfaceProps<unknown>) {
    useEffect(() => {
      const handle: GraphEngineHandle = { fit: vi.fn(), zoomTo: vi.fn(), center: vi.fn(), panBy: vi.fn() };
      engines.handles.push({ name, handle });
      return connect(handle);
    }, [connect]);
    return <div data-testid={`${name}-engine`}>{JSON.stringify(data)}</div>;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("graph engine chunks (NFR-01)", () => {
  it("imports no engine for the barrel or a new adapter; a mounted viewport imports exactly its engine, once", async () => {
    expect(GraphViewport).toBeTypeOf("object");
    const flow = xyflowAdapter();
    const force = forceGraphAdapter();
    expect(engines.loads).toEqual({ xyflow: 0, forceGraph: 0 });
    // Before mount the descriptors forward to nothing (no engine yet) and never throw.
    flow.fit();
    flow.zoomTo(2);
    flow.center();
    flow.panBy?.(1, 1);
    const { unmount } = render(<GraphViewport adapter={flow} data={{ nodes: [], edges: [], renderNode: () => null }} />);
    expect(await screen.findByTestId("xyflow-engine")).toBeInTheDocument();
    expect(engines.loads).toEqual({ xyflow: 1, forceGraph: 0 });
    // The marker the loader read from the module (check:bundle keeps it in the engine chunk).
    expect(screen.getByRole("region")).toHaveAttribute("data-engine-chunk", "mock-xyflow-marker");
    // A second load of the same adapter shares the first import and engine.
    await expect(flow.load()).resolves.toBe(await flow.load());
    unmount();
    render(<GraphViewport adapter={force} data={{ nodes: [], links: [] }} />);
    expect(await screen.findByTestId("force-graph-engine")).toBeInTheDocument();
    expect(screen.getByRole("region")).toHaveAttribute("data-engine-chunk", "mock-force-graph-marker");
    expect(engines.loads).toEqual({ xyflow: 1, forceGraph: 1 });
  });

  it("forwards fit, zoomTo, center and panBy to the mounted surface, and to nothing once it unmounts", async () => {
    const adapter = forceGraphAdapter();
    const connected = engines.handles.length;
    const { unmount } = render(<GraphViewport adapter={adapter} data={{ nodes: [], links: [] }} />);
    await screen.findByTestId("force-graph-engine");
    await waitFor(() => expect(engines.handles).toHaveLength(connected + 1));
    const { handle } = engines.handles.at(-1)!;
    // The surface connects its handle in an effect that runs after the engine element appears; under CI
    // load that is a tick later, so wait until the adapter forwards before counting calls.
    await waitFor(() => {
      adapter.fit();
      expect(handle.fit).toHaveBeenCalled();
    });
    vi.mocked(handle.fit).mockClear();
    adapter.fit();
    adapter.zoomTo(2, { animate: true });
    adapter.center();
    adapter.panBy?.(3, 4);
    expect(handle.fit).toHaveBeenCalledTimes(1);
    expect(handle.zoomTo).toHaveBeenCalledWith(2, { animate: true });
    expect(handle.center).toHaveBeenCalledTimes(1);
    expect(handle.panBy).toHaveBeenCalledWith(3, 4);
    unmount();
    adapter.fit();
    expect(handle.fit).toHaveBeenCalledTimes(1);
  });

  it("a surface that unmounts after a newer one connected does not disconnect the newer one", async () => {
    const adapter = forceGraphAdapter();
    const connected = engines.handles.length;
    const first = render(<GraphViewport adapter={adapter} data={{ nodes: [], links: [] }} />);
    await waitFor(() => expect(first.getByTestId("force-graph-engine")).toBeInTheDocument());
    const second = render(<GraphViewport adapter={adapter} data={{ nodes: [], links: [] }} />);
    await waitFor(() => expect(second.getAllByTestId("force-graph-engine")).toHaveLength(2));
    // The engine shows up a moment before it connects: without this wait, the last handle can still be the older one.
    await waitFor(() => expect(engines.handles).toHaveLength(connected + 2));
    const newer = engines.handles.at(-1)!.handle;
    // Wait for the newer surface to be the connected one before the older one goes away.
    await waitFor(() => {
      adapter.center();
      expect(newer.center).toHaveBeenCalled();
    });
    vi.mocked(newer.center).mockClear();
    first.unmount();
    adapter.center();
    expect(newer.center).toHaveBeenCalledTimes(1);
  });

  it("forgets a failed load: Retry loads again through the same adapter and the engine renders", async () => {
    vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    engines.failXyflow = true;
    const before = engines.xyflowBuilds;
    const adapter = xyflowAdapter();
    render(<GraphViewport adapter={adapter} data={{ nodes: [], edges: [], renderNode: () => null }} />);
    const alert = await screen.findByRole("alert");
    expect(engines.xyflowBuilds).toBe(before + 1);
    engines.failXyflow = false;
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("xyflow-engine")).toBeInTheDocument();
    expect(engines.xyflowBuilds).toBe(before + 2);
  });
});
